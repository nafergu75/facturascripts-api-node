/**
 * MC-01: asiento manual en el Motor contable, sobre BD real y por las rutas.
 * Crear y editar dejan un borrador; contabilizar es aprobarlo; anular deja
 * rastro (REVERSED o contraasiento). Mismas guardas que el resto: forma y
 * cuadre en centimos, cuentas del plan, periodo abierto, año de la gestoria,
 * permisos y empresa de la ruta.
 *
 * Necesita MySQL (en GitHub Actions lo levanta el workflow de tests).
 */
import { describe, it, expect, beforeAll } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import { prisma } from '../config/database';
import { errorMiddleware } from '../middleware/error.middleware';
import { accountingEngineRoutes } from '../routes/accounting-engine.routes';
import { asegurarPlanContableEmpresa } from '../services/chart-of-accounts.service';
import { cambiarEstadoPeriodo, estadoCierreAnio } from '../services/periodos.service';
import { aCentimos } from '../utils/money';
import { controlCif } from '../utils/nif';

const SUFIJO = Date.now();
let n = 0;
function cif(): string {
  const siete = String(3000000 + ((SUFIJO + n++ * 7919) % 6999999)).slice(0, 7);
  return `B${siete}${controlCif(siete).cifra}`;
}

async function empresa(nombre: string): Promise<string> {
  const E = `manual-${nombre}-${SUFIJO}`;
  await prisma.company.create({ data: { id: E, name: `Manual ${nombre} SL`, fsBaseUrl: 'http://localhost', fsApiKeyEnc: 'k' } });
  await prisma.legalConfig.create({ data: { companyId: E, denominacion: `Manual ${nombre}, S.L.`, nif: cif() } });
  await asegurarPlanContableEmpresa(E);
  return E;
}

function app(companyId: string, permisos?: string[]) {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => {
    req.user = {
      userId: 'u-manual',
      email: 'contable@test.local',
      roles: ['contable'],
      companies: [companyId],
      rolesPorEmpresa: { [companyId]: ['contable'] },
      sesionVerificada: true,
      ...(permisos ? { permisosPorEmpresa: { [companyId]: permisos } } : {}),
    } as never;
    req.companyId = companyId;
    next();
  });
  a.use('/companies/:companyId/accounting', accountingEngineRoutes);
  a.use(errorMiddleware);
  return a;
}

type Linea = { cuenta: string; debe: number; haber: number; concepto?: string };
const L = (cuenta: string, debe: number, haber: number, concepto?: string): Linea => ({ cuenta, debe, haber, ...(concepto ? { concepto } : {}) });
const cuerpo = (fecha: string, lineas: unknown[], descripcion = 'Ajuste de prueba') => ({ fecha, descripcion, lineas });

/** Saldo (debe menos haber) de las cuentas que empiezan por `prefijo` en asientos POSTED. */
async function saldo(E: string, prefijo: string): Promise<number> {
  const ls = await prisma.journalEntryLine.findMany({ where: { companyId: E, accountCode: { startsWith: prefijo }, entry: { estado: 'POSTED' } } });
  return ls.reduce((s, l) => s + aCentimos(Number(l.debe)) - aCentimos(Number(l.haber)), 0) / 100;
}
const cuantos = (E: string) => prisma.journalEntry.count({ where: { companyId: E } });

