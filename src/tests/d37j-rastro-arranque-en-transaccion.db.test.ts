/**
 * D37 («Traer la contabilidad de 2026»): el rastro de analizar, confirmar, importar cada fase,
 * completar (avisos, bancos, datos fiscales), deshacer la carga y devolver 2026 a la app se
 * graba DENTRO de la transacción de la operación. Antes se escribía después y aparte: si esa
 * escritura fallaba, la carga quedaba importada (o deshecha) sin rastro de quién lo hizo.
 *
 *  A) si el rastro no se puede grabar, la operación (o ese trozo de la importación) se deshace
 *     entera, el cliente recibe el error y se puede repetir;
 *  B) en el caso normal queda UNA sola fila por operación, con la acción y el detalle de siempre.
 *
 * Crear las series (ARRANQUE_SERIES) no entra: series.service abre sus propias transacciones.
 *
 * Por las rutas reales de /arranque. Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, jest } from '@jest/globals';
import { randomBytes } from 'crypto';
import express from 'express';
import request from 'supertest';
import { prisma } from '../config/database';
import { errorMiddleware } from '../middleware/error.middleware';
import arranqueRoutes from '../routes/arranque.routes';
import * as auditoria from '../services/auditoria.service';
import { asegurarPlanContableEmpresa } from '../services/chart-of-accounts.service';
import { borrarEmpresas } from './b7-c1-limpieza';
import { ficherosEmpresaA } from './fixtures/arranque/generar';
import { confirmarCarga } from '../services/arranque/aplicar.service';
import { reanalizar, subirYAnalizar } from '../services/arranque/cargas.service';
import { empresaDePrueba, TODOS } from './fixtures/arranque/importar';

function hostDeLaBd(): string {
  try {
    return new URL(process.env.DATABASE_URL ?? '').hostname;
  } catch {
    return '';
  }
}
const BD_DE_PRUEBAS = process.env.CI === 'true' || ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(hostDeLaBd());
const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

const E = `d37j-${Date.now()}${randomBytes(3).toString('hex')}`;
const USUARIO = 'u-d37j';

type Respuesta = { status: number; body: any };

function app() {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => {
    req.user = { userId: USUARIO, email: 'admin@test.local', roles: ['admin'], companies: [E], rolesPorEmpresa: { [E]: ['admin'] }, sesionVerificada: true } as never;
    req.companyId = E;
    next();
  });
  a.use('/arranque', arranqueRoutes);
  a.use(errorMiddleware);
  return a;
}
const pide = (verbo: 'get' | 'post' | 'put' | 'delete', ruta: string, cuerpo: object = {}): Promise<Respuesta> =>
  request(app())[verbo](`/arranque/2027/${ruta}`).send(cuerpo).then((x) => ({ status: x.status, body: x.body }));
const subir = (): Promise<Respuesta> => {
  const r = request(app()).post('/arranque/2027/cargas').field('ajustes', JSON.stringify({ resultadoDeclarado: 7200 }));
  for (const f of Object.values(ficherosEmpresaA())) r.attach('archivos', f.contenido, f.nombre);
  return r.then((x) => ({ status: x.status, body: x.body }));
};

const carga = () => prisma.cargaArranque.findFirstOrThrow({ where: { companyId: E } });
const filas = (action: string) => prisma.auditLog.findMany({ where: { companyId: E, action }, orderBy: { timestamp: 'asc' } });
const rastros = () => prisma.auditLog.count({ where: { companyId: E, action: { startsWith: 'ARRANQUE_' } } });
type Fase = { fase: string; estado: string; cursor?: number; total?: number };
const fasePendiente = async () => ((await carga()).fases as unknown as Fase[]).find((f) => f.estado === 'PENDIENTE')?.fase ?? null;

/** Todo lo que una operación deshecha no puede mover. En JSON: los importes llevan una función propia en cada lectura. */
async function foto(): Promise<unknown> {
  const deEmpresa = { where: { companyId: E }, orderBy: { id: 'asc' as const } };
  const datos = await Promise.all([
    prisma.cargaArranque.findMany(deEmpresa),
    prisma.fiscalYear.findMany({ ...deEmpresa, select: { label: true, llevanza: true } }),
    prisma.ajustesFiscales.findMany({ where: { companyId: E }, select: { inicioEnApp: true } }),
    prisma.reglasContables.findMany({ where: { companyId: E }, select: { data: true } }),
    prisma.chartOfAccounts.findMany({ where: { companyId: E }, select: { codigo: true, nombre: true, activo: true }, orderBy: { codigo: 'asc' } }),
    prisma.customer.findMany({ ...deEmpresa, select: { id: true, subcuenta430: true } }),
    prisma.supplier.findMany({ ...deEmpresa, select: { id: true, subcuenta400: true, subcuenta410: true } }),
    prisma.journalEntry.findMany({ ...deEmpresa, select: { id: true, estado: true } }),
    prisma.partidaPendiente.findMany({ ...deEmpresa, select: { id: true, estado: true } }),
    prisma.activoFijo.findMany({ ...deEmpresa, select: { id: true, activo: true } }),
    prisma.bankAccount.findMany(deEmpresa),
    prisma.priorYearData.findMany(deEmpresa),
    rastros(),
  ]);
  return JSON.parse(JSON.stringify(datos));
}

