/**
 * B9-2-02 y B9-2-01-R1, en los cobros y pagos de facturas. Registrar un cobro comprobaba la
 * fecha FUERA de su transacción y grababa el asiento en firme sin volver a mirarla; anularlo
 * decidía fuera si el mes seguía abierto y dentro dejaba el asiento en REVERSED. Si entre
 * medias otro usuario bloqueaba el mes o cerraba el ejercicio, el cobro (o su anulación)
 * cambiaba los saldos de un periodo que ya no admite apuntes: el año cerrado dejaba de estar
 * a cero.
 *
 * El orden se fuerza sin depender del reloj: el bloqueo del mes o el cierre, enteros, se cuelan
 * justo antes de que el cobro abra su transacción (cuando llama a conReintento). Vale igual
 * con una sola conexión. El ejercicio es siempre el año pasado.
 *
 * Necesita MySQL.
 */
import { describe, it, expect, afterAll, afterEach, jest } from '@jest/globals';
import { randomBytes } from 'crypto';
import { prisma } from '../config/database';
import { AccountingEngineController } from '../controllers/accounting-engine.controller';
import { asegurarPlanContableEmpresa } from '../services/chart-of-accounts.service';
import { ejecutarCierreEjercicio } from '../services/cierreEjercicio.service';
import { anularCobroFactura, registrarCobroFactura } from '../services/cobrosPagos.service';
import { cambiarBloqueoMes } from '../services/periodos.service';
import * as reintento from '../utils/reintento';
import { borrarEmpresas } from './b7-c1-limpieza';
import { saldosPorCuenta } from './b7-e1-ayuda';

const SUFIJO = `${Date.now()}${randomBytes(3).toString('hex')}`;
/** El año pasado: siempre se puede cerrar y la prueba no depende del día en que se lance. */
const Y = new Date().getUTCFullYear() - 1;
const FECHA_COBRO = `${Y}-03-10`;
const motor = new AccountingEngineController();
const empresas: string[] = [];

/** Empresa nueva con una venta de 1.210 de marzo del año pasado, contabilizada, y un banco. */
async function empresaConVenta() {
  const E = `b9-2-02-cobro-${empresas.length}-${SUFIJO}`;
  empresas.push(E);
  await prisma.company.create({ data: { id: E, name: 'B9-2-02 Cobros SL', fsBaseUrl: 'http://localhost:8080', fsApiKeyEnc: 'k' } });
  await prisma.companyCierreConfig.create({ data: { companyId: E, exigirCuadreBancos: false, toleranciaCuadre: 0.01 } });
  await prisma.legalConfig.create({ data: { companyId: E, tipoSociedad: 'SL', pais: 'ES', denominacion: 'B9-2-02 Cobros SL', nif: 'B10000008' } });
  await asegurarPlanContableEmpresa(E);
  const customerId = (await prisma.customer.create({ data: { companyId: E, nombreFiscal: 'Cliente de Mentira SL', nifCif: 'B20000006' } })).id;
  const bancoId = (await prisma.bankAccount.create({ data: { companyId: E, iban: 'ES0000000000000000000001', bancoNombre: 'Banco de Mentira', subcuentaCodigo: '5720001' } })).id;
  const f = await prisma.incomeInvoice.create({
    data: {
      companyId: E,
      customerId,
      serie: 'ING',
      numero: 1,
      numeroCompleto: `ING-1-${SUFIJO}`,
      fechaEmision: `${Y}-03-01`,
      fechaVencimiento: '2099-12-31',
      baseTotal: 1000,
      ivaTotal: 210,
      retencionTotal: 0,
      totalFactura: 1210,
    },
  });
  expect((await motor.contabilizarFacturaIngreso(E, f.id)).estado).toBe('POSTED');
  return { E, facturaId: f.id, cobro: { fecha: FECHA_COBRO, cuentaBancariaId: bancoId } };
}

/** Cuela `intruso`, entero, justo antes de que la siguiente operación abra su transacción. */
function colarAntesDeLaTransaccion(intruso: () => Promise<unknown>) {
  const real = reintento.conReintento;
  const estado = { colado: false, resultado: undefined as unknown };
  jest.spyOn(reintento, 'conReintento').mockImplementation((async (fn: () => Promise<unknown>, opciones?: Parameters<typeof real>[1]) => {
    if (!estado.colado) {
      estado.colado = true;
      estado.resultado = await intruso();
    }
    return real(fn, opciones);
  }) as typeof real);
  return estado;
}

