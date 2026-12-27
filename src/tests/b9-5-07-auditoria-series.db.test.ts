/**
 * B9-5-07: crear una serie de facturación, o cambiar su número inicial, su estado o la
 * serie por defecto, no dejaba rastro en AuditLog. Tiene que quedar quién, en qué empresa,
 * qué serie y lo esencial (en el cambio, el antes y el después).
 * App REAL (token con su sesión, empresa de la ruta y authorize). Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { prisma } from '../config/database';
import { BD_DE_PRUEBAS, empresaDePrueba, type EmpresaDePrueba } from './b9-ayuda-ventas';

const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

let e: EmpresaDePrueba;
let idUsuario = '';

const rastro = (id: string, action: string) =>
  prisma.auditLog.findMany({ where: { companyId: e.id, resourceType: 'SERIE', resourceId: id, action }, orderBy: { timestamp: 'asc' } });

describeBd('B9-5-07: crear o cambiar una serie de facturación deja rastro en la auditoría', () => {
  beforeAll(async () => {
    e = await empresaDePrueba('b9-5-07');
    idUsuario = (await prisma.membership.findFirstOrThrow({ where: { companyId: e.id }, select: { userId: true } })).userId;
  }, 120_000);

  afterAll(async () => {
    await e.limpiar();
  }, 120_000);

  it('crear una serie queda en AuditLog con empresa, usuario, serie, tipo y número inicial', async () => {
    const r = await e.pide('post', '/series', { codigo: 'Z', tipoDocumento: 'FACTURA', numeroInicial: 500, porDefecto: true });
    expect(r.status).toBe(201);
    const id = String(r.body.data.id);

    const filas = await rastro(id, 'CREAR_SERIE');
    expect(filas).toHaveLength(1);
    expect(filas[0]).toMatchObject({ companyId: e.id, userId: idUsuario });
    expect(filas[0].meta).toMatchObject({ codigo: 'Z', tipoDocumento: 'FACTURA', numeroInicial: 500, porDefecto: true, activa: true });
  }, 60_000);

  it('cambiar el número inicial, el estado o la serie por defecto queda con el antes y el después', async () => {
    const r = await e.pide('post', '/series', { codigo: 'Y', tipoDocumento: 'FACTURA', numeroInicial: 10 });
    expect(r.status).toBe(201);
    const id = String(r.body.data.id);

    expect((await e.pide('put', `/series/${id}`, { numeroInicial: 700 })).status).toBe(200);
    expect((await e.pide('put', `/series/${id}`, { activa: false })).status).toBe(200);
    expect((await e.pide('put', `/series/${id}`, { activa: true, porDefecto: true })).status).toBe(200);

    const filas = await rastro(id, 'EDITAR_SERIE');
    expect(filas).toHaveLength(3);
    for (const f of filas) expect(f).toMatchObject({ companyId: e.id, userId: idUsuario });
    expect(filas[0].meta).toEqual({ codigo: 'Y', tipoDocumento: 'FACTURA', cambios: { numeroSiguiente: { antes: 10, despues: 700 } } });
    expect(filas[1].meta).toEqual({ codigo: 'Y', tipoDocumento: 'FACTURA', cambios: { activa: { antes: true, despues: false } } });
    expect(filas[2].meta).toEqual({
      codigo: 'Y',
      tipoDocumento: 'FACTURA',
      cambios: { activa: { antes: false, despues: true }, porDefecto: { antes: false, despues: true } },
    });
  }, 60_000);

  it('lo que no se hace no deja fila: un cambio rechazado (400), una serie que no existe y un código repetido', async () => {
    const antes = await prisma.auditLog.count({ where: { companyId: e.id, resourceType: 'SERIE' } });
    const una = await prisma.invoiceSeries.findFirstOrThrow({ where: { companyId: e.id }, select: { id: true, codigo: true, tipoDocumento: true } });
    expect((await e.pide('put', `/series/${una.id}`, { activa: 'quizá' })).status).toBe(400);
    expect((await e.pide('put', '/series/no-existe', { activa: false })).status).toBeGreaterThanOrEqual(400);
    expect((await e.pide('post', '/series', { codigo: una.codigo, tipoDocumento: una.tipoDocumento })).status).toBeGreaterThanOrEqual(400);
    expect(await prisma.auditLog.count({ where: { companyId: e.id, resourceType: 'SERIE' } })).toBe(antes);
  }, 60_000);
});
