/**
 * B9-5-15 (subcuenta): crear y cambiar una subcuenta dejaban fila en AuditLog, pero
 * desactivarla (DELETE /plan-contable/subcuentas/:id) no. Tiene que quedar quién y cuál.
 * App REAL (token con su sesión, empresa de la ruta y authorize). Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { prisma } from '../config/database';
import { BD_DE_PRUEBAS, empresaDePrueba, type EmpresaDePrueba } from './b9-ayuda-ventas';

const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

let e: EmpresaDePrueba;
let idUsuario = '';

const filas = () => prisma.auditLog.findMany({ where: { companyId: e.id, action: 'DESACTIVAR_SUBCUENTA' } });

describeBd('B9-5-15: desactivar una subcuenta deja rastro en la auditoría', () => {
  beforeAll(async () => {
    e = await empresaDePrueba('b9-5-15-sub', { planContable: true });
    idUsuario = (await prisma.membership.findFirstOrThrow({ where: { companyId: e.id }, select: { userId: true } })).userId;
  }, 120_000);

  afterAll(async () => {
    await e.limpiar();
  }, 120_000);

  it('la subcuenta desactivada queda en AuditLog con empresa, usuario y subcuenta', async () => {
    const alta = await e.pide('post', '/plan-contable/subcuentas/gasto-rapido', { cuentaBaseCodigo: '629', nombre: 'Gasto inventado de prueba' });
    expect(alta.status).toBe(201);
    const id = String(alta.body.data.id);

    const r = await e.pide('delete', `/plan-contable/subcuentas/${id}`);
    expect(r.status).toBe(200);

    const rastro = await filas();
    expect(rastro).toHaveLength(1);
    expect(rastro[0]).toMatchObject({ companyId: e.id, userId: idUsuario, resourceType: 'SUBCUENTA', resourceId: id });
  }, 60_000);

  it('desactivar una subcuenta que no existe (404) no deja fila', async () => {
    const antes = (await filas()).length;
    expect((await e.pide('delete', '/plan-contable/subcuentas/no-existe')).status).toBe(404);
    expect((await filas()).length).toBe(antes);
  }, 60_000);
});
