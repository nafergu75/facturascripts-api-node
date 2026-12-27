/**
 * B9-5-13: registrarAuditoria guardaba meta = meta ?? after ?? before: cuando recibía el
 * «antes» y el «después» tiraba el «antes» (cambiar la longitud de las subcuentas dejaba solo
 * la nueva). Y la versión en transacción ignoraba los dos. Con los dos presentes tiene que
 * quedar { antes, despues }; con uno solo, la forma de siempre.
 * App REAL para el camino de la longitud de subcuentas. Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { prisma } from '../config/database';
import { registrarAuditoria, registrarAuditoriaEnTransaccion } from '../services/auditoria.service';
import { BD_DE_PRUEBAS, empresaDePrueba, type EmpresaDePrueba } from './b9-ayuda-ventas';

const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

let e: EmpresaDePrueba;
let idUsuario = '';

const meta = async (action: string) => (await prisma.auditLog.findFirstOrThrow({ where: { companyId: e.id, action } })).meta;

describeBd('B9-5-13: la auditoría guarda el antes y el después cuando recibe los dos', () => {
  beforeAll(async () => {
    e = await empresaDePrueba('b9-5-13', { planContable: true });
    idUsuario = (await prisma.membership.findFirstOrThrow({ where: { companyId: e.id }, select: { userId: true } })).userId;
  }, 120_000);

  afterAll(async () => {
    await e.limpiar();
  }, 120_000);

  it('cambiar la longitud de las subcuentas deja la longitud anterior y la nueva', async () => {
    const antes = (await e.pide('get', '/reglas-contables/longitud-subcuentas')).body.data.longitud as number;
    const nueva = antes === 10 ? 9 : 10;
    const r = await e.pide('put', '/reglas-contables/longitud-subcuentas', { longitud: nueva });
    expect(r.status).toBe(200);
    expect(await meta('UPDATE_LONGITUD_SUBCUENTAS')).toEqual({ antes: { longitud: antes }, despues: { longitud: nueva } });
  }, 60_000);

  it('con uno solo (o con meta) la forma del meta no cambia', async () => {
    const base = { userId: idUsuario, companyId: e.id, resourceType: 'PRUEBA' };
    await registrarAuditoria({ ...base, action: 'B9513_SOLO_DESPUES', after: { a: 1 } });
    await registrarAuditoria({ ...base, action: 'B9513_SOLO_ANTES', before: { a: 0 } });
    await registrarAuditoria({ ...base, action: 'B9513_META', meta: { m: 1 }, before: { a: 0 }, after: { a: 1 } });
    expect(await meta('B9513_SOLO_DESPUES')).toEqual({ a: 1 });
    expect(await meta('B9513_SOLO_ANTES')).toEqual({ a: 0 });
    expect(await meta('B9513_META')).toEqual({ m: 1 });
  }, 60_000);

  it('dentro de una transacción también quedan el antes y el después', async () => {
    const base = { userId: idUsuario, companyId: e.id, resourceType: 'PRUEBA' };
    await prisma.$transaction(async (tx) => {
      await registrarAuditoriaEnTransaccion(tx, { ...base, action: 'B9513_TX_DOS', before: { a: 0 }, after: { a: 1 } });
      await registrarAuditoriaEnTransaccion(tx, { ...base, action: 'B9513_TX_DESPUES', after: { a: 1 } });
      await registrarAuditoriaEnTransaccion(tx, { ...base, action: 'B9513_TX_META', meta: { m: 1 } });
    });
    expect(await meta('B9513_TX_DOS')).toEqual({ antes: { a: 0 }, despues: { a: 1 } });
    expect(await meta('B9513_TX_DESPUES')).toEqual({ a: 1 });
    expect(await meta('B9513_TX_META')).toEqual({ m: 1 });
  }, 60_000);
});