/** Con la grabación del rastro caída, vaya dentro o fuera de la transacción. */
async function conRastroRoto(operacion: () => Promise<Respuesta>): Promise<Respuesta> {
  const espias = [
    jest.spyOn(auditoria, 'registrarAuditoriaEnTransaccion').mockRejectedValue(new Error('corte al grabar el rastro')),
    // La de fuera de la transacción se traga el fallo: no graba nada y sigue.
    jest.spyOn(auditoria, 'registrarAuditoria').mockResolvedValue(undefined),
  ];
  const r = await operacion();
  espias.forEach((s) => s.mockRestore());
  return r;
}
async function seDeshace(operacion: () => Promise<Respuesta>): Promise<void> {
  const antes = await foto();
  const r = await conRastroRoto(operacion);
  expect(await foto()).toEqual(antes);
  expect(r.status).toBeGreaterThanOrEqual(500);
}

/** Importa la fase siguiente y comprueba su fila: una más, con el detalle de siempre. */
async function aplicaConSuFila(cargaId: string, version: number): Promise<Respuesta> {
  const antes = await rastros();
  const r = await pide('post', `cargas/${cargaId}/aplicar`);
  expect(r.status).toBe(200);
  expect(await rastros()).toBe(antes + 1);
  const d = r.body.data;
  const f = (await filas(d.fase === 'FINAL' ? 'ARRANQUE_CONFIRMADA' : 'ARRANQUE_FASE')).filter((x) => (x.meta as { hecho?: string }).hecho === d.hecho && (x.meta as { fase?: string }).fase === d.fase);
  expect(f).toHaveLength(1);
  expect(f[0]).toMatchObject({ userId: USUARIO, resourceType: 'CargaArranque', resourceId: cargaId });
  const estado = (d.fases as Fase[]).find((x) => x.fase === d.fase)!.estado;
  expect(f[0].meta).toEqual({ version, fase: d.fase, estado, hecho: d.hecho, ...(d.progreso ?? {}) });
  return r;
}