const enY = { fecha: { gte: new Date(Date.UTC(Y, 0, 1)), lt: new Date(Date.UTC(Y + 1, 0, 1)) } };
const conSaldo = (m: Map<string, number>) => Object.fromEntries([...m].filter(([, v]) => v !== 0));
const cobrosActivos = (E: string) => prisma.invoicePayment.count({ where: { companyId: E, estado: 'ACTIVO' } });
const asientosDeCobro = (E: string, estados: string[]) => prisma.journalEntry.count({ where: { companyId: E, origen: 'TESORERIA', estado: { in: estados } } });
const error = (p: Promise<unknown>) => p.then(() => null, (e: { statusCode?: number }) => e);

describe('B9-2-02: cobrar o anular un cobro mientras se bloquea el mes o se cierra el ejercicio', () => {
  afterAll(async () => {
    await prisma.auditLog.deleteMany({ where: { companyId: { in: empresas } } });
    await borrarEmpresas(empresas);
  }, 60_000);

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('sin carrera, el cobro se registra y se anula como siempre', async () => {
    const { E, facturaId, cobro } = await empresaConVenta();
    const r = await registrarCobroFactura(E, 'INGRESO', facturaId, cobro);
    expect(r.resumen).toMatchObject({ importeCobrado: 1210, estado: 'PAID' });
    expect(await asientosDeCobro(E, ['POSTED'])).toBe(1);
    const a = await anularCobroFactura(E, 'INGRESO', facturaId, r.cobro.id);
    expect(a.contraasiento).toBe(false);
    expect(await asientosDeCobro(E, ['POSTED'])).toBe(0);
    expect(await asientosDeCobro(E, ['REVERSED'])).toBe(1);
  });

  it('cobro: si bloquean el mes entre la comprobación y la transacción, no entra en el mes bloqueado', async () => {
    const { E, facturaId, cobro } = await empresaConVenta();
    const colada = colarAntesDeLaTransaccion(() => cambiarBloqueoMes(E, Y, 3, 'bloqueado'));

    const e = await error(registrarCobroFactura(E, 'INGRESO', facturaId, cobro));

    expect(colada.colado).toBe(true);
    expect(await cobrosActivos(E)).toBe(0);
    expect(await asientosDeCobro(E, ['POSTED'])).toBe(0);
    expect(e?.statusCode).toBe(400);
  });

  it('cobro: si cierran el ejercicio entre la comprobación y la transacción, el año cerrado sigue a cero', async () => {
    const { E, facturaId, cobro } = await empresaConVenta();
    const colada = colarAntesDeLaTransaccion(() => ejecutarCierreEjercicio(E, Y));

    const e = await error(registrarCobroFactura(E, 'INGRESO', facturaId, cobro));

    expect(colada.resultado).toBeTruthy();
    expect((await prisma.fiscalYear.findFirst({ where: { companyId: E, label: String(Y) } }))?.estado).toBe('CLOSED');
    expect(await cobrosActivos(E)).toBe(0);
    expect(conSaldo(await saldosPorCuenta(E, enY))).toEqual({});
    expect(e?.statusCode).toBe(400);
  });

  it('anulación: si bloquean el mes entre la comprobación y la transacción, el asiento del mes bloqueado no cambia', async () => {
    const { E, facturaId, cobro } = await empresaConVenta();
    const r = await registrarCobroFactura(E, 'INGRESO', facturaId, cobro);
    const colada = colarAntesDeLaTransaccion(() => cambiarBloqueoMes(E, Y, 3, 'bloqueado'));

    const e = await error(anularCobroFactura(E, 'INGRESO', facturaId, r.cobro.id));

    expect(colada.colado).toBe(true);
    // El asiento del cobro sigue contando en el mes bloqueado; el cobro, activo (se anula después con contraasiento).
    expect(await asientosDeCobro(E, ['POSTED'])).toBe(1);
    expect(await asientosDeCobro(E, ['REVERSED'])).toBe(0);
    expect(await cobrosActivos(E)).toBe(1);
    expect(e?.statusCode).toBe(400);
  });

  it('anulación: si cierran el ejercicio entre la comprobación y la transacción, el año cerrado sigue a cero', async () => {
    const { E, facturaId, cobro } = await empresaConVenta();
    const r = await registrarCobroFactura(E, 'INGRESO', facturaId, cobro);
    const colada = colarAntesDeLaTransaccion(() => ejecutarCierreEjercicio(E, Y));

    const e = await error(anularCobroFactura(E, 'INGRESO', facturaId, r.cobro.id));

    expect(colada.resultado).toBeTruthy();
    expect(await asientosDeCobro(E, ['REVERSED'])).toBe(0);
    expect(await cobrosActivos(E)).toBe(1);
    expect(conSaldo(await saldosPorCuenta(E, enY))).toEqual({});
    expect(e?.statusCode).toBe(400);
  });
});
