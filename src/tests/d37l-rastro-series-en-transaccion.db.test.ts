/**
 * D37 (series de facturación): el rastro de crear y de cambiar una serie se graba DENTRO de la
 * transacción de la operación. Si el rastro no se puede grabar, la serie no se crea ni cambia (y
 * la predeterminada sigue siendo la de antes) y el error llega al cliente; si se hace, deja
 * exactamente una fila con la acción y el detalle de siempre.
 *
 * Antes el rastro lo escribía el controlador después de que el servicio ya había guardado, y
 * un fallo al escribirlo se callaba: el cambio quedaba hecho sin rastro.
 *
 * App REAL (token con su sesión, empresa de la ruta y authorize). Necesita MySQL. Datos inventados.
 * Los casos van en orden: cada uno parte de lo que dejó el anterior.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, jest } from '@jest/globals';
import { prisma } from '../config/database';
import * as auditoria from '../services/auditoria.service';
import { actualizarSerie, crearSerie } from '../services/series.service';
import { BD_DE_PRUEBAS, empresaDePrueba, type EmpresaDePrueba } from './b9-ayuda-ventas';

const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

let e: EmpresaDePrueba;
let idUsuario = '';
let id = '';

/** El rastro dentro de la transacción no se puede grabar (la tabla de auditoría falla). */
function rastroCaido() {
  return jest.spyOn(auditoria, 'registrarAuditoriaEnTransaccion').mockRejectedValue(new Error('rastro caído') as never);
}
const rastro = (accion: string) => prisma.auditLog.findMany({ where: { companyId: e.id, action: accion }, orderBy: { timestamp: 'asc' } });
/** Todas las series tal cual están en la base (en texto, para compararlas enteras). */
const series = async () => JSON.stringify(await prisma.invoiceSeries.findMany({ where: { companyId: e.id }, orderBy: { codigo: 'asc' } }));
const predeterminadas = async () =>
  (await prisma.invoiceSeries.findMany({ where: { companyId: e.id, tipoDocumento: 'FACTURA', porDefecto: true }, select: { codigo: true } })).map((s) => s.codigo);

describeBd('D37: el rastro de las series va dentro de la transacción de la operación', () => {
  beforeAll(async () => {
    e = await empresaDePrueba('d37l-ser');
    idUsuario = (await prisma.membership.findFirstOrThrow({ where: { companyId: e.id }, select: { userId: true } })).userId;
  }, 120_000);

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    await e.limpiar();
  }, 120_000);

  it('si el rastro no se puede grabar, la serie no se crea y la predeterminada sigue siendo la de antes', async () => {
    const antes = await series();
    const espia = rastroCaido();
    const r = await e.pide('post', '/series', { codigo: 'Z', tipoDocumento: 'FACTURA', porDefecto: true });
    expect(espia).toHaveBeenCalledTimes(1);
    expect(r.status).toBeGreaterThanOrEqual(500);
    expect(await series()).toBe(antes);
    expect(await rastro('CREAR_SERIE')).toHaveLength(0);
  }, 60_000);

  it('con el rastro en pie la serie se crea, pasa a ser la predeterminada y deja una sola fila', async () => {
    const r = await e.pide('post', '/series', { codigo: 'Z', tipoDocumento: 'FACTURA', numeroInicial: 500, porDefecto: true });
    expect(r.status).toBe(201);
    id = String(r.body.data.id);
    expect(await predeterminadas()).toEqual(['Z']);
    const filas = await rastro('CREAR_SERIE');
    expect(filas).toHaveLength(1);
    expect(filas[0]).toMatchObject({ userId: idUsuario, resourceType: 'SERIE', resourceId: id });
    expect(filas[0].meta).toEqual({ codigo: 'Z', tipoDocumento: 'FACTURA', numeroInicial: 500, activa: true, porDefecto: true, plantilla: null });
  }, 60_000);

  it('dos altas a la vez del mismo código: una entra y la otra es el 409 de siempre, con una sola fila', async () => {
    const dos = await Promise.all([1, 2].map(() => e.pide('post', '/series', { codigo: 'Y', tipoDocumento: 'FACTURA' })));
    expect(dos.map((x) => x.status).sort()).toEqual([201, 409]);
    expect(await rastro('CREAR_SERIE')).toHaveLength(2);
  }, 60_000);

  it('varias altas predeterminadas a la vez entran todas (ninguna cae por un interbloqueo)', async () => {
    const codigos = ['V1', 'V2', 'V3', 'V4'];
    const r = await Promise.all(codigos.map((codigo) => e.pide('post', '/series', { codigo, tipoDocumento: 'FACTURA', porDefecto: true })));
    expect(r.map((x) => x.status)).toEqual([201, 201, 201, 201]);
    expect(await rastro('CREAR_SERIE')).toHaveLength(6);
    // Como estaba: la Z, la única predeterminada.
    expect((await e.pide('put', `/series/${id}`, { porDefecto: true })).status).toBe(200);
    expect(await predeterminadas()).toEqual(['Z']);
    await prisma.auditLog.deleteMany({ where: { companyId: e.id, action: 'EDITAR_SERIE' } });
  }, 60_000);

  it('si el rastro no se puede grabar, la serie no cambia', async () => {
    const antes = await series();
    const espia = rastroCaido();
    const r = await e.pide('put', `/series/${id}`, { numeroInicial: 700, descripcion: 'Serie inventada' });
    expect(espia).toHaveBeenCalledTimes(1);
    expect(r.status).toBeGreaterThanOrEqual(500);
    expect(await series()).toBe(antes);
    expect(await rastro('EDITAR_SERIE')).toHaveLength(0);
  }, 60_000);

  it('con el rastro en pie el cambio deja una sola fila, con el antes y el después', async () => {
    const r = await e.pide('put', `/series/${id}`, { numeroInicial: 700, descripcion: 'Serie inventada' });
    expect(r.status).toBe(200);
    const filas = await rastro('EDITAR_SERIE');
    expect(filas).toHaveLength(1);
    expect(filas[0]).toMatchObject({ userId: idUsuario, resourceType: 'SERIE', resourceId: id });
    expect(filas[0].meta).toEqual({
      codigo: 'Z',
      tipoDocumento: 'FACTURA',
      cambios: { numeroSiguiente: { antes: 500, despues: 700 }, descripcion: { antes: '', despues: 'Serie inventada' } },
    });
  }, 60_000);

  it('los usos internos (la puesta en marcha), sin usuario, siguen sin dejar rastro', async () => {
    const antes = await prisma.auditLog.count({ where: { companyId: e.id } });
    const s = await crearSerie(e.id, { codigo: 'W', descripcion: '', tipoDocumento: 'FACTURA', activa: true, porDefecto: false });
    await actualizarSerie(e.id, s.id, { descripcion: 'Interna' });
    expect(await prisma.auditLog.count({ where: { companyId: e.id } })).toBe(antes);
  }, 60_000);
});