describe('asiento manual: crear, contabilizar y avisos', () => {
  let E: string;
  let api: ReturnType<typeof app>;
  const base = () => `/companies/${E}/accounting/journal-entries`;

  beforeAll(async () => {
    E = await empresa('alta');
    api = app(E);
  });

  it('crea un borrador AJUSTE con las cuentas del plan, avisa de la 472/477 y deja auditoría; aprobarlo lo contabiliza', async () => {
    const r = await request(api)
      .post(base())
      .send(cuerpo('2027-03-31', [L('477', 2940, 0, 'IVA repercutido 1T'), L('472', 0, 1470), L('475', 0, 1470)], 'Liquidación IVA 1T de prueba'));
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ estado: 'DRAFT' });
    expect(r.body.numeroAsiento).toMatch(/^AJUSTE-\d{5}$/);
    expect(r.body.avisos).toEqual(expect.arrayContaining([expect.stringMatching(/472 o la 477/)]));
    const a = await prisma.journalEntry.findUniqueOrThrow({ where: { id: r.body.journalEntryId }, include: { lineas: true } });
    expect(a).toMatchObject({ origen: 'AJUSTE_MANUAL', invoiceType: 'MANUAL', invoiceId: null, estado: 'DRAFT' });
    expect(a.lineas).toHaveLength(3);
    const plan = await prisma.chartOfAccounts.findFirstOrThrow({ where: { companyId: E, codigo: '477' } });
    expect(a.lineas.find((l) => l.accountCode === '477')).toMatchObject({ accountName: plan.nombre, referencia: 'IVA repercutido 1T' });
    expect(await saldo(E, '477')).toBe(0);
    expect(await prisma.auditLog.count({ where: { companyId: E, action: 'CREAR_ASIENTO_MANUAL', userId: 'u-manual', resourceId: a.id } })).toBe(1);

    const ap = await request(api).post(`${base()}/${a.id}/approve`).send({});
    expect(ap.status).toBe(200);
    expect(ap.body.estado).toBe('POSTED');
    expect([await saldo(E, '477'), await saldo(E, '472'), await saldo(E, '475')]).toEqual([2940, -1470, -1470]);
    expect(await prisma.auditLog.count({ where: { companyId: E, action: 'APROBAR_ASIENTO', userId: 'u-manual' } })).toBeGreaterThan(0);
  });

  it('descuadre: 400 con el motivo y sin asiento nuevo; los céntimos cuadran aunque en coma flotante no', async () => {
    const antes = await cuantos(E);
    const r = await request(api).post(base()).send(cuerpo('2027-03-15', [L('600', 100, 0), L('572', 0, 99.99)]));
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(/no cuadra/);
    expect(r.body.details).toMatchObject({ motivo: 'descuadre' });
    expect(await cuantos(E)).toBe(antes);
    const ok = await request(api).post(base()).send(cuerpo('2027-03-15', [L('600', 0.1, 0), L('600', 0.2, 0), L('572', 0, 0.3)]));
    expect(ok.status).toBe(201);
  });

  it('forma: cada caso es 400 y no crea nada', async () => {
    const antes = await cuantos(E);
    const malos: Array<[unknown, string?]> = [
      [cuerpo('2027-03-15', [L('600', 10, 0)])],
      [cuerpo('2027-03-15', [L('600', 50, 50), L('572', 0, 0)])],
      [cuerpo('2027-03-15', [L('600', -10, 0), L('572', 0, -10)])],
      [cuerpo('2027-03-15', [L('600', 10.005, 0), L('572', 0, 10.005)])],
      [cuerpo('2027-03-15', [L('600', 0, 0), L('572', 0, 0)])],
      [cuerpo('2027-03-15', [{ cuenta: '600', debe: '100', haber: 0 }, L('572', 0, 100)])],
      [{ descripcion: 'Sin fecha', lineas: [L('600', 1, 0), L('572', 0, 1)] }, 'fecha'],
      [cuerpo('2027-02-30', [L('600', 1, 0), L('572', 0, 1)]), 'fecha'],
      [cuerpo('0001-01-01', [L('600', 1, 0), L('572', 0, 1)]), 'fecha'],
      [cuerpo('2027-03-15', [L('600', 1, 0), L('572', 0, 1)], '   '), 'descripcion'],
      [cuerpo('2027-03-15', [L('600', 1, 0), L('572', 0, 1)], 'x'.repeat(191)), 'descripcion'],
    ];
    for (const [c, campo] of malos) {
      const r = await request(api).post(base()).send(c as object);
      expect(r.status).toBe(400);
      if (campo) expect(r.body.details?.campo).toBe(campo);
    }
    expect(await cuantos(E)).toBe(antes);
  });

  it('cuentas: fuera del plan, grupo o subgrupo y desactivada', async () => {
    const fuera = await request(api).post(base()).send(cuerpo('2027-03-15', [L('600', 1, 0), L('9999999', 0, 1)]));
    expect(fuera.status).toBe(400);
    expect(fuera.body.details?.campo).toBe('lineas.1.cuenta');
    expect(fuera.body.error).toMatch(/no está en el plan/);
    const grupo = await request(api).post(base()).send(cuerpo('2027-03-15', [L('600', 1, 0), L('57', 0, 1)]));
    expect(grupo.status).toBe(400);
    expect(grupo.body.error).toMatch(/grupo o subgrupo/);
    await prisma.chartOfAccounts.updateMany({ where: { companyId: E, codigo: '629' }, data: { activo: false } });
    const inactiva = await request(api).post(base()).send(cuerpo('2027-03-15', [L('629', 1, 0), L('572', 0, 1)]));
    expect(inactiva.status).toBe(400);
    expect(inactiva.body.error).toMatch(/desactivada/);
    await prisma.chartOfAccounts.updateMany({ where: { companyId: E, codigo: '629' }, data: { activo: true } });
  });

  it('concepto reservado al cierre: 400 en el concepto, y el año sigue abierto', async () => {
    for (const d of ['Cierre ejercicio 2027', 'APERTURA EJERCICIO 2028', 'Regularización ejercicio 2027', 'regularizacion ejercicio 2027', '  cierre contable 2027', 'Cíerre ejercicio 2027']) {
      const r = await request(api).post(base()).send(cuerpo('2027-03-15', [L('600', 1, 0), L('572', 0, 1)], d));
      expect(r.status).toBe(400);
      expect(r.body.details?.campo).toBe('descripcion');
    }
    expect(await estadoCierreAnio(E, 2027)).toBe('ABIERTO');
    const ok = await request(api).post(base()).send(cuerpo('2027-03-15', [L('600', 1, 0), L('572', 0, 1)], 'Ajuste previo al cierre ejercicio 2027'));
    expect(ok.status).toBe(201);
  });

  it('tres altas a la vez: números AJUSTE distintos', async () => {
    const rs = await Promise.all([1, 2, 3].map((i) => request(api).post(base()).send(cuerpo('2027-03-20', [L('600', i, 0), L('572', 0, i)]))));
    expect(rs.map((r) => r.status)).toEqual([201, 201, 201]);
    expect(new Set(rs.map((r) => r.body.numeroAsiento)).size).toBe(3);
  });
});

