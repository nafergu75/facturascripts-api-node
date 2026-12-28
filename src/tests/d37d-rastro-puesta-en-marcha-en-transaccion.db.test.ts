/**
 * D37 (puesta en marcha): el rastro de importar y anular la apertura, importar y anular
 * el diario, trasladar el plan anterior y enlazar una subcuenta a una ficha se graba
 * DENTRO de la transacción de la operación. Antes lo escribía el controlador, después y
 * aparte: si esa escritura fallaba, los asientos quedaban importados (o anulados) sin
 * rastro de quién lo hizo.
 *
 *  A) si el rastro no se puede grabar, la operación se deshace entera;
 *  B) en el caso normal queda UNA sola fila por operación, con la acción y el detalle de siempre.
 *
 * El comparativo también va en su transacción, con sus propias pruebas: IMPORTAR_COMPARATIVO en
 * d37n-rastro-comparativo y BORRAR_COMPARATIVO en d37j-rastro-alta-y-comparativo.
 *
 * Por las rutas reales de /puesta-en-marcha. Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, jest } from '@jest/globals';
import { randomBytes } from 'crypto';
import express from 'express';
import request from 'supertest';
import * as XLSX from 'xlsx';
import { prisma } from '../config/database';
import { errorMiddleware } from '../middleware/error.middleware';
import puestaEnMarchaRoutes from '../routes/puestaEnMarcha.routes';
import * as auditoria from '../services/auditoria.service';
import { asegurarPlanContableEmpresa } from '../services/chart-of-accounts.service';
import { controlCif } from '../utils/nif';
import { borrarEmpresas } from './b7-c1-limpieza';

function hostDeLaBd(): string {
  try {
    return new URL(process.env.DATABASE_URL ?? '').hostname;
  } catch {
    return '';
  }
}
const BD_DE_PRUEBAS = process.env.CI === 'true' || ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(hostDeLaBd());
const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

const E = `d37d-${Date.now()}${randomBytes(3).toString('hex')}`;
const USUARIO = 'u-d37d';

function app() {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => {
    req.user = { userId: USUARIO, email: 'admin@test.local', roles: ['admin'], companies: [E], rolesPorEmpresa: { [E]: ['admin'] }, sesionVerificada: true } as never;
    req.companyId = E;
    next();
  });
  a.use('/puesta-en-marcha', puestaEnMarchaRoutes);
  a.use(errorMiddleware);
  return a;
}
type Respuesta = { status: number; body: any };
const resp = (x: { status: number; body: unknown }): Respuesta => ({ status: x.status, body: x.body });
const post = (ruta: string, cuerpo: object) => request(app()).post(`/puesta-en-marcha/${ruta}`).send(cuerpo).then(resp);
const borrar = (ruta: string) => request(app()).delete(`/puesta-en-marcha/${ruta}?ejercicio=2026`).then(resp);

const APERTURA = { ejercicio: 2026, cuentas: [{ codigo: '57200001', nombre: 'Banco', saldo: 3000 }, { codigo: '100', nombre: 'Capital social', saldo: -3000 }] };
const PLAN = { cuentas: [{ codigo: '62800001', nombre: 'Luz de la oficina' }, { codigo: '43000002', nombre: 'Cliente Sin Nif SL' }] };

/** Tres asientos de diciembre de 2026. */
function diario(): Buffer {
  const filas = [
    ['Libro diario 2026'],
    ['Asiento', 'Fecha', 'Cuenta', 'Título', 'Concepto', 'Debe', 'Haber'],
    [1, '05/12/2026', '623', 'Servicios de profesionales independientes', 'Asesoría de diciembre', 500, ''],
    [1, '05/12/2026', '57200001', 'Banco', 'Asesoría de diciembre', '', 500],
    [2, '12/12/2026', '57200001', 'Banco', 'Venta al contado', 1000, ''],
    [2, '12/12/2026', '700', 'Ventas', 'Venta al contado', '', 1000],
    [3, '20/12/2026', '628', 'Suministros', 'Luz de diciembre', 80.5, ''],
    [3, '20/12/2026', '57200001', 'Banco', 'Luz de diciembre', '', 80.5],
  ];
  const libro = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(libro, XLSX.utils.aoa_to_sheet(filas), 'Diario');
  return XLSX.write(libro, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
}
const subirDiario = () => request(app()).post('/puesta-en-marcha/diario').attach('archivo', diario(), 'diario.xlsx').then(resp);

const ACCIONES = ['IMPORTAR_APERTURA', 'ANULAR_APERTURA', 'IMPORTAR_DIARIO', 'ANULAR_DIARIO_IMPORTADO', 'IMPORTAR_PLAN_ANTERIOR', 'ENLAZAR_SUBCUENTA_TERCERO'];
/** Todo lo que una operación deshecha no puede mover. */
async function foto() {
  const [asientos, cuentas, clientes, rastro] = await Promise.all([
    prisma.journalEntry.findMany({ where: { companyId: E }, select: { id: true, origen: true, estado: true }, orderBy: { id: 'asc' } }),
    prisma.chartOfAccounts.findMany({ where: { companyId: E }, select: { codigo: true, activo: true }, orderBy: { codigo: 'asc' } }),
    prisma.customer.findMany({ where: { companyId: E }, select: { id: true, subcuenta430: true }, orderBy: { id: 'asc' } }),
    prisma.auditLog.count({ where: { companyId: E, action: { in: ACCIONES } } }),
  ]);
  return { asientos, cuentas, clientes, rastro };
}
const filas = (action: string) => prisma.auditLog.findMany({ where: { companyId: E, action } });

/** Con el rastro roto: 5xx, el rastro se intentó y no ha cambiado nada. */
async function seDeshace(operacion: () => Promise<Respuesta>): Promise<void> {
  const antes = await foto();
  const espia = jest.spyOn(auditoria, 'registrarAuditoriaEnTransaccion').mockRejectedValue(new Error('corte al grabar el rastro'));
  const r = await operacion();
  expect(espia).toHaveBeenCalled();
  expect(r.status).toBeGreaterThanOrEqual(500);
  espia.mockRestore();
  expect(await foto()).toEqual(antes);
}

describeBd('D37: el rastro de la puesta en marcha va en la transacción de la operación', () => {
  beforeAll(async () => {
    await prisma.company.create({ data: { id: E, name: `Empresa ${E}`, fsBaseUrl: '', fsApiKeyEnc: '', isActive: true } });
    await prisma.legalConfig.create({ data: { companyId: E, denominacion: `Empresa ${E} SL`, nif: 'B10000000' } });
    await asegurarPlanContableEmpresa(E);
  }, 120_000);

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    await prisma.auditLog.deleteMany({ where: { companyId: E } });
    await borrarEmpresas([E]);
  }, 120_000);

  it('importar la apertura: sin rastro no queda el asiento; con rastro, una fila', async () => {
    await seDeshace(() => post('apertura', APERTURA));
    const r = await post('apertura', APERTURA);
    expect(r.status).toBe(201);
    const f = await filas('IMPORTAR_APERTURA');
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({
      userId: USUARIO,
      resourceType: 'ASIENTO',
      resourceId: r.body.data.asiento.id,
      meta: { ejercicio: 2026, numero: r.body.data.asiento.numero, cuentas: 2, anulados: 0 },
    });
  });

  it('importar el diario: sin rastro no queda ningún asiento; con rastro, una fila', async () => {
    await seDeshace(subirDiario);
    const r = await subirDiario();
    expect(r.status).toBe(201);
    expect(r.body.data.asientosCreados).toBe(3);
    const f = await filas('IMPORTAR_DIARIO');
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ userId: USUARIO, resourceType: 'EJERCICIO', resourceId: '2026', meta: { asientos: 3, anulados: 0, cuentasCreadas: r.body.data.cuentasCreadas } });
  });

  it('anular el diario importado: sin rastro siguen vivos; con rastro, una fila', async () => {
    await seDeshace(() => borrar('diario'));
    const r = await borrar('diario');
    expect(r.status).toBe(200);
    const f = await filas('ANULAR_DIARIO_IMPORTADO');
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ userId: USUARIO, resourceType: 'EJERCICIO', resourceId: '2026', meta: { anulados: 3 } });
  });

  it('anular la apertura: sin rastro sigue contabilizada; con rastro, una fila', async () => {
    await seDeshace(() => borrar('apertura'));
    const r = await borrar('apertura');
    expect(r.status).toBe(200);
    const f = await filas('ANULAR_APERTURA');
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ userId: USUARIO, resourceType: 'EJERCICIO', resourceId: '2026', meta: { anulados: 1 } });
  });

  it('trasladar el plan anterior: sin rastro no se crea ninguna cuenta; con rastro, una fila', async () => {
    await seDeshace(() => post('plan', PLAN));
    const r = await post('plan', PLAN);
    expect(r.status).toBe(201);
    const d = r.body.data;
    expect(d.cuentasCreadas).toBeGreaterThan(0);
    const f = await filas('IMPORTAR_PLAN_ANTERIOR');
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({
      userId: USUARIO,
      resourceType: 'PLAN_CONTABLE',
      resourceId: E,
      meta: { cuentasCreadas: d.cuentasCreadas, fichasEnlazadas: d.fichasEnlazadas, fichasCreadas: d.fichasCreadas, pendientes: d.pendientes, longitudFijada: d.longitudFijada },
    });
  });

  it('enlazar una subcuenta a una ficha nueva: sin rastro no se crea la ficha; con rastro, una fila', async () => {
    const siete = String(3000000 + (Date.now() % 6999999)).slice(0, 7);
    const cuerpo = { codigo: '43000002', nueva: { nombreFiscal: 'Cliente Sin Nif SL', nifCif: `B${siete}${controlCif(siete).cifra}` } };
    await seDeshace(() => post('plan/enlazar', cuerpo));
    const r = await post('plan/enlazar', cuerpo);
    expect(r.status).toBe(200);
    const f = await filas('ENLAZAR_SUBCUENTA_TERCERO');
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ userId: USUARIO, resourceType: 'CLIENTE', resourceId: r.body.data.fichaId, meta: { codigo: '43000002', tipo: 'cliente', fichaId: r.body.data.fichaId, fichaCreada: true } });
  });
});
