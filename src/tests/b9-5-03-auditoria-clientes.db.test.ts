/**
 * B9-5-03: dar de alta, cambiar (NIF, nombre fiscal, país) o borrar un cliente no dejaba
 * ningún rastro: ni AuditLog ni tabla de historial. Tiene que quedar quién lo hizo, en qué
 * empresa, sobre qué cliente y lo esencial (en el cambio, el antes y el después).
 * App REAL (token con su sesión, empresa de la ruta y authorize). Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { prisma } from '../config/database';
import { BD_DE_PRUEBAS, empresaDePrueba, type EmpresaDePrueba } from './b9-ayuda-ventas';

const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

let e: EmpresaDePrueba;
let idUsuario = '';

const rastro = (id: string, action: string) => prisma.auditLog.findMany({ where: { companyId: e.id, resourceType: 'CLIENTE', resourceId: id, action } });

describeBd('B9-5-03: alta, cambio y borrado de un cliente dejan rastro en la auditoría', () => {
  beforeAll(async () => {
    e = await empresaDePrueba('b9-5-03');
    idUsuario = (await prisma.membership.findFirstOrThrow({ where: { companyId: e.id }, select: { userId: true } })).userId;
  }, 120_000);

  afterAll(async () => {
    await e.limpiar();
  }, 120_000);

  it('el alta, el cambio y el borrado quedan en AuditLog con empresa, usuario, cliente y lo esencial', async () => {
    const alta = await e.pide('post', '/clientes', { nombreFiscal: 'Talleres Imaginarios SL', nifCif: 'B30000004' });
    expect(alta.status).toBe(201);
    const id = String(alta.body.data.id);

    const filasAlta = await rastro(id, 'CREAR_CLIENTE');
    expect(filasAlta).toHaveLength(1);
    expect(filasAlta[0]).toMatchObject({ companyId: e.id, userId: idUsuario });
    expect(filasAlta[0].meta).toMatchObject({ nifCif: 'B30000004', nombreFiscal: 'Talleres Imaginarios SL', pais: 'ES' });

    const cambio = await e.pide('put', `/clientes/${id}`, { nombreFiscal: 'Otro Nombre Inventado SL', nifCif: 'B40000002' });
    expect(cambio.status).toBe(200);
    const filasCambio = await rastro(id, 'EDITAR_CLIENTE');
    expect(filasCambio).toHaveLength(1);
    expect(filasCambio[0]).toMatchObject({ companyId: e.id, userId: idUsuario });
    expect(filasCambio[0].meta).toEqual({
      cambios: {
        nifCif: { antes: 'B30000004', despues: 'B40000002' },
        nombreFiscal: { antes: 'Talleres Imaginarios SL', despues: 'Otro Nombre Inventado SL' },
      },
    });

    const borrado = await e.pide('delete', `/clientes/${id}`);
    expect(borrado.status).toBe(200);
    const filasBorrado = await rastro(id, 'BORRAR_CLIENTE');
    expect(filasBorrado).toHaveLength(1);
    expect(filasBorrado[0]).toMatchObject({ companyId: e.id, userId: idUsuario });
    expect(filasBorrado[0].meta).toMatchObject({ nifCif: 'B40000002', nombreFiscal: 'Otro Nombre Inventado SL' });
  }, 60_000);

  it('lo que no se hace no deja fila: un alta repetida (409) y un borrado de un cliente que no existe (404)', async () => {
    const antes = await prisma.auditLog.count({ where: { companyId: e.id, resourceType: 'CLIENTE' } });
    expect((await e.pide('post', '/clientes', { nombreFiscal: 'Cliente de Mentira SL', nifCif: 'B20000006' })).status).toBe(409);
    expect((await e.pide('delete', '/clientes/no-existe')).status).toBe(404);
    expect((await e.pide('put', '/clientes/no-existe', { nombreFiscal: 'Nadie SL' })).status).toBe(404);
    expect(await prisma.auditLog.count({ where: { companyId: e.id, resourceType: 'CLIENTE' } })).toBe(antes);
  }, 60_000);
});
