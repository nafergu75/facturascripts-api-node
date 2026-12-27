/**
 * B9-5-15 (archivo): anular un documento del archivo (DELETE /archivo/:id) o cambiarle el
 * estado (PATCH /archivo/:id/estado) no dejaba fila en AuditLog. Tiene que quedar quién,
 * qué documento y, en el cambio, el estado nuevo.
 * App REAL (token con su sesión, empresa de la ruta y authorize). Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { prisma } from '../config/database';
import { BD_DE_PRUEBAS, empresaDePrueba, type EmpresaDePrueba } from './b9-ayuda-ventas';

const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

let e: EmpresaDePrueba;
let idUsuario = '';

const rastro = (id: string, action: string) => prisma.auditLog.findMany({ where: { companyId: e.id, resourceType: 'DOCUMENTO_ARCHIVO', resourceId: id, action } });

async function documento(numero: string): Promise<string> {
  const anio = new Date().getFullYear();
  const fila = await prisma.documentoArchivo.create({
    data: {
      companyId: e.id,
      tipo: 'gasto',
      numeroFactura: numero,
      emisor: 'Proveedor de Mentira SL',
      fecha: `${anio}-01-15`,
      mes: 1,
      trimestre: 1,
      anio,
      archivoNombre: `${numero}.pdf`,
      archivoTipo: 'application/pdf',
      archivoTamanio: 100,
      archivoPath: `archivo/${e.id}/${numero}.pdf`,
      archivoHash: `hash-${e.id}-${numero}`,
    },
    select: { id: true },
  });
  return fila.id;
}

describeBd('B9-5-15: anular un documento del archivo o cambiar su estado deja rastro', () => {
  beforeAll(async () => {
    e = await empresaDePrueba('b9-5-15-arch');
    idUsuario = (await prisma.membership.findFirstOrThrow({ where: { companyId: e.id }, select: { userId: true } })).userId;
  }, 120_000);

  afterAll(async () => {
    await e.limpiar();
  }, 120_000);

  it('anular un documento queda en AuditLog con empresa, usuario y documento', async () => {
    const id = await documento('F-INV-1');
    const r = await e.pide('delete', `/archivo/${id}`);
    expect(r.status).toBe(200);
    expect((await prisma.documentoArchivo.findUniqueOrThrow({ where: { id } })).estado).toBe('anulado');

    const filas = await rastro(id, 'ANULAR_DOCUMENTO_ARCHIVO');
    expect(filas).toHaveLength(1);
    expect(filas[0]).toMatchObject({ companyId: e.id, userId: idUsuario });
  }, 60_000);

  it('cambiar el estado queda con el estado nuevo', async () => {
    const id = await documento('F-INV-2');
    const r = await (e.pide as unknown as (v: string, ruta: string, c: unknown) => ReturnType<EmpresaDePrueba['pide']>)('patch', `/archivo/${id}/estado`, { estado: 'reemplazado' });
    expect(r.status).toBe(200);

    const filas = await rastro(id, 'CAMBIAR_ESTADO_DOCUMENTO_ARCHIVO');
    expect(filas).toHaveLength(1);
    expect(filas[0]).toMatchObject({ companyId: e.id, userId: idUsuario });
    expect(filas[0].meta).toEqual({ antes: 'activo', despues: 'reemplazado' });

    // B9-5-15-R1: repetir el mismo estado no deja otra fila, y anular por PATCH queda como anulación.
    const patch = e.pide as unknown as (v: string, ruta: string, c: unknown) => ReturnType<EmpresaDePrueba['pide']>;
    expect((await patch('patch', `/archivo/${id}/estado`, { estado: 'reemplazado' })).status).toBe(200);
    expect(await rastro(id, 'CAMBIAR_ESTADO_DOCUMENTO_ARCHIVO')).toHaveLength(1);
    expect((await patch('patch', `/archivo/${id}/estado`, { estado: 'anulado' })).status).toBe(200);
    const anulaciones = await rastro(id, 'ANULAR_DOCUMENTO_ARCHIVO');
    expect(anulaciones).toHaveLength(1);
    expect(anulaciones[0].meta).toEqual({ antes: 'reemplazado', despues: 'anulado' });
    expect(await rastro(id, 'CAMBIAR_ESTADO_DOCUMENTO_ARCHIVO')).toHaveLength(1);
  }, 60_000);

  it('lo que no se hace no deja fila: un documento que no existe y un estado que no vale', async () => {
    const id = await documento('F-INV-3');
    const antes = await prisma.auditLog.count({ where: { companyId: e.id, resourceType: 'DOCUMENTO_ARCHIVO' } });
    expect((await e.pide('delete', '/archivo/no-existe')).status).toBeGreaterThanOrEqual(400);
    const patch = e.pide as unknown as (v: string, ruta: string, c: unknown) => ReturnType<EmpresaDePrueba['pide']>;
    expect((await patch('patch', `/archivo/${id}/estado`, { estado: 'inventado' })).status).toBe(400);
    expect(await prisma.auditLog.count({ where: { companyId: e.id, resourceType: 'DOCUMENTO_ARCHIVO' } })).toBe(antes);
  }, 60_000);
});
