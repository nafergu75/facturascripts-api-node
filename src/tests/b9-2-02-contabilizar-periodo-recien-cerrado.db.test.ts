/**
 * B9-2-02 y B9-2-01-R1. Contabilizar una factura desde el Motor contable comprobaba la fecha
 * FUERA de su transacción y grababa el asiento ya en firme (POSTED) sin volver a mirarla: si
 * entre medias otro usuario cerraba el ejercicio o bloqueaba el mes, el asiento se confirmaba
 * en un ejercicio recién cerrado (que ya no quedaba a cero) o en un mes recién bloqueado.
 *
 * El orden se fuerza sin depender del reloj: el cierre (o el bloqueo del mes), entero, se cuela
 * en una lectura que la contabilización hace después de comprobar la fecha y antes de abrir su
 * transacción. Vale igual con una sola conexión. El ejercicio es siempre el año pasado.
 *
 * Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, jest } from '@jest/globals';
import { randomBytes } from 'crypto';
import express from 'express';
import request from 'supertest';
import { prisma } from '../config/database';
import { errorMiddleware } from '../middleware/error.middleware';
import { accountingEngineRoutes } from '../routes/accounting-engine.routes';
import { asegurarPlanContableEmpresa } from '../services/chart-of-accounts.service';
import { ejecutarCierreEjercicio } from '../services/cierreEjercicio.service';
import * as gastos from '../services/expense-invoices.service';
import { cambiarBloqueoMes } from '../services/periodos.service';
import * as subcuentas from '../services/terceros/subcuentas';
import { controlCif } from '../utils/nif';
import { borrarEmpresas } from './b7-c1-limpieza';
import { saldosPorCuenta } from './b7-e1-ayuda';
import { crearGastoSinAsiento } from './ayuda-gasto-sin-asiento';

const SUFIJO = `${Date.now()}${randomBytes(3).toString('hex')}`;
const E = `b9-2-02-${SUFIJO}`;
/** El año pasado: siempre se puede cerrar y la prueba no depende del día en que se lance. */
const Y = new Date().getUTCFullYear() - 1;
let proveedorId = '';
let clienteId = '';

const usuario = {
  userId: 'u-b9-2-02',
  email: 'contable@test.local',
  roles: ['contable'],
  companies: [E],
  rolesPorEmpresa: { [E]: ['contable'] },
  sesionVerificada: true,
} as never;

/** El motor contable montado como en routes/index.ts (/companies/:companyId/accounting). */
function appMotor() {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => {
    req.user = usuario;
    next();
  });
  a.use('/companies/:companyId/accounting', accountingEngineRoutes);
  a.use(errorMiddleware);
  return a;
}
const contabilizar = (id: string, tipo: 'GASTO' | 'INGRESO') => request(appMotor()).post(`/companies/${E}/accounting/contabilizar/${id}?tipo=${tipo}`).send({});

/** Factura de gasto anterior al alta con asiento: PENDING y sin asiento. */
const gasto = (mes: string) =>
  crearGastoSinAsiento({
    companyId: E,
    provider: { id: proveedorId },
    serie: 'G',
    fechaEmision: `${Y}-${mes}-10`,
    fechaVencimiento: '2099-12-31',
    tipoGasto: 'SUMINISTROS',
    lineas: [{ descripcion: 'Luz', cantidad: 1, precioUnitario: 1000, tipoIva: 21 }],
  });
let nVenta = 0;
/** Factura de venta definitiva y sin asiento. */
const venta = (mes: string) => {
  nVenta += 1;
  return prisma.incomeInvoice.create({
    data: {
      companyId: E,
      customerId: clienteId,
      serie: 'ING',
      numero: nVenta,
      numeroCompleto: `ING-${nVenta}-${SUFIJO}`,
      fechaEmision: `${Y}-${mes}-10`,
      fechaVencimiento: `${Y}-${mes}-10`,
      baseTotal: 1000,
      ivaTotal: 210,
      retencionTotal: 0,
      totalFactura: 1210,
    },
  });
};
const asientosVivos = (invoiceId: string) =>
  prisma.journalEntry.count({ where: { companyId: E, invoiceId, estado: { in: ['DRAFT', 'PENDING_REVIEW', 'POSTED'] } } });
const estadoGasto = async (id: string) => (await prisma.expenseInvoice.findUniqueOrThrow({ where: { id } })).estado;
const enY = { fecha: { gte: new Date(Date.UTC(Y, 0, 1)), lt: new Date(Date.UTC(Y + 1, 0, 1)) } };
const conSaldo = (m: Map<string, number>) => Object.fromEntries([...m].filter(([, v]) => v !== 0));