describeBd('D37: el rastro de «Traer la contabilidad de 2026» va en la transacción de la operación', () => {
  let id = '';
  let version = 0;

  beforeAll(async () => {
    await empresaDePrueba(E);
    await asegurarPlanContableEmpresa(E);
  }, 120_000);

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    await prisma.auditLog.deleteMany({ where: { companyId: E } });
    await borrarEmpresas([E]);
  }, 120_000);

  it('analizar al subir: sin rastro el borrador conserva sus ficheros pero no el análisis', async () => {
    const r = await conRastroRoto(subir);
    // Los ficheros van antes, en su propia escritura: siguen en la carga (no quedan sueltos en el almacén).
    const c = await carga();
    expect(c.ficheros).toHaveLength(7);
    expect({ huella: c.huella, resumen: c.resumen, estado: c.estado }).toEqual({ huella: null, resumen: null, estado: 'BORRADOR' });
    expect(await rastros()).toBe(0);
    expect(r.status).toBeGreaterThanOrEqual(500);
  });

  it('analizar: en el caso normal, una sola fila con el nivel, los ficheros y la huella', async () => {
    const r = await subir();
    expect(r.status).toBe(201);
    const c = await carga();
    id = c.id;
    version = c.version;
    const f = await filas('ARRANQUE_ANALISIS');
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ userId: USUARIO, resourceType: 'CargaArranque', resourceId: id });
    expect(f[0].meta).toEqual({ version, nivel: r.body.data.vista.comprobaciones.nivel, ficheros: 7, huella: r.body.data.vista.huella });
  });

  it('confirmar: sin rastro sigue siendo un borrador; con rastro, una fila', async () => {
    const huella = (await carga()).huella;
    await seDeshace(() => pide('post', `cargas/${id}/confirmar`, { huella }));
    const r = await pide('post', `cargas/${id}/confirmar`, { huella });
    expect(r.status).toBe(200);
    const f = await filas('ARRANQUE_CONFIRMAR');
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ userId: USUARIO, resourceType: 'CargaArranque', resourceId: id });
    const c = await carga();
    const nivel = (c.resumen as { confirmacion: { nivel: string } }).confirmacion.nivel;
    expect(f[0].meta).toEqual({ version, tipo: c.tipo, huella, nivel, modoApertura: expect.any(String) });
    // Confirmarla otra vez se rechaza y no deja otra fila.
    expect((await pide('post', `cargas/${id}/confirmar`, { huella })).status).toBe(409);
    expect(await filas('ARRANQUE_CONFIRMAR')).toHaveLength(1);
  });

  it('cada fase de la importación: sin rastro no avanza ni graba nada; con rastro, una fila por fase', async () => {
    for (let i = 0; i < 40 && (await fasePendiente()) !== 'FINAL'; i++) {
      await seDeshace(() => pide('post', `cargas/${id}/aplicar`));
      await aplicaConSuFila(id, version);
    }
    expect(await fasePendiente()).toBe('FINAL');
    expect(await prisma.activoFijo.count({ where: { companyId: E } })).toBe(2);
  }, 240_000);

  it('la comprobación final: sin rastro la carga no queda confirmada', async () => {
    for (let i = 0; i < 40 && (await fasePendiente()) !== 'FINAL'; i++) await pide('post', `cargas/${id}/aplicar`);
    await seDeshace(() => pide('post', `cargas/${id}/aplicar`));
    expect((await carga()).estado).toBe('APLICANDO');
  }, 240_000);

  it('la comprobación final: con rastro, una fila, y responde las comprobaciones de la carga ya confirmada', async () => {
    const r = await aplicaConSuFila(id, version);
    expect(r.body.data).toMatchObject({ fase: 'FINAL', terminada: true, siguiente: null });
    const c = await carga();
    expect(c.estado).toBe('CONFIRMADA');
    expect(r.body.data.comprobaciones).toEqual((await pide('get', 'comprobaciones')).body.data);
    expect((c.resumen as { final: { nivel: string } }).final.nivel).toBe(r.body.data.comprobaciones.nivel);
  }, 120_000);

  it('aceptar un aviso: sin rastro no queda aceptado; con rastro, una fila', async () => {
    const punto = (await pide('get', 'comprobaciones')).body.data.puntos.find((p: { nivel: string }) => p.nivel === 'FALTA');
    const acepta = () => pide('post', `avisos/${encodeURIComponent(punto.clave)}/aceptar`, { motivo: 'Lo reviso con la gestoría' });
    await seDeshace(acepta);
    expect((await acepta()).status).toBe(200);
    const f = await filas('ARRANQUE_AVISO_ACEPTADO');
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ userId: USUARIO, resourceType: 'CargaArranque', resourceId: id });
    expect(f[0].meta).toEqual({ clave: punto.clave, motivo: 'Lo reviso con la gestoría', texto: punto.texto });
  });

  it('guardar los bancos: sin rastro no cambia nada; con rastro, una fila', async () => {
    const bancos = { '5720000001': { saldoExtracto: 18630 } };
    await seDeshace(() => pide('put', 'bancos', { bancos }));
    expect((await pide('put', 'bancos', { bancos })).status).toBe(200);
    const f = await filas('ARRANQUE_BANCOS');
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ userId: USUARIO, resourceType: 'CargaArranque', resourceId: id });
    expect(f[0].meta).toMatchObject({ bancos, tocadas: expect.any(Number), altas: 0 });
  });

  it('guardar los datos fiscales: sin rastro no cambia nada; con rastro, una fila', async () => {
    await seDeshace(() => pide('put', 'datos-fiscales', { resultado303T4: 1785 }));
    expect((await pide('put', 'datos-fiscales', { resultado303T4: 1785 })).status).toBe(200);
    const f = await filas('ARRANQUE_DATOS_FISCALES');
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ userId: USUARIO, resourceType: 'CargaArranque', resourceId: id });
    expect(f[0].meta).toEqual({ datosFiscales: { resultado303T4: 1785 }, resultadoDeclarado: 7200 });
  });

  it('deshacer la carga: sin rastro sigue vigente; con rastro, una fila', async () => {
    const vista = (await pide('get', `cargas/${id}/deshacer`)).body.data;
    expect(vista.puede).toBe(true);
    expect(await filas('ARRANQUE_DESHECHA')).toHaveLength(0);
    const borrarFichas = vista.fichasCreadas.filter((x: { borrable: boolean }) => x.borrable).map((x: { id: string }) => x.id);
    const deshacer = () => pide('delete', `cargas/${id}`, { devolverAsientos2026: true, borrarFichas });
    await seDeshace(deshacer);
    expect((await deshacer()).status).toBe(200);
    expect((await carga()).estado).toBe('DESHECHA');
    const f = await filas('ARRANQUE_DESHECHA');
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ userId: USUARIO, resourceType: 'CargaArranque', resourceId: id });
    expect(f[0].meta).toEqual({ version, estado: 'CONFIRMADA', acciones: vista.acciones, fichasBorradas: borrarFichas.length, devolverAsientos2026: true });
  }, 120_000);

  it('devolver 2026 a la app: sin rastro lo sigue llevando la gestoría; con rastro, una fila', async () => {
    const fy = await prisma.fiscalYear.findFirstOrThrow({ where: { companyId: E, label: '2026' } });
    await prisma.fiscalYear.update({ where: { id: fy.id }, data: { llevanza: 'EXTERNA' } });
    await seDeshace(() => pide('post', 'ejercicios/llevanza'));
    expect((await pide('post', 'ejercicios/llevanza')).status).toBe(200);
    const f = await filas('ARRANQUE_LLEVANZA');
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ userId: USUARIO, resourceType: 'FiscalYear', resourceId: fy.id });
    expect(f[0].meta).toEqual({ anio: 2026, de: 'EXTERNA', a: 'APP' });
    // Ya se lleva en la app: 409 y ninguna fila más.
    expect((await pide('post', 'ejercicios/llevanza')).status).toBe(409);
    expect(await filas('ARRANQUE_LLEVANZA')).toHaveLength(1);
  });

  it('dos cargas distintas confirmadas a la vez: solo sigue una, con su fila; la otra vuelve a ser un borrador', async () => {
    const E2 = `${E}-2`;
    try {
      await empresaDePrueba(E2);
      const uno = await subirYAnalizar(E2, 2027, USUARIO, Object.values(ficherosEmpresaA()), undefined, TODOS);
      const c1 = await prisma.cargaArranque.findUniqueOrThrow({ where: { id: uno.carga.id } });
      const c2 = await prisma.cargaArranque.create({
        data: { companyId: E2, ejercicio: 2027, version: 2, tipo: c1.tipo, estado: 'BORRADOR', ficheros: c1.ficheros as object, ajustes: (c1.ajustes ?? {}) as object, createdBy: USUARIO },
      });
      const dos = await reanalizar(E2, 2027, c2.id, USUARIO, undefined, TODOS);
      // Cada confirmación tarda en cerrar su transacción: así las dos coinciden de verdad.
      const original = auditoria.registrarAuditoriaEnTransaccion;
      jest.spyOn(auditoria, 'registrarAuditoriaEnTransaccion').mockImplementation(async (tx, log) => {
        await new Promise((listo) => setTimeout(listo, 700));
        await original(tx, log);
      });
      const r = await Promise.allSettled([
        confirmarCarga(E2, 2027, c1.id, uno.vista.huella, USUARIO),
        confirmarCarga(E2, 2027, c2.id, dos.vista.huella, USUARIO),
      ]);
      const fallo = r.filter((x): x is PromiseRejectedResult => x.status === 'rejected');
      expect(fallo).toHaveLength(1);
      expect(fallo[0].reason).toMatchObject({ statusCode: 409 });
      const estados = await prisma.cargaArranque.findMany({ where: { companyId: E2 }, select: { estado: true, fases: true, confirmadaPor: true }, orderBy: { estado: 'asc' } });
      expect(estados.map((x) => x.estado)).toEqual(['APLICANDO', 'BORRADOR']);
      expect(estados[1]).toMatchObject({ fases: null, confirmadaPor: null });
      expect(await prisma.auditLog.count({ where: { companyId: E2, action: 'ARRANQUE_CONFIRMAR' } })).toBe(1);
    } finally {
      await prisma.auditLog.deleteMany({ where: { companyId: E2 } });
      await borrarEmpresas([E2]);
    }
  }, 120_000);
});
