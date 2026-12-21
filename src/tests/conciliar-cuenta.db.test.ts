/**
 * Conciliar un movimiento del banco contra una cuenta (CAL-01):
 *  - todo en una transaccion: primero se reclama el movimiento (conciliado
 *    false -> true) y despues se crea el asiento; dos llamadas a la vez dan un
 *    solo asiento, y si falla el asiento el movimiento sigue pendiente.
 *
 * Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterEach, jest } from '@jest/globals';
import { prisma } from '../config/database';
import { asegurarPlanContableEmpresa } from '../services/chart-of-accounts.service';
import * as asientosService from '../services/asientos.service';
import { conciliarMovimientoConCuenta } from '../services/conciliacionConfirmar.service';
import type { HttpError } from '../utils/http-errors';

const E = `conciliar-cuenta-${Date.now()}`;
let bancoId: string;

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