describe('B9-2-02: contabilizar desde el motor mientras se bloquea el mes o se cierra el ejercicio', () => {
  beforeAll(async () => {
    await prisma.company.create({ data: { id: E, name: 'B9-2-02 SL', fsBaseUrl: 'http://localhost:8080', fsApiKeyEnc: 'k' } });
    await prisma.companyCierreConfig.create({ data: { companyId: E, exigirCuadreBancos: false, toleranciaCuadre: 0.01 } });
    const siete = String(3000000 + (Date.now() % 6999999)).slice(0, 7);
    await prisma.legalConfig.create({ data: { companyId: E, tipoSociedad: 'SL', pais: 'ES', denominacion: 'B9-2-02 SL', nif: `B${siete}${controlCif(siete).cifra}` } });
    await asegurarPlanContableEmpresa(E);
    proveedorId = (await prisma.supplier.create({ data: { companyId: E, nombreFiscal: 'Suministros Levante SL', nifCif: 'B20000006' } })).id;
    clienteId = (await prisma.customer.create({ data: { companyId: E, nombreFiscal: 'Cliente de Mentira SL', nifCif: 'B30000004' } })).id;
    // Algo que cerrar: 10.000 de capital en el banco y 500 de ventas.
    const apuntes: Array<[string, string, Array<[string, number, number]>]> = [
      ['01-02', 'AJUSTE_MANUAL', [['572', 10000, 0], ['100', 0, 10000]]],
      ['01-20', 'FACTURA_INGRESO', [['572', 500, 0], ['700', 0, 500]]],
    ];
    for (const [i, [dia, origen, lineas]] of apuntes.entries()) {
      await prisma.journalEntry.create({
        data: {
          companyId: E,
          fecha: new Date(`${Y}-${dia}T00:00:00Z`),
          numeroAsiento: `B9202-${SUFIJO}-${i}`,
          descripcion: `${origen} ${dia}`,
          origen,
          estado: 'POSTED',
          lineas: { create: lineas.map(([accountCode, debe, haber]) => ({ accountCode, accountName: accountCode, debe, haber, companyId: E })) },
        },
      });
    }
  }, 60_000);

  afterAll(async () => {
    await prisma.auditLog.deleteMany({ where: { companyId: E } });
    await borrarEmpresas([E]);
  }, 60_000);

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('sin carrera, el gasto y la venta se contabilizan como siempre', async () => {
    const g = await gasto('02');
    const rg = await contabilizar(g.id, 'GASTO');
    expect(rg.status).toBe(200);
    expect(rg.body.estado).toBe('POSTED');
    expect(await estadoGasto(g.id)).toBe('ACCOUNTED');
    const v = await venta('02');
    const rv = await contabilizar(v.id, 'INGRESO');
    expect(rv.status).toBe(200);
    expect(rv.body.estado).toBe('POSTED');
    expect(await asientosVivos(v.id)).toBe(1);
  });

  it('gasto: si bloquean el mes entre la comprobación y la transacción, no entra en el mes bloqueado', async () => {
    const g = await gasto('03');
    const real = gastos.cuentaAcreedorDePagos;
    let colada = false;
    jest.spyOn(gastos, 'cuentaAcreedorDePagos').mockImplementation(async (...args: Parameters<typeof real>) => {
      if (!colada) {
        colada = true;
        await cambiarBloqueoMes(E, Y, 3, 'bloqueado');
      }
      return real(...args);
    });

    const r = await contabilizar(g.id, 'GASTO');

    expect(colada).toBe(true);
    expect(await asientosVivos(g.id)).toBe(0);
    expect(await estadoGasto(g.id)).not.toBe('ACCOUNTED');
    expect(r.status).toBe(400);
    expect(r.body.error?.details?.motivo ?? r.body.details?.motivo).toBe('periodo_bloqueado');
  });

  it('venta: si bloquean el mes entre la comprobación y la transacción, no entra en el mes bloqueado', async () => {
    const v = await venta('05');
    const real = subcuentas.prepararSubcuentaCliente;
    let colada = false;
    jest.spyOn(subcuentas, 'prepararSubcuentaCliente').mockImplementation(async (...args: Parameters<typeof real>) => {
      if (!colada) {
        colada = true;
        await cambiarBloqueoMes(E, Y, 5, 'bloqueado');
      }
      return real(...args);
    });

    const r = await contabilizar(v.id, 'INGRESO');

    expect(colada).toBe(true);
    expect(await asientosVivos(v.id)).toBe(0);
    expect(r.status).toBe(400);
    // Fuera: una venta definitiva sin asiento no deja cerrar el ejercicio (la prueba siguiente lo cierra).
    await prisma.incomeInvoice.delete({ where: { id: v.id } });
  });

  it('gasto: si cierran el ejercicio entre la comprobación y la transacción, el año cerrado sigue a cero', async () => {
    const g = await gasto('06');
    const real = gastos.cuentaAcreedorDePagos;
    let cierre: unknown = null;
    jest.spyOn(gastos, 'cuentaAcreedorDePagos').mockImplementation(async (...args: Parameters<typeof real>) => {
      if (!cierre) cierre = await ejecutarCierreEjercicio(E, Y);
      return real(...args);
    });

    const r = await contabilizar(g.id, 'GASTO');

    // El cierre se hizo de verdad, entero, mientras la factura estaba a medio contabilizar.
    expect(cierre).toBeTruthy();
    expect((await prisma.fiscalYear.findFirst({ where: { companyId: E, label: String(Y) } }))?.estado).toBe('CLOSED');
    expect(await asientosVivos(g.id)).toBe(0);
    expect(await estadoGasto(g.id)).not.toBe('ACCOUNTED');
    expect(conSaldo(await saldosPorCuenta(E, enY))).toEqual({});
    expect(r.status).toBe(400);
  });
});
