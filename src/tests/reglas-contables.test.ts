// Mock de Prisma para reglas contables.
const findUnique = jest.fn();
const upsert = jest.fn();
// D37: el rastro se graba en la misma transacción que las reglas.
const auditLogCreate = jest.fn();
const $transaction = jest.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn({ reglasContables: { findUnique, upsert }, auditLog: { create: auditLogCreate } }));
jest.mock('../config/database', () => ({
  prisma: {
    $transaction,
    // authMiddleware mira en cada peticion si la sesion del token esta cerrada.
    revokedToken: { findUnique: jest.fn(async () => null) },
    reglasContables: { findUnique, upsert },
    // authMiddleware lee el usuario de la BD en cada peticion: admin de la empresa 1.
    user: {
      findUnique: jest.fn(async () => ({
        isActive: true,
        isGlobalAdmin: false,
        passwordHash: 'sal:hash',
        memberships: [{ companyId: '1', role: 'admin' }],
      })),
    },
  },
  connectDatabase: jest.fn(),
  disconnectDatabase: jest.fn(),
}));

import request from 'supertest';
import { app } from '../app';
import { authService, huellaContrasena } from '../services/auth.service';

const token = authService.generateToken({ huellaContrasena: huellaContrasena('sal:hash'), userId: 'u1', email: 'u1@test.com', roles: ['admin'], companies: ['1'] });
const auth = { Authorization: `Bearer ${token}` };

beforeEach(() => {
  findUnique.mockReset();
  upsert.mockReset();
  auditLogCreate.mockReset();
});

describe('Reglas contables por empresa', () => {
  it('GET devuelve las reglas por defecto si no hay nada guardado', async () => {
    findUnique.mockResolvedValue(null);
    const res = await request(app).get('/companies/1/reglas-contables').set(auth);
    expect(res.status).toBe(200);
    expect(res.body.data.cuentaClientesPorDefecto).toBe('430000');
    expect(res.body.data.cuentasIvaRepercutidoPorTipo['21']).toBe('477000');
  });

  it('PUT fusiona y guarda (upsert) la configuracion de la empresa', async () => {
    findUnique.mockResolvedValue(null); // obtenerReglas interno -> defaults
    upsert.mockResolvedValue({});
    const res = await request(app)
      .put('/companies/1/reglas-contables')
      .set(auth)
      .send({ cuentaVentasPorDefecto: '705000' });
    expect(res.status).toBe(200);
    expect(res.body.data.cuentaVentasPorDefecto).toBe('705000');
    // se mantiene el resto por merge con defaults
    expect(res.body.data.cuentaClientesPorDefecto).toBe('430000');
    expect(upsert).toHaveBeenCalledTimes(1);
    expect(auditLogCreate).toHaveBeenCalledTimes(1);
  });

  it('GET aplica las reglas guardadas sobre las por defecto', async () => {
    findUnique.mockResolvedValue({ companyId: '1', data: { cuentaClientesPorDefecto: '430001' } });
    const res = await request(app).get('/companies/1/reglas-contables').set(auth);
    expect(res.body.data.cuentaClientesPorDefecto).toBe('430001'); // guardada
    expect(res.body.data.cuentaVentasPorDefecto).toBe('700000'); // default
  });

  it('401 sin token', async () => {
    const res = await request(app).get('/companies/1/reglas-contables');
    expect(res.status).toBe(401);
  });
});

describe('AUTZB-07: PUT /reglas-contables solo admite las claves conocidas', () => {
  it('una clave desconocida responde 400 y no se guarda', async () => {
    findUnique.mockResolvedValue(null);
    const res = await request(app).put('/companies/1/reglas-contables').set(auth).send({ cuentaVentasPorDefecto: '705000', loQueSea: { a: 1 } });
    expect(res.status).toBe(400);
    expect(upsert).not.toHaveBeenCalled();
  });

  it('una subcuenta que no es de cifras responde 400 y no se guarda', async () => {
    findUnique.mockResolvedValue(null);
    const res = await request(app).put('/companies/1/reglas-contables').set(auth).send({ cuentasIvaRepercutidoPorTipo: { 21: 'abc' } });
    expect(res.status).toBe(400);
    expect(upsert).not.toHaveBeenCalled();
  });

  it('una clave de nominas que no existe responde 400', async () => {
    findUnique.mockResolvedValue(null);
    const res = await request(app).put('/companies/1/reglas-contables').set(auth).send({ nominas: { sueldos: '640000', otra: '1' } });
    expect(res.status).toBe(400);
    expect(upsert).not.toHaveBeenCalled();
  });

  it('las claves conocidas (mapas por tipo y nominas parciales) se guardan', async () => {
    findUnique.mockResolvedValue(null);
    upsert.mockResolvedValue({});
    const res = await request(app).put('/companies/1/reglas-contables').set(auth).send({
      cuentasIvaRepercutidoPorTipo: { 21: '477000', 5.2: '477005' },
      cuentasTesoreriaPorFormaPago: { CONTADO: '570001' },
      nominas: { sueldos: '640000' },
    });
    expect(res.status).toBe(200);
    expect(res.body.data.nominas).toEqual({ sueldos: '640000' });
    expect(upsert).toHaveBeenCalledTimes(1);
    expect(auditLogCreate).toHaveBeenCalledTimes(1);
  });
});
