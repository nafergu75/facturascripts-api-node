/**
 * B9-5-05: dar de alta una cuenta bancaria de la empresa, o reactivar un IBAN que estaba
 * de baja, no dejaba rastro en AuditLog (solo el cambio de subcuenta lo dejaba). Por las
 * dos rutas HTTP que llegan ahí (la de tesorería y la de bancos) tiene que quedar quién,
 * en qué empresa, qué cuenta, su subcuenta y el IBAN TAPADO (nunca entero).
 * App REAL (token con su sesión, empresa de la ruta y authorize). Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { prisma } from '../config/database';
import { BD_DE_PRUEBAS, empresaDePrueba, type EmpresaDePrueba } from './b9-ayuda-ventas';

const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

// IBAN de ejemplo de los manuales (no son cuentas de nadie).
const IBAN_A = 'ES9121000418450200051332';
const IBAN_B = 'ES7921000813610123456789';

let e: EmpresaDePrueba;
let idUsuario = '';

const rastro = (id: string) => prisma.auditLog.findMany({ where: { companyId: e.id, resourceType: 'BankAccount', resourceId: id }, orderBy: { timestamp: 'asc' } });

describeBd('B9-5-05: el alta y la reactivación de una cuenta bancaria dejan rastro en la auditoría', () => {
  beforeAll(async () => {
    e = await empresaDePrueba('b9-5-05', { planContable: true });
    idUsuario = (await prisma.membership.findFirstOrThrow({ where: { companyId: e.id }, select: { userId: true } })).userId;
  }, 120_000);

  afterAll(async () => {
    await e.limpiar();
  }, 120_000);

  it.each([
    ['la ruta de tesorería (…/treasury/bank-accounts)', '/treasury/bank-accounts', IBAN_A, '1332'],
    ['la ruta de bancos (…/bancos/cuentas)', '/bancos/cuentas', IBAN_B, '6789'],
  ])('por %s: el alta queda con el IBAN tapado, y la reactivación también', async (_nombre, ruta, iban, ultimas) => {
    const alta = await e.pide('post', ruta, { iban, bancoNombre: 'Banco Inventado' });
    expect(alta.status).toBe(201);
    const id = String(alta.body.data.id);
    const subcuenta = String(alta.body.data.subcuentaCodigo);

    let filas = await rastro(id);
    expect(filas).toHaveLength(1);
    expect(filas[0]).toMatchObject({ companyId: e.id, userId: idUsuario, action: 'CUENTA_BANCARIA_ALTA' });
    expect(filas[0].meta).toMatchObject({ iban: `ES** **** **** ${ultimas}`, subcuentaCodigo: subcuenta, bancoNombre: 'Banco Inventado' });
    // El IBAN entero no se guarda en la auditoría.
    expect(JSON.stringify(filas[0].meta)).not.toContain(iban);

    // La cuenta se da de baja y el mismo IBAN se vuelve a dar de alta: se reactiva.
    await prisma.bankAccount.update({ where: { id }, data: { activa: false } });
    const otraVez = await e.pide('post', ruta, { iban, bancoNombre: 'Banco Inventado' });
    expect(otraVez.status).toBe(201);
    expect(otraVez.body.data).toMatchObject({ id, reactivada: true });

    filas = await rastro(id);
    expect(filas).toHaveLength(2);
    expect(filas[1]).toMatchObject({ companyId: e.id, userId: idUsuario, action: 'CUENTA_BANCARIA_REACTIVADA' });
    expect(filas[1].meta).toMatchObject({ iban: `ES** **** **** ${ultimas}`, subcuentaCodigo: subcuenta });
    expect(JSON.stringify(filas[1].meta)).not.toContain(iban);

    // Un alta que no se hace (IBAN repetido, 400) no añade fila.
    expect((await e.pide('post', ruta, { iban })).status).toBe(400);
    expect(await rastro(id)).toHaveLength(2);
  }, 60_000);
});
