// A1 (bloque 7): el precio de compra (coste) y, con el, el margen salian en Productos para
// Ventas, que ademas podia cambiarlo o pisarlo desde un Excel. El coste es de Compras o de
// Contabilidad: sin uno de esos permisos ni se lee ni se escribe.
import express from 'express';
import request from 'supertest';

const producto = (extra = {}) => ({ id: 'p1', referencia: 'A1', descripcion: 'Azulejo', precio: 10, precioCompra: 6.5, ...extra });
const servicio = {
  list: jest.fn(async (..._a: unknown[]) => ({ items: [producto(), producto({ id: 'p2' })], total: 2, limit: 50, offset: 0 })),
  getById: jest.fn(async (..._a: unknown[]) => producto()),
  create: jest.fn(async (..._a: unknown[]) => producto()),
  update: jest.fn(async (..._a: unknown[]) => producto()),
  remove: jest.fn(),
};
const importarProductos = jest.fn(async (..._a: unknown[]) => ({ total: 1, nuevos: 1, actualizados: 0, familiasNuevas: [], muestra: [{ fila: 2, referencia: 'A1', precio: 10, precioCompra: 6.5 }] }));
jest.mock('../services/productos.service', () => ({
  productosService: servicio,
  importarProductos: (...a: unknown[]) => importarProductos(...a),
  listarFamilias: jest.fn(),
  crearFamilia: jest.fn(),
  actualizarFamilia: jest.fn(),
  borrarFamilia: jest.fn(),
  siguienteCodigo: jest.fn(),
}));

import productosRouter from '../routes/productos.routes';
import { errorMiddleware } from '../middleware/error.middleware';
import { permisosDeRoles } from '../services/rbac.service';

function app(permisos: string[]) {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => {
    (req as unknown as { user: unknown }).user = { userId: 'u', roles: ['x'], companies: ['E'], permisosPorEmpresa: { E: permisos } };
    (req as unknown as { companyId: string }).companyId = 'E';
    next();
  });
  a.use('/productos', productosRouter);
  a.use(errorMiddleware);
  return a;
}
const VENTAS = permisosDeRoles(['ventas']);
const CUERPO = { referencia: 'A1', descripcion: 'Azulejo', precio: 10, precioCompra: 1 };

beforeEach(() => jest.clearAllMocks());

describe('Productos: el coste solo con Compras o Contabilidad', () => {
  it('Ventas no recibe el precio de compra en la lista, en la ficha, al crear ni al guardar', async () => {
    for (const r of [
      await request(app(VENTAS)).get('/productos'),
      await request(app(VENTAS)).get('/productos/p1'),
      await request(app(VENTAS)).post('/productos').send(CUERPO),
      await request(app(VENTAS)).put('/productos/p1').send(CUERPO),
    ]) {
      expect(r.status).toBeLessThan(300);
      expect(JSON.stringify(r.body)).not.toContain('precioCompra');
      expect(JSON.stringify(r.body)).not.toContain('6.5');
    }
  });

  it('Ventas no cambia el coste: el precio de compra del cuerpo no llega al servicio', async () => {
    await request(app(VENTAS)).post('/productos').send(CUERPO);
    await request(app(VENTAS)).put('/productos/p1').send({ ...CUERPO, precioCompra: null });
    expect(servicio.create.mock.calls[0]).toEqual(['E', { referencia: 'A1', descripcion: 'Azulejo', precio: 10 }]);
    expect(servicio.update.mock.calls[0]).toEqual(['E', 'p1', { referencia: 'A1', descripcion: 'Azulejo', precio: 10 }]);
  });

  it('Ventas importa un Excel sin tocar el coste, y la vista previa no lo enseña', async () => {
    const r = await request(app(VENTAS)).post('/productos/importar?vistaPrevia=true').attach('archivo', Buffer.from('codigo;descripcion;precio;coste\nA1;Azulejo;10;1\n'), 'cat.csv');
    expect(r.status).toBe(200);
    expect(importarProductos.mock.calls[0][4]).toEqual({ sinPrecioCompra: true });
    expect(JSON.stringify(r.body)).not.toContain('precioCompra');
  });

  it.each([
    ['contable', permisosDeRoles(['contable'])],
    ['solo lectura (Contabilidad)', permisosDeRoles(['solo_lectura'])],
    ['Ventas con Compras en lectura', [...VENTAS, 'compras:read']],
  ])('%s si ve el coste', async (_n, permisos) => {
    const r = await request(app(permisos)).get('/productos');
    expect(r.body.data.items[0].precioCompra).toBe(6.5);
    expect((await request(app(permisos)).get('/productos/p1')).body.data.precioCompra).toBe(6.5);
  });

  it('con Compras y Ventas en escritura el coste se guarda como antes', async () => {
    const permisos = [...VENTAS, 'compras:read'];
    await request(app(permisos)).post('/productos').send(CUERPO);
    expect(servicio.create.mock.calls[0][1]).toEqual(CUERPO);
    await request(app(permisos)).post('/productos/importar').attach('archivo', Buffer.from('codigo;descripcion\nA1;x\n'), 'cat.csv');
    expect(importarProductos.mock.calls[0][4]).toEqual({ sinPrecioCompra: false });
  });
});