describe('asiento manual: periodo y año de la gestoría', () => {
  it('mes bloqueado, ejercicio cerrado y año de la gestoría: no se crea nada', async () => {
    const E = await empresa('periodo');
    const api = app(E);
    const url = `/companies/${E}/accounting/journal-entries`;
    await cambiarEstadoPeriodo(E, 2027, 2, 'bloqueado');
    await prisma.fiscalYear.create({ data: { companyId: E, label: '2025', fechaInicio: '2025-01-01', fechaFin: '2025-12-31', estado: 'CLOSED' } });
    const antes = await cuantos(E);
    const bloq = await request(api).post(url).send(cuerpo('2027-02-15', [L('600', 1, 0), L('572', 0, 1)]));
    expect(bloq.status).toBe(400);
    expect(bloq.body.details?.motivo).toBe('periodo_bloqueado');
    const cerrado = await request(api).post(url).send(cuerpo('2025-06-01', [L('600', 1, 0), L('572', 0, 1)]));
    expect(cerrado.status).toBe(400);
    expect(cerrado.body.details?.motivo).toBe('ejercicio_cerrado');

    const G = await empresa('gestoria');
    await prisma.fiscalYear.create({ data: { companyId: G, label: '2026', fechaInicio: '2026-01-01', fechaFin: '2026-12-31', llevanza: 'EXTERNA' } });
    const ext = await request(app(G)).post(`/companies/${G}/accounting/journal-entries`).send(cuerpo('2026-05-01', [L('600', 1, 0), L('572', 0, 1)]));
    expect(ext.status).toBe(409);
    expect(ext.body.details?.motivo).toBe('llevanza_externa');
    expect(await cuantos(E)).toBe(antes);
    expect(await cuantos(G)).toBe(0);
  });

  it('borrador atrapado en un mes que se bloquea: no se aprueba ni se guarda con esa fecha; con otra, sí', async () => {
    const E = await empresa('atrapado');
    const api = app(E);
    const url = `/companies/${E}/accounting/journal-entries`;
    const r = await request(api).post(url).send(cuerpo('2027-04-10', [L('600', 10, 0), L('572', 0, 10)]));
    await cambiarEstadoPeriodo(E, 2027, 4, 'bloqueado');
    const id = r.body.journalEntryId;
    const ap = await request(api).post(`${url}/${id}/approve`).send({});
    expect(ap.status).toBe(400);
    expect(ap.body.details?.motivo).toBe('periodo_bloqueado');
    expect((await request(api).put(`${url}/${id}`).send(cuerpo('2027-04-10', [L('600', 10, 0), L('572', 0, 10)]))).status).toBe(400);
    expect((await request(api).put(`${url}/${id}`).send(cuerpo('2027-05-02', [L('600', 10, 0), L('572', 0, 10)]))).status).toBe(200);
    const ok = await request(api).post(`${url}/${id}/approve`).send({});
    expect(ok.status).toBe(200);
    expect(ok.body.estado).toBe('POSTED');
  });
});

