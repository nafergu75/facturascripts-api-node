/**
 * D37 (cuentas bancarias): el rastro del alta, de la reactivación y del cambio de subcuenta
 * de una cuenta bancaria se graba DENTRO de la transacción de la operación. Si el rastro no
 * se puede grabar, la cuenta no queda dada de alta, reactivada ni cambiada; si se hace, deja
 * exactamente una fila con la acción y el detalle de siempre (el IBAN, tapado).
 *
 * Antes el alta la apuntaba el controlador después de que el servicio ya había confirmado, y
 * el cambio de subcuenta se apuntaba después de su transacción: un fallo al escribir el rastro
 * se callaba y la operación quedaba hecha sin rastro.
 *
 * App REAL (token con su sesión, empresa de la ruta y authorize). Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, jest } from '@jest/globals';
import { prisma } from '../config/database';
import * as auditoria from '../services/auditoria.service';
import { BD_DE_PRUEBAS, empresaDePrueba, type EmpresaDePrueba } from './b9-ayuda-ventas';

const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

// IBAN de ejemplo de los manuales (no son cuentas de nadie).
const IBAN_A = 'ES9121000418450200051332';
const IBAN_B = 'ES7921000813610123456789';

let e: EmpresaDePrueba;
let idUsuario = '';

/** El rastro dentro de la transacción no se puede grabar (la tabla de auditoría falla). */
function rastroCaido() {
  return jest.spyOn(auditoria, 'registrarAuditoriaEnTransaccion').mockRejectedValue(new Error('rastro caído') as never);
}
const rastro = (accion: string) => prisma.auditLog.findMany({ where: { companyId: e.id, action: accion }, orderBy: { timestamp: 'asc' } });
const cuentas = () => prisma.bankAccount.count({ where: { companyId: e.id } });
const subcuentas572 = () => prisma.chartOfAccounts.count({ where: { companyId: e.id, codigo: { startsWith: '572' } } });

describeBd('D37: el rastro de las cuentas bancarias va dentro de la transacción de la operación', () => {
  beforeAll(async () => {
    e = await empresaDePrueba('d37-cb', { planContable: true });
    idUsuario = (await prisma.membership.findFirstOrThrow({ where: { companyId: e.id }, select: { userId: true } })).userId;
  }, 120_000);

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    await e.limpiar();
  }, 120_000);

  it.each([
    ['la ruta de tesorería', '/treasury/bank-accounts', IBAN_A],
    ['la ruta de bancos', '/bancos/cuentas', IBAN_B],
  ])('por %s: si el rastro no se puede grabar, la cuenta no se da de alta', async (_nombre, ruta, iban) => {
    const [antes, plan] = [await cuentas(), await subcuentas572()];
    const espia = rastroCaido();
    const r = await e.pide('post', ruta, { iban, bancoNombre: 'Banco Inventado' });
    expect(espia).toHaveBeenCalled();
    expect(r.status).toBeGreaterThanOrEqual(500);
    expect(await cuentas()).toBe(antes);
    // Tampoco queda la subcuenta 572 que el alta habría añadido al plan.
    expect(await subcuentas572()).toBe(plan);
    expect(await rastro('CUENTA_BANCARIA_ALTA')).toHaveLength(0);
  }, 60_000);

  let id = '';
  let subcuenta = '';

  it('con el rastro en pie el alta deja una sola fila, con el IBAN tapado', async () => {
    const r = await e.pide('post', '/treasury/bank-accounts', { iban: IBAN_A, bancoNombre: 'Banco Inventado' });
    expect(r.status).toBe(201);
    id = String(r.body.data.id);
    subcuenta = String(r.body.data.subcuentaCodigo);
    const filas = await rastro('CUENTA_BANCARIA_ALTA');
    expect(filas).toHaveLength(1);
    expect(filas[0]).toMatchObject({ userId: idUsuario, resourceType: 'BankAccount', resourceId: id });
    expect(filas[0].meta).toEqual({ iban: 'ES** **** **** 1332', subcuentaCodigo: subcuenta, bancoNombre: 'Banco Inventado' });
    expect(JSON.stringify(filas[0].meta)).not.toContain(IBAN_A);
  }, 60_000);

  it('si el rastro no se puede grabar, una cuenta de baja no se reactiva', async () => {
    await prisma.bankAccount.update({ where: { id }, data: { activa: false } });
    const espia = rastroCaido();
    const r = await e.pide('post', '/treasury/bank-accounts', { iban: IBAN_A });
    expect(espia).toHaveBeenCalled();
    expect(r.status).toBeGreaterThanOrEqual(500);
    expect((await prisma.bankAccount.findUniqueOrThrow({ where: { id } })).activa).toBe(false);
    expect(await rastro('CUENTA_BANCARIA_REACTIVADA')).toHaveLength(0);
  }, 60_000);

  it('con el rastro en pie la reactivación deja una sola fila', async () => {
    const r = await e.pide('post', '/bancos/cuentas', { iban: IBAN_A });
    expect(r.status).toBe(201);
    expect(r.body.data).toMatchObject({ id, reactivada: true });
    const filas = await rastro('CUENTA_BANCARIA_REACTIVADA');
    expect(filas).toHaveLength(1);
    expect(filas[0]).toMatchObject({ userId: idUsuario, resourceType: 'BankAccount', resourceId: id });
    expect(filas[0].meta).toEqual({ iban: 'ES** **** **** 1332', subcuentaCodigo: subcuenta, bancoNombre: 'Banco Inventado' });
    expect(await rastro('CUENTA_BANCARIA_ALTA')).toHaveLength(1);
  }, 60_000);

  const otra572 = () => `${subcuenta.slice(0, -1)}${subcuenta.endsWith('9') ? '8' : '9'}`;

  it('si el rastro no se puede grabar, la subcuenta de la cuenta no cambia', async () => {
    const plan = await subcuentas572();
    const espia = rastroCaido();
    const r = await e.pide('put', `/treasury/bank-accounts/${id}/subcuenta`, { subcuentaCodigo: otra572() });
    expect(espia).toHaveBeenCalled();
    expect(r.status).toBeGreaterThanOrEqual(500);
    expect((await prisma.bankAccount.findUniqueOrThrow({ where: { id } })).subcuentaCodigo).toBe(subcuenta);
    expect(await subcuentas572()).toBe(plan);
    expect(await rastro('CUENTA_BANCARIA_SUBCUENTA')).toHaveLength(0);
  }, 60_000);

  it('con el rastro en pie el cambio de subcuenta deja una sola fila, con el antes y el después', async () => {
    const nueva = otra572();
    const r = await e.pide('put', `/treasury/bank-accounts/${id}/subcuenta`, { subcuentaCodigo: nueva });
    expect(r.status).toBe(200);
    expect(r.body.data.subcuentaCodigo).toBe(nueva);
    const filas = await rastro('CUENTA_BANCARIA_SUBCUENTA');
    expect(filas).toHaveLength(1);
    expect(filas[0]).toMatchObject({ userId: idUsuario, resourceType: 'BankAccount', resourceId: id });
    expect(filas[0].meta).toEqual({ antes: subcuenta, despues: nueva });
  }, 60_000);
});
