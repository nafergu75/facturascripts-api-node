/**
 * Conciliar un movimiento del banco contra una cuenta (CAL-01 y VMC-N2):
 *  - todo en una transaccion: primero se reclama el movimiento (conciliado
 *    false -> true) y despues se crea el asiento; dos llamadas a la vez dan un
 *    solo asiento, y si falla el asiento el movimiento sigue pendiente;
 *  - se puede deshacer: con el mes abierto el asiento pasa a REVERSED; con el
 *    mes cerrado, contraasiento con la fecha de anulacion. El movimiento vuelve
 *    a quedar pendiente.
 *
 * Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterEach, jest } from '@jest/globals';
import { prisma } from '../config/database';
import { asegurarPlanContableEmpresa } from '../services/chart-of-accounts.service';
import * as asientosService from '../services/asientos.service';
import { conciliarMovimientoConCuenta, desconciliarMovimientoConCuenta } from '../services/conciliacionConfirmar.service';
import { cambiarEstadoPeriodo } from '../services/periodos.service';
import type { HttpError } from '../utils/http-errors';

// MC-07: la auditoria de la anulacion va en la transaccion (registrarAuditoriaEnTransaccion), la real.
jest.mock('../services/auditoria.service', () => ({ ...jest.requireActual<object>('../services/auditoria.service'), registrarAuditoria: jest.fn() }));

const E = `conciliar-cuenta-${Date.now()}`;
let bancoId: string;

async function error(p: Promise<unknown>): Promise<HttpError> {
  try {
    await p;
  } catch (e) {
    return e as HttpError;
  }
  throw new Error('No ha fallado');
}

const movimiento = async (fecha: string, importe: number) =>
  (await prisma.bankMovement.create({ data: { companyId: E, cuentaBancariaId: bancoId, fecha, importe, concepto: 'Comisión', origen: 'csv' } })).id;
const asientosDe = (movId: string) => prisma.journalEntry.findMany({ where: { companyId: E, invoiceId: movId }, include: { lineas: true }, orderBy: { createdAt: 'asc' } });
const mov = (id: string) => prisma.bankMovement.findUniqueOrThrow({ where: { id } });

beforeAll(async () => {
  await prisma.company.create({ data: { id: E, name: 'Conciliar Cuenta SL', fsBaseUrl: 'http://localhost', fsApiKeyEnc: 'k' } });
  await asegurarPlanContableEmpresa(E);
  // Cuenta bancaria con su 572 fuera del plan (dada de alta antes de comprobarlo): se da de alta al conciliar.
  bancoId = (await prisma.bankAccount.create({ data: { companyId: E, iban: 'ES9121000418450200051332', subcuentaCodigo: '57200001' } })).id;
}, 60_000);

afterEach(() => {
  jest.restoreAllMocks();
});

describe('conciliar un movimiento contra una cuenta', () => {
  it('dos llamadas a la vez: un solo asiento y la otra rechazada', async () => {
    const id = await movimiento('2026-05-04', -90);
    const r = await Promise.allSettled([conciliarMovimientoConCuenta(E, id), conciliarMovimientoConCuenta(E, id)]);
    expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    const fallo = r.find((x) => x.status === 'rejected') as PromiseRejectedResult;
    expect([400, 409]).toContain((fallo.reason as HttpError).statusCode);
    const asientos = await asientosDe(id);
    expect(asientos).toHaveLength(1);
    expect(asientos[0]).toMatchObject({ origen: 'TESORERIA', estado: 'POSTED', invoiceType: 'CONCILIACION_CUENTA' });
    expect(asientos[0].lineas.map((l) => [l.accountCode, Number(l.debe), Number(l.haber)]).sort()).toEqual([
      ['555', 90, 0],
      ['57200001', 0, 90],
    ]);
    expect(await mov(id)).toMatchObject({ conciliado: true, referencia: 'subcuenta:555' });
  });

  it('si falla el asiento no queda nada: ni asiento ni movimiento conciliado', async () => {
    const id = await movimiento('2026-05-05', 40);
    const real = asientosService.crearAsientoConApuntes;
    jest.spyOn(asientosService, 'crearAsientoConApuntes').mockImplementation(async (...args) => {
      await real(...args);
      throw new Error('fallo al grabar');
    });
    await expect(conciliarMovimientoConCuenta(E, id)).rejects.toThrow('fallo al grabar');
    expect(await asientosDe(id)).toHaveLength(0);
    expect(await prisma.journalEntry.count({ where: { companyId: E, descripcion: 'Conciliacion Comisión', invoiceId: null } })).toBe(0);
    expect((await mov(id)).conciliado).toBe(false);
  });
});

describe('deshacer la conciliacion contra una cuenta', () => {
  it('con el mes abierto: asiento REVERSED y movimiento pendiente; se puede volver a conciliar', async () => {
    const id = await movimiento('2026-06-10', -25);
    await conciliarMovimientoConCuenta(E, id, '629');
    const r = await desconciliarMovimientoConCuenta(E, id, 'u-1');
    expect(r).toMatchObject({ movimientoConciliado: false, contraasiento: null });
    const [original] = await asientosDe(id);
    expect(original.estado).toBe('REVERSED');
    expect(r.asientoRevertido).toBe(original.numeroAsiento);
    expect(await mov(id)).toMatchObject({ conciliado: false, referencia: null });
    // Otra vez: ya no esta conciliado.
    expect(await error(desconciliarMovimientoConCuenta(E, id, 'u-1'))).toMatchObject({ statusCode: 400 });
    await conciliarMovimientoConCuenta(E, id, '555');
    expect((await mov(id)).conciliado).toBe(true);
  });

  it('con el mes cerrado: contraasiento con la fecha de anulacion; el original sigue POSTED', async () => {
    const id = await movimiento('2026-07-10', -30);
    await conciliarMovimientoConCuenta(E, id);
    await cambiarEstadoPeriodo(E, 2026, 7, 'bloqueado');
    const r = await desconciliarMovimientoConCuenta(E, id, 'u-1', { fecha: '2026-08-03' });
    expect(r.asientoRevertido).toBeNull();
    expect(r.contraasiento).not.toBeNull();
    const asientos = await prisma.journalEntry.findMany({ where: { companyId: E, id: { in: [r.contraasiento!.id] } }, include: { lineas: true } });
    expect(asientos[0].fecha.toISOString().slice(0, 10)).toBe('2026-08-03');
    expect(asientos[0].lineas.map((l) => [l.accountCode, Number(l.debe), Number(l.haber)]).sort()).toEqual([
      ['555', 0, 30],
      ['57200001', 30, 0],
    ]);
    const originales = await prisma.journalEntry.findMany({ where: { companyId: E, invoiceId: id, invoiceType: 'CONCILIACION_CUENTA' } });
    expect(originales).toHaveLength(0); // el original ya no cuenta como conciliacion viva
    // El original (POSTED, en el mes cerrado) y su contraasiento, los dos como conciliacion anulada.
    expect(await prisma.journalEntry.count({ where: { companyId: E, invoiceId: id, invoiceType: 'CONCILIACION_CUENTA_ANULADA', estado: 'POSTED' } })).toBe(2);
    expect(await mov(id)).toMatchObject({ conciliado: false, referencia: null });
  });

  it('un movimiento conciliado con una factura no se deshace por aqui', async () => {
    const id = await movimiento('2026-06-12', 100);
    await prisma.bankMovement.update({ where: { id }, data: { conciliado: true, referencia: 'factura:x' } });
    expect(await error(desconciliarMovimientoConCuenta(E, id, 'u-1'))).toMatchObject({ statusCode: 400 });
    expect((await mov(id)).conciliado).toBe(true);
  });
});