describe('asiento manual: editar, anular, detalle, permisos y empresa', () => {
  let E: string;
  let api: ReturnType<typeof app>;
  const url = () => `/companies/${E}/accounting/journal-entries`;
  const crear = async (fecha: string, lineas: Linea[], descripcion?: string) => (await request(api).post(url()).send(cuerpo(fecha, lineas, descripcion))).body.journalEntryId as string;
  const contabilizar = async (id: string) => expect((await request(api).post(`${url()}/${id}/approve`).send({})).status).toBe(200);
  let numero = 0;
  const asientoAjeno = (extra: Record<string, unknown>) =>
    prisma.journalEntry.create({
      data: {
        companyId: E,
        fecha: new Date('2027-03-10T00:00:00.000Z'),
        numeroAsiento: `TEST-${SUFIJO}-${++numero}`,
        descripcion: 'Asiento de otro origen',
        origen: 'AJUSTE_MANUAL',
        estado: 'DRAFT',
        lineas: { createMany: { data: [{ accountCode: '600', accountName: 'Compras', debe: 5, haber: 0, companyId: E }, { accountCode: '572', accountName: 'Bancos', debe: 0, haber: 5, companyId: E }] } },
        ...extra,
      },
    });

  beforeAll(async () => {
    E = await empresa('cambios');
    api = app(E);
  });

  it('editar un borrador: mismo número, líneas nuevas y auditoría con antes y después', async () => {
    const id = await crear('2027-03-10', [L('600', 50, 0), L('572', 0, 50)]);
    const antes = await prisma.journalEntry.findUniqueOrThrow({ where: { id } });
    const r = await request(api).put(`${url()}/${id}`).send(cuerpo('2027-03-11', [L('621', 80, 0), L('572', 0, 80)], 'Alquiler de marzo'));
    expect(r.status).toBe(200);
    expect(r.body.numeroAsiento).toBe(antes.numeroAsiento);
    const lineas = await prisma.journalEntryLine.findMany({ where: { entryId: id } });
    expect(lineas).toHaveLength(2);
    expect(lineas.some((l) => l.accountCode === '600')).toBe(false);
    const log = await prisma.auditLog.findFirstOrThrow({ where: { companyId: E, action: 'EDITAR_ASIENTO_MANUAL', resourceId: id } });
    expect(log.meta).toMatchObject({ antes: { descripcion: 'Ajuste de prueba' }, despues: { descripcion: 'Alquiler de marzo' } });
  });

  it('no se edita uno contabilizado, uno de factura, el traspaso a la 4709 ni un AJUSTE_MANUAL antiguo (que se sigue aprobando)', async () => {
    const id = await crear('2027-03-10', [L('600', 5, 0), L('572', 0, 5)]);
    await contabilizar(id);
    const c = cuerpo('2027-03-10', [L('600', 5, 0), L('572', 0, 5)]);
    expect((await request(api).put(`${url()}/${id}`).send(c)).status).toBe(409);
    const factura = await asientoAjeno({ origen: 'FACTURA_GASTO' });
    expect((await request(api).put(`${url()}/${factura.id}`).send(c)).status).toBe(409);
    const traspaso = await asientoAjeno({ invoiceType: 'TRASPASO_4709' });
    expect((await request(api).put(`${url()}/${traspaso.id}`).send(c)).status).toBe(409);
    const antiguo = await asientoAjeno({});
    expect((await request(api).put(`${url()}/${antiguo.id}`).send(c)).status).toBe(409);
    await contabilizar(antiguo.id);
  });

  it('el PATCH de una línea no cuela una línea con Debe y Haber a la vez: aprobar da 400 y sigue en borrador', async () => {
    const id = await crear('2027-03-12', [L('600', 50, 0), L('572', 0, 50)]);
    const l600 = await prisma.journalEntryLine.findFirstOrThrow({ where: { entryId: id, accountCode: '600' } });
    // Cuadra (Debe 100, Haber 100) y el PATCH lo admite, pero la línea lleva importe en las dos columnas.
    const p = await request(api).patch(`${url()}/${id}/lines/${l600.id}`).send({ debe: 100, haber: 50 });
    expect(p.status).toBe(200);
    expect((await request(api).post(`${url()}/${id}/approve`).send({})).status).toBe(400);
    expect((await prisma.journalEntry.findUniqueOrThrow({ where: { id } })).estado).toBe('DRAFT');
  });

  it('anular un borrador: REVERSED; dos veces, 409', async () => {
    const id = await crear('2027-03-12', [L('600', 7, 0), L('572', 0, 7)]);
    // MC-07: sin motivo (o en blanco), 400 y nada cambia.
    expect((await request(api).post(`${url()}/${id}/anular`).send({})).status).toBe(400);
    expect((await request(api).post(`${url()}/${id}/anular`).send({ motivo: '   ' })).status).toBe(400);
    expect((await prisma.journalEntry.findUniqueOrThrow({ where: { id } })).estado).toBe('DRAFT');
    const r = await request(api).post(`${url()}/${id}/anular`).send({ motivo: 'Borrador de prueba' });
    expect(r.status).toBe(200);
    expect(r.body.contraasiento).toBeNull();
    expect(r.body.revertido).toMatch(/^AJUSTE-/);
    expect((await prisma.journalEntry.findUniqueOrThrow({ where: { id } })).estado).toBe('REVERSED');
    const otra = await request(api).post(`${url()}/${id}/anular`).send({ motivo: 'Otra vez' });
    expect(otra.status).toBe(409);
    expect(otra.body.error).toMatch(/ya está anulado/);
  });

  it('anular uno contabilizado con el mes abierto: REVERSED sin contraasiento y el saldo vuelve a cero', async () => {
    const id = await crear('2027-07-10', [L('629', 300, 0), L('572', 0, 300)]);
    await contabilizar(id);
    expect(await saldo(E, '629')).toBe(300);
    const r = await request(api).post(`${url()}/${id}/anular`).send({ motivo: 'duplicado' });
    expect(r.status).toBe(200);
    expect(r.body.contraasiento).toBeNull();
    expect((await prisma.journalEntry.findUniqueOrThrow({ where: { id } })).estado).toBe('REVERSED');
    expect(await saldo(E, '629')).toBe(0);
    expect(await prisma.auditLog.count({ where: { companyId: E, action: 'ANULAR_ASIENTO_MANUAL', resourceId: id } })).toBe(1);
  });

  it('anular uno contabilizado con el mes bloqueado: contraasiento en la fecha indicada, y no se anula dos veces', async () => {
    const id = await crear('2027-06-10', [L('629', 300, 0), L('572', 0, 300)]);
    await contabilizar(id);
    await cambiarEstadoPeriodo(E, 2027, 6, 'bloqueado');
    const enBloqueado = await request(api).post(`${url()}/${id}/anular`).send({ fecha: '2027-06-20', motivo: 'error' });
    expect(enBloqueado.status).toBe(400);
    expect((await prisma.journalEntry.findUniqueOrThrow({ where: { id } })).invoiceType).toBe('MANUAL');

    const r = await request(api).post(`${url()}/${id}/anular`).send({ fecha: '2027-08-01', motivo: 'error' });
    expect(r.status).toBe(200);
    expect(r.body.contraasiento).toMatchObject({ id: expect.any(String), numero: expect.stringMatching(/^AJUSTE-/) });
    expect(await prisma.journalEntry.findUniqueOrThrow({ where: { id } })).toMatchObject({ estado: 'POSTED', invoiceType: 'MANUAL_ANULADO' });
    const contra = await prisma.journalEntry.findUniqueOrThrow({ where: { id: r.body.contraasiento.id }, include: { lineas: true } });
    expect(contra).toMatchObject({ estado: 'POSTED', origen: 'AJUSTE_MANUAL', invoiceType: 'MANUAL_ANULACION', invoiceId: id });
    expect(contra.fecha.toISOString().slice(0, 10)).toBe('2027-08-01');
    expect(contra.lineas.find((l) => l.accountCode === '629')).toMatchObject({ haber: 300 });
    expect(contra.lineas.find((l) => l.accountCode === '572')).toMatchObject({ debe: 300 });
    expect(await saldo(E, '629')).toBe(0);
    // MC-07: la reversion deja quien, el motivo, el original y el contraasiento.
    const rev = await prisma.auditLog.findFirstOrThrow({ where: { companyId: E, action: 'REVERTIR_ASIENTO', resourceId: id } });
    expect(rev.meta).toMatchObject({ motivo: 'error', original: { id }, contraasiento: { id: contra.id } });
    expect((await request(api).post(`${url()}/${id}/anular`).send({ fecha: '2027-08-01', motivo: 'otra' })).status).toBe(409);
    expect((await request(api).post(`${url()}/${contra.id}/anular`).send({ fecha: '2027-08-01', motivo: 'otra' })).status).toBe(409);

    // Detalle: el contraasiento no busca factura y el original dice quién lo anuló.
    const dContra = await request(api).get(`${url()}/${contra.id}`);
    expect(dContra.status).toBe(200);
    expect(dContra.body).toMatchObject({ factura: null, esManual: false });
    const dOriginal = await request(api).get(`${url()}/${id}`);
    expect(dOriginal.body.anuladoPor).toMatchObject({ id: contra.id, numeroAsiento: contra.numeroAsiento });
  });

  it('detalle: un borrador manual se puede editar y anular; uno de factura, no', async () => {
    const id = await crear('2027-03-12', [L('600', 9, 0), L('572', 0, 9)]);
    const d = await request(api).get(`${url()}/${id}`);
    expect(d.body).toMatchObject({ esManual: true, permitidoEditar: true, permitidoAnular: true });
    const factura = await asientoAjeno({ origen: 'FACTURA_GASTO' });
    const df = await request(api).get(`${url()}/${factura.id}`);
    expect(df.body).toMatchObject({ esManual: false, permitidoEditar: false, permitidoAnular: false });
  });

  it('sin permiso de escritura: 403 al crear, editar y anular; la lista se ve', async () => {
    const id = await crear('2027-03-12', [L('600', 3, 0), L('572', 0, 3)]);
    const lector = app(E, ['contabilidad:read']);
    const c = cuerpo('2027-03-12', [L('600', 3, 0), L('572', 0, 3)]);
    expect((await request(lector).post(url()).send(c)).status).toBe(403);
    expect((await request(lector).put(`${url()}/${id}`).send(c)).status).toBe(403);
    expect((await request(lector).post(`${url()}/${id}/anular`).send({})).status).toBe(403);
    expect((await request(lector).get(url())).status).toBe(200);
  });

  it('el asiento de otra empresa no se toca desde la ruta de esta: 404', async () => {
    const B = await empresa('otra');
    const deB = (await request(app(B)).post(`/companies/${B}/accounting/journal-entries`).send(cuerpo('2027-03-12', [L('600', 4, 0), L('572', 0, 4)]))).body.journalEntryId;
    const c = cuerpo('2027-03-12', [L('600', 8, 0), L('572', 0, 8)]);
    expect((await request(api).put(`${url()}/${deB}`).send(c)).status).toBe(404);
    expect((await request(api).post(`${url()}/${deB}/anular`).send({ motivo: 'ajeno' })).status).toBe(404);
    expect((await request(api).post(`${url()}/${deB}/approve`).send({})).status).toBe(404);
    expect((await prisma.journalEntry.findUniqueOrThrow({ where: { id: deB } })).estado).toBe('DRAFT');
  });
});
