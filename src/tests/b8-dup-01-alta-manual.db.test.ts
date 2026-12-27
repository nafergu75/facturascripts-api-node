/**
 * B8-DUP-01. El alta manual de un gasto puede preguntar si la factura que se
 * esta escribiendo se parece a una ya grabada del mismo proveedor:
 * GET /expense-invoices/posible-repetida?supplierId&fecha&total&numero&excluirId
 *
 *  - mismo proveedor, mismo total y misma fecha con otro numero: posibleRepetida
 *    (solo avisa; el alta no cambia);
 *  - mismo numero: duplicada, y posibleRepetida null;
 *  - otro proveedor, otra empresa, un centimo de diferencia, otra fecha, la
 *    anulada o la propia factura (excluirId): nada;
 *  - sin permiso de compras ni de contabilidad: 403 (compras:read o contabilidad:read,
 *    como las demas lecturas de compras).
 *
 * Sobre BD real (solo la local desechable). Cada caso crea su empresa y al final
 * se borran todas.
 */
import express from 'express';
import request from 'supertest';
import { prisma } from '../config/database';
import { normalizarNumeroProveedor } from '../domain/factura-gasto.model';
import { errorMiddleware } from '../middleware/error.middleware';
import expenseInvoicesRoutes from '../routes/expense-invoices.routes';
import { borrarEmpresas } from './b7-c1-limpieza';

const BASE = `b8-dup-01-${Date.now()}`;
const empresas: string[] = [];

function app(companyId: string, permisos: string[] = ['compras:read', 'compras:write']) {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => {
    req.user = { userId: 'u-dup', email: 'dup@test.local', roles: [], companies: [companyId], rolesPorEmpresa: { [companyId]: [] }, permisosPorEmpresa: { [companyId]: permisos } } as never;
    req.companyId = companyId;
    next();
  });
  a.use('/expense-invoices', expenseInvoicesRoutes);
  a.use(errorMiddleware);
  return a;
}

afterAll(async () => {
  await borrarEmpresas(empresas);
}, 120_000);

async function nuevaEmpresa(sufijo: string): Promise<{ E: string; sup: string }> {
  const E = `${BASE}-${sufijo}`;
  empresas.push(E);
  await prisma.company.create({ data: { id: E, name: `Dup ${sufijo}`, fsBaseUrl: 'http://localhost:8080', fsApiKeyEnc: 'k' } });
  return { E, sup: await proveedor(E, 'Imprenta Levante SL', 'B12345674') };
}
const proveedor = async (E: string, nombreFiscal: string, nifCif: string) => (await prisma.supplier.create({ data: { companyId: E, nombreFiscal, nifCif } })).id;

let correlativo = 0;
/** Una factura de gasto ya grabada, puesta directamente en la BD. */
async function grabada(E: string, supplierId: string, d: { numero: string; total: number; fecha?: string; anulada?: boolean }): Promise<{ id: string; numeroCompleto: string }> {
  const n = ++correlativo;
  const f = await prisma.expenseInvoice.create({
    data: {
      companyId: E,
      supplierId,
      serie: 'G',
      numero: n,
      numeroCompleto: `G-${n}`,
      fechaEmision: d.fecha ?? '2026-03-04',
      fechaVencimiento: d.fecha ?? '2026-03-04',
      estado: d.anulada ? 'ANULADA' : 'PENDING',
      baseTotal: d.total,
      totalFactura: d.total,
      numeroFacturaProveedor: d.numero,
      numeroProveedorActivo: d.anulada ? null : normalizarNumeroProveedor(d.numero),
      anuladaEn: d.anulada ? '2026-03-10' : null,
    },
  });
  return { id: f.id, numeroCompleto: f.numeroCompleto };
}

type Consulta = { supplierId?: string; fecha?: string; total?: string; numero?: string; excluirId?: string };
const consultar = (E: string, q: Consulta, permisos?: string[]) => request(app(E, permisos)).get('/expense-invoices/posible-repetida').query(q);
const IGUAL = { fecha: '2026-03-04', total: '242.00' };

