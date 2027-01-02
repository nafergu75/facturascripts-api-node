/**
 * D37 (archivo de documentos): el rastro de anular un documento del archivo y de cambiarle el
 * estado se graba DENTRO de la transacción de la operación. Si el rastro no se puede grabar, el
 * documento se queda como estaba y el error llega al cliente; si se hace, deja exactamente una
 * fila con la acción y el detalle de siempre, y repetir el mismo estado no deja ninguna.
 *
 * Antes el rastro lo escribía el controlador después de que el servicio ya había guardado, y
 * un fallo al escribirlo se callaba: el documento quedaba anulado sin rastro.
 *
 * App REAL (token con su sesión, empresa de la ruta y authorize). Necesita MySQL. Datos inventados.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, jest } from '@jest/globals';
import { prisma } from '../config/database';
import * as auditoria from '../services/auditoria.service';
import { actualizarEstadoDocumento, eliminarDocumento } from '../services/documentoArchivo.service';
import { BD_DE_PRUEBAS, empresaDePrueba, type EmpresaDePrueba, type Respuesta } from './b9-ayuda-ventas';

const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

let e: EmpresaDePrueba;
let idUsuario = '';

/** El rastro dentro de la transacción no se puede grabar (la tabla de auditoría falla). */
function rastroCaido() {
  return jest.spyOn(auditoria, 'registrarAuditoriaEnTransaccion').mockRejectedValue(new Error('rastro caído') as never);
}
const rastro = (id: string) => prisma.auditLog.findMany({ where: { companyId: e.id, resourceId: id }, orderBy: { timestamp: 'asc' } });
const enTexto = async (id: string) => JSON.stringify(await prisma.documentoArchivo.findUnique({ where: { id } }));
const cambiarEstado = (id: string, cuerpo: object) =>
  (e.pide as unknown as (v: string, ruta: string, c: unknown) => Promise<Respuesta>)('patch', `/archivo/${id}/estado`, cuerpo);

async function documento(numero: string): Promise<string> {
  const fila = await prisma.documentoArchivo.create({
    data: {
      companyId: e.id,
      tipo: 'gasto',
      numeroFactura: numero,
      emisor: 'Proveedor de Mentira SL',
      fecha: '2026-01-15',
      mes: 1,
      trimestre: 1,
      anio: 2026,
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

describeBd('D37: el rastro del archivo de documentos va dentro de la transacción de la operación', () => {
  beforeAll(async () => {
    e = await empresaDePrueba('d37l-arc');
    idUsuario = (await prisma.membership.findFirstOrThrow({ where: { companyId: e.id }, select: { userId: true } })).userId;
  }, 120_000);

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    await e.limpiar();
  }, 120_000);

  it('anular: sin rastro no se anula; con él, se anula y deja una sola fila', async () => {
    const id = await documento('F-1');
    const antes = await enTexto(id);
    const espia = rastroCaido();
    const fallo = await e.pide('delete', `/archivo/${id}`);
    expect(espia).toHaveBeenCalledTimes(1);
    expect(fallo.status).toBeGreaterThanOrEqual(500);
    expect(await enTexto(id)).toBe(antes);
    jest.restoreAllMocks();
    expect(await rastro(id)).toHaveLength(0);

    expect((await e.pide('delete', `/archivo/${id}`)).status).toBe(200);
    expect((await prisma.documentoArchivo.findUniqueOrThrow({ where: { id } })).estado).toBe('anulado');
    const filas = await rastro(id);
    expect(filas).toHaveLength(1);
    expect(filas[0]).toMatchObject({ userId: idUsuario, action: 'ANULAR_DOCUMENTO_ARCHIVO', resourceType: 'DOCUMENTO_ARCHIVO', meta: null });
  }, 60_000);

  it.each([
    ['reemplazado', 'CAMBIAR_ESTADO_DOCUMENTO_ARCHIVO'],
    ['anulado', 'ANULAR_DOCUMENTO_ARCHIVO'],
  ])('pasar a «%s»: sin rastro no cambia; con él, deja una sola fila, y repetirlo ninguna más', async (estado, accion) => {
    const id = await documento(`F-${estado}`);
    const antes = await enTexto(id);
    const espia = rastroCaido();
    const fallo = await cambiarEstado(id, { estado, observaciones: 'Nota inventada' });
    expect(espia).toHaveBeenCalledTimes(1);
    expect(fallo.status).toBeGreaterThanOrEqual(500);
    expect(await enTexto(id)).toBe(antes);
    jest.restoreAllMocks();
    expect(await rastro(id)).toHaveLength(0);

    const r = await cambiarEstado(id, { estado, observaciones: 'Nota inventada' });
    expect(r.status).toBe(200);
    expect(r.body.data.estado).toBe(estado);
    expect((await cambiarEstado(id, { estado })).status).toBe(200);
    const filas = await rastro(id);
    expect(filas).toHaveLength(1);
    expect(filas[0]).toMatchObject({ userId: idUsuario, action: accion, resourceType: 'DOCUMENTO_ARCHIVO' });
    expect(filas[0].meta).toEqual({ antes: 'activo', despues: estado });
  }, 60_000);

  it('los usos internos, sin usuario, siguen sin dejar rastro', async () => {
    const id = await documento('F-INT');
    await actualizarEstadoDocumento(e.id, id, 'reemplazado');
    await eliminarDocumento(e.id, id);
    expect(await rastro(id)).toHaveLength(0);
  }, 60_000);
});
