/**
 * B8-ABD-06 (lo que quedo): conciliar un movimiento contra una cuenta da de alta en el plan
 * la 572 del banco si falta, y a una cuenta bancaria sin nombre de banco le ponia de nombre
 * su IBAN completo. El plan lo ve cualquiera con contabilidad:read: el nombre es
 * «Banco …1234», como en el alta de la cuenta. Con nombre de banco no cambia nada.
 * (El apunte lleva el concepto del movimiento, no el nombre de la cuenta.)
 *
 * Necesita MySQL.
 */
import { describe, it, expect, beforeAll } from '@jest/globals';
import { prisma } from '../config/database';
import { asegurarPlanContableEmpresa } from '../services/chart-of-accounts.service';
import { conciliarMovimientoConCuenta } from '../services/conciliacionConfirmar.service';

const E = `b8-abd-06-r2-${Date.now()}`;
const IBAN = 'ES7620770024003102575766';
const IBAN_CON_NOMBRE = 'ES9121000418450200051332';
let sinNombre: string;
let conNombre: string;

/** Concilia un movimiento nuevo de esa cuenta contra la 555 y devuelve como se llama su 572 en el plan y lo que dicen los apuntes. */
async function nombresTrasConciliar(cuentaBancariaId: string, subcuenta: string) {
  const mov = await prisma.bankMovement.create({ data: { companyId: E, cuentaBancariaId, fecha: '2026-05-04', importe: -90, concepto: 'Comisión', origen: 'csv' } });
  expect(await prisma.chartOfAccounts.count({ where: { companyId: E, codigo: subcuenta } })).toBe(0);
  await conciliarMovimientoConCuenta(E, mov.id);
  const enPlan = await prisma.chartOfAccounts.findFirstOrThrow({ where: { companyId: E, codigo: subcuenta } });
  const lineas = await prisma.journalEntryLine.findMany({ where: { companyId: E, entry: { invoiceId: mov.id } } });
  expect(lineas).toHaveLength(2);
  return { plan: enPlan.nombre, apuntes: lineas.map((l) => `${l.accountCode} ${l.accountName}`).sort() };
}

beforeAll(async () => {
  await prisma.company.create({ data: { id: E, name: 'ABD 06 R2 SL', fsBaseUrl: 'http://localhost', fsApiKeyEnc: 'k' } });
  await asegurarPlanContableEmpresa(E);
  // Las dos con su 572 fuera del plan: se da de alta al conciliar.
  sinNombre = (await prisma.bankAccount.create({ data: { companyId: E, iban: IBAN, bancoNombre: null, subcuentaCodigo: '57200008' } })).id;
  conNombre = (await prisma.bankAccount.create({ data: { companyId: E, iban: IBAN_CON_NOMBRE, bancoNombre: 'Banco Test', subcuentaCodigo: '57200009' } })).id;
}, 60_000);

describe('B8-ABD-06-R2: conciliar contra una cuenta no pone el IBAN completo como nombre de la 572', () => {
  it('cuenta sin nombre de banco: la 572 se llama «Banco …5766» en el plan, y el IBAN no sale tampoco en los apuntes', async () => {
    const n = await nombresTrasConciliar(sinNombre, '57200008');
    expect(n.plan).toBe('Banco …5766');
    expect(n.apuntes).toEqual(['555 Conciliacion Comisión', '57200008 Conciliacion Comisión']);
    expect(JSON.stringify(n)).not.toContain(IBAN);
  });

  it('con nombre de banco, el de siempre', async () => {
    const n = await nombresTrasConciliar(conNombre, '57200009');
    expect(n.plan).toBe('Banco Test');
  });
});