describe('B8-DUP-01 · GET /expense-invoices/posible-repetida', () => {
  it('mismo proveedor, total y fecha con otro número: avisa con la factura grabada', async () => {
    const { E, sup } = await nuevaEmpresa('posible');
    const g = await grabada(E, sup, { numero: 'A-77', total: 242 });

    const r = await consultar(E, { supplierId: sup, ...IGUAL, numero: 'B-01' });

    expect(r.status).toBe(200);
    expect(r.body.data.duplicada).toBeNull();
    expect(r.body.data.posibleRepetida).toMatchObject({ facturaId: g.id, numeroCompleto: g.numeroCompleto, numeroFacturaProveedor: 'A-77', fecha: '2026-03-04', total: 242, otras: 0 });
    expect(typeof r.body.data.posibleRepetida.mensaje).toBe('string');
  });

  it('sin número todavía, también avisa', async () => {
    const { E, sup } = await nuevaEmpresa('sin-numero');
    const g = await grabada(E, sup, { numero: 'A-77', total: 242 });

    const r = await consultar(E, { supplierId: sup, ...IGUAL });

    expect(r.status).toBe(200);
    expect(r.body.data.posibleRepetida).toMatchObject({ facturaId: g.id });
  });

  it('con el mismo número es la duplicada, y no hay posible repetida', async () => {
    const { E, sup } = await nuevaEmpresa('duplicada');
    const g = await grabada(E, sup, { numero: 'A-77', total: 242 });

    const r = await consultar(E, { supplierId: sup, ...IGUAL, numero: 'a-77' });

    expect(r.status).toBe(200);
    expect(r.body.data.duplicada).toMatchObject({ facturaId: g.id, numeroCompleto: g.numeroCompleto, coincide: { numero: true, proveedor: true, importe: true } });
    expect(r.body.data.posibleRepetida).toBeNull();
  });

  it('otro proveedor, un céntimo de diferencia, otra fecha o la anulada: nada', async () => {
    const { E, sup } = await nuevaEmpresa('nada');
    const otro = await proveedor(E, 'Otro Proveedor SL', 'B87654321');
    await grabada(E, sup, { numero: 'A-77', total: 242 });
    await grabada(E, sup, { numero: 'A-80', total: 99, anulada: true });
    const nada = { duplicada: null, posibleRepetida: null };

    expect((await consultar(E, { supplierId: otro, ...IGUAL, numero: 'B-01' })).body.data).toEqual(nada);
    expect((await consultar(E, { supplierId: sup, fecha: '2026-03-04', total: '242.01', numero: 'B-01' })).body.data).toEqual(nada);
    expect((await consultar(E, { supplierId: sup, fecha: '2026-03-05', total: '242.00', numero: 'B-01' })).body.data).toEqual(nada);
    expect((await consultar(E, { supplierId: sup, fecha: '2026-03-04', total: '99.00', numero: 'B-01' })).body.data).toEqual(nada);
  });

  it('el proveedor de otra empresa no deja ver sus facturas', async () => {
    const { E: ajena, sup: supAjeno } = await nuevaEmpresa('ajena');
    await grabada(ajena, supAjeno, { numero: 'A-77', total: 242 });
    const { E } = await nuevaEmpresa('propia');

    const r = await consultar(E, { supplierId: supAjeno, ...IGUAL, numero: 'B-01' });

    expect(r.status).toBe(200);
    expect(r.body.data).toEqual({ duplicada: null, posibleRepetida: null });
  });

  it('al corregir una factura, ella misma no cuenta (excluirId), ni como repetida ni como duplicada', async () => {
    const { E, sup } = await nuevaEmpresa('excluir');
    const g = await grabada(E, sup, { numero: 'A-77', total: 242 });

    expect((await consultar(E, { supplierId: sup, ...IGUAL, numero: 'B-01', excluirId: g.id })).body.data).toEqual({ duplicada: null, posibleRepetida: null });
    expect((await consultar(E, { supplierId: sup, ...IGUAL, numero: 'A-77', excluirId: g.id })).body.data).toEqual({ duplicada: null, posibleRepetida: null });

    // Pero otra del mismo proveedor, total y fecha sí se avisa mientras se corrige la primera.
    const otra = await grabada(E, sup, { numero: 'A-78', total: 242 });
    const r = await consultar(E, { supplierId: sup, ...IGUAL, numero: 'A-77', excluirId: g.id });
    expect(r.body.data.duplicada).toBeNull();
    expect(r.body.data.posibleRepetida).toMatchObject({ facturaId: otra.id, otras: 0 });
  });

  it('sin proveedor, sin fecha válida o sin total no hay nada que comparar (200, no un error)', async () => {
    const { E, sup } = await nuevaEmpresa('incompleta');
    await grabada(E, sup, { numero: 'A-77', total: 242 });
    const nada = { duplicada: null, posibleRepetida: null };

    expect((await consultar(E, { ...IGUAL })).body.data).toEqual(nada);
    expect((await consultar(E, { supplierId: sup, fecha: '04/03/2026', total: '242.00' })).body.data).toEqual(nada);
    expect((await consultar(E, { supplierId: sup, fecha: '2026-03-04', total: 'abc' })).body.data).toEqual(nada);
    expect((await consultar(E, { supplierId: sup, fecha: '2026-03-04' })).body.data).toEqual(nada);
  });

  it('un perfil sin compras ni contabilidad recibe 403; quien lee Contabilidad la ve, como las demas lecturas de compras', async () => {
    const { E, sup } = await nuevaEmpresa('permiso');
    await grabada(E, sup, { numero: 'A-77', total: 242 });

    const r = await consultar(E, { supplierId: sup, ...IGUAL, numero: 'B-01' }, ['ventas:read', 'ventas:write']);

    expect(r.status).toBe(403);
    expect(JSON.stringify(r.body)).not.toContain('A-77');

    const contable = await consultar(E, { supplierId: sup, ...IGUAL, numero: 'B-01' }, ['contabilidad:read']);
    expect(contable.status).toBe(200);
  });
});
