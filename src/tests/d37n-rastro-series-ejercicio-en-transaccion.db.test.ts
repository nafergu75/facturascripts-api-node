/**
 * D37 («Crear series 2027»): las dos series y su rastro (ARRANQUE_SERIES) van en UNA transacción.
 * Cada serie se guardaba en la suya y el rastro, después y aparte: si algo fallaba a mitad,
 * quedaba una serie hecha y sin rastro. Sigue siendo UNA sola fila (sin CREAR_SERIE ni EDITAR_SERIE).
 *
 * Por la ruta real. Necesita MySQL. Datos inventados. Los casos van en orden.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, jest } from '@jest/globals';
import { prisma } from '../config/database';
import { BD_DE_PRUEBAS, empresaDePrueba, type EmpresaDePrueba } from './b9-ayuda-ventas';
import { rastroCaido } from './d37n-ayuda';

const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

let e: EmpresaDePrueba;
let quien = '';
const crear = () => e.pide('post', '/arranque/2027/series');
/** Todas las series tal cual están en la base (en texto, para compararlas enteras). */
const series = async () => JSON.stringify(await prisma.invoiceSeries.findMany({ where: { companyId: e.id }, orderBy: { codigo: 'asc' } }));
const predeterminadas = async () =>
  (await prisma.invoiceSeries.findMany({ where: { companyId: e.id, porDefecto: true, tipoDocumento: { in: ['FACTURA', 'RECTIFICATIVA'] } }, orderBy: { codigo: 'asc' } })).map((s) => [s.codigo, s.activa]);
const rastro = () => prisma.auditLog.findMany({ where: { companyId: e.id, action: { in: ['ARRANQUE_SERIES', 'CREAR_SERIE', 'EDITAR_SERIE'] } }, orderBy: { timestamp: 'asc' } });

describeBd('D37: «Crear series 2027» va entera, con su rastro, en una transacción', () => {
  beforeAll(async () => {
    e = await empresaDePrueba('d37n-ser');
    quien = (await prisma.membership.findFirstOrThrow({ where: { companyId: e.id }, select: { userId: true } })).userId;
  }, 120_000);

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    await e.limpiar();
  }, 120_000);

  it('si el rastro no se puede grabar, no se crea ninguna y las predeterminadas siguen siendo las de antes', async () => {
    const antes = await series();
    rastroCaido();
    const r = await crear();
    expect(await series()).toBe(antes);
    expect(await rastro()).toHaveLength(0);
    expect(r.status).toBeGreaterThanOrEqual(500);
  }, 60_000);

  it('si la segunda no se puede crear, tampoco queda la primera', async () => {
    const ajena = await prisma.invoiceSeries.create({ data: { companyId: e.id, codigo: 'R2027', descripcion: 'De otro tipo', tipoDocumento: 'PROFORMA', activa: true, porDefecto: false } });
    const antes = await series();
    const r = await crear();
    await prisma.invoiceSeries.delete({ where: { id: ajena.id } });
    expect(r.status).toBe(409);
    expect(r.body.message).toMatch(/R2027 ya lo usa otra serie/);
    expect(JSON.parse(antes).map((s: { codigo: string }) => s.codigo)).not.toContain('F2027');
    expect(await prisma.invoiceSeries.count({ where: { companyId: e.id, codigo: 'F2027' } })).toBe(0);
    expect(await rastro()).toHaveLength(0);
  }, 60_000);

  it('en el caso normal quedan las dos, predeterminadas, y una sola fila igual que antes', async () => {
    const r = await crear();
    expect(r.status).toBe(201);
    expect(r.body.data.series).toEqual(['F2027', 'R2027']);
    expect(await predeterminadas()).toEqual([['F2027', true], ['R2027', true]]);
    const filas = await rastro();
    expect(filas).toHaveLength(1);
    expect(filas[0]).toMatchObject({ userId: quien, action: 'ARRANQUE_SERIES', resourceType: 'InvoiceSeries', resourceId: null });
    expect(filas[0].meta).toEqual({ series: ['F2027', 'R2027'] });
  }, 60_000);

  it('repetirlo cuando ya están hechas responde lo mismo, y sin cambio no deja otra fila', async () => {
    const antes = await series();
    const r = await crear();
    expect([r.status, r.body.data?.series]).toEqual([201, ['F2027', 'R2027']]);
    expect(await series()).toBe(antes);
    expect(await rastro()).toHaveLength(1);
  }, 60_000);

  it('si estaban desactivadas, las activa y las deja predeterminadas: con rastro, una fila; sin él, nada', async () => {
    const { id: a } = await prisma.invoiceSeries.findFirstOrThrow({ where: { companyId: e.id, codigo: 'A' } });
    const { id: r } = await prisma.invoiceSeries.findFirstOrThrow({ where: { companyId: e.id, codigo: 'R' } });
    await prisma.invoiceSeries.updateMany({ where: { companyId: e.id, codigo: { in: ['F2027', 'R2027'] } }, data: { activa: false, porDefecto: false } });
    await prisma.invoiceSeries.updateMany({ where: { id: { in: [a, r] } }, data: { porDefecto: true } });
    const antes = await series();
    rastroCaido();
    expect((await crear()).status).toBeGreaterThanOrEqual(500);
    expect(await series()).toBe(antes);
    jest.restoreAllMocks();
    expect((await crear()).status).toBe(201);
    expect(await predeterminadas()).toEqual([['F2027', true], ['R2027', true]]);
    expect(await rastro()).toHaveLength(2);
  }, 60_000);

  it('varias a la vez: ninguna cae por un interbloqueo y quedan una de cada y una sola fila', async () => {
    await prisma.invoiceSeries.deleteMany({ where: { companyId: e.id, codigo: { in: ['F2027', 'R2027'] } } });
    const antes = (await rastro()).length;
    const rs = await Promise.all([crear(), crear(), crear()]);
    // La que llega tarde ve la serie ya creada (201) o choca con su código (el 409 de siempre).
    expect(rs.map((r) => r.status).filter((s) => s !== 201 && s !== 409)).toEqual([]);
    expect(rs.some((r) => r.status === 201)).toBe(true);
    expect(await predeterminadas()).toEqual([['F2027', true], ['R2027', true]]);
    expect(await rastro()).toHaveLength(antes + 1);
  }, 60_000);
});
