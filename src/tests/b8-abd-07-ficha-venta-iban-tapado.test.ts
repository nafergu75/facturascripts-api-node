/**
 * B8-ABD-07 (IBAN-11): GET /income-invoices/:id devolvia `ibanCobro` entero a
 * quien tiene ventas:read o contabilidad:read, y ninguna pantalla lo usa (la
 * ventana de cobro elige por `cuentaBancariaCobroId`; el PDF lo lee de la base).
 * Ahora el controlador lo tapa con la mascara comun. El servicio no cambia.
 * Sin base de datos: el servicio va simulado.
 */
jest.mock('../config/database', () => ({ prisma: {} }));
const obtenerPorId = jest.fn();
jest.mock('../services/income-invoices.service', () => ({
  incomeInvoicesService: { obtenerPorId: (...a: unknown[]) => obtenerPorId(...a) },
  ESTADOS_COBRO: ['PENDING', 'PAID'],
}));

import { describe, it, expect, beforeEach } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import { errorMiddleware } from '../middleware/error.middleware';
import incomeInvoicesRoutes from '../routes/income-invoices.routes';

const E = 'empresa-b8-abd-07';
const IBAN = 'ES9121000418450200051332';

function app(permisos: string[]) {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => {
    req.user = { userId: 'u', email: 'u@test.local', roles: [], companies: [E], rolesPorEmpresa: { [E]: [] }, permisosPorEmpresa: { [E]: permisos } } as never;
    req.companyId = E;
    next();
  });
  a.use('/income-invoices', incomeInvoicesRoutes);
  a.use(errorMiddleware);
  return a;
}

const ficha = async (permisos: string[]) => {
  const r = await request(app(permisos)).get('/income-invoices/f1');
  expect(r.status).toBe(200);
  return { factura: r.body.data.invoice as Record<string, unknown>, texto: JSON.stringify(r.body) };
};

describe('B8-ABD-07: la ficha de la factura emitida lleva el IBAN de cobro tapado', () => {
  beforeEach(() => {
    obtenerPorId.mockReset();
  });

  it.each([['ventas:read'], ['contabilidad:read']])('con %s: «ES** **** **** 1332», nunca el IBAN entero, y conserva la cuenta propuesta', async (permiso) => {
    obtenerPorId.mockResolvedValue({ id: 'f1', numero: 'A-1', formaPago: 'TRANSFERENCIA', ibanCobro: IBAN, cuentaBancariaCobroId: 'cb1' });
    const { factura, texto } = await ficha([permiso]);
    expect(obtenerPorId).toHaveBeenCalledWith(E, 'f1');
    expect(factura.ibanCobro).toBe('ES** **** **** 1332');
    expect(texto).not.toContain(IBAN);
    expect(texto).not.toContain('2100');
    expect(factura).toMatchObject({ id: 'f1', numero: 'A-1', formaPago: 'TRANSFERENCIA', cuentaBancariaCobroId: 'cb1' });
  });

  it('con espacios tambien se tapa', async () => {
    obtenerPorId.mockResolvedValue({ id: 'f1', ibanCobro: 'ES91 2100 0418 4502 0005 1332', cuentaBancariaCobroId: null });
    expect((await ficha(['ventas:read'])).factura.ibanCobro).toBe('ES** **** **** 1332');
  });

  it('emitida sin IBAN (vacio o null): se queda como estaba', async () => {
    obtenerPorId.mockResolvedValue({ id: 'f1', ibanCobro: '', cuentaBancariaCobroId: null });
    expect((await ficha(['ventas:read'])).factura.ibanCobro).toBe('');
    obtenerPorId.mockResolvedValue({ id: 'f1', ibanCobro: null, cuentaBancariaCobroId: null });
    expect((await ficha(['ventas:read'])).factura.ibanCobro).toBeNull();
  });

  it('un borrador (sin el campo) no gana un ibanCobro', async () => {
    obtenerPorId.mockResolvedValue({ id: 'f1', estado: 'DRAFT' });
    expect((await ficha(['ventas:read'])).factura).not.toHaveProperty('ibanCobro');
  });

  it('no cambia el objeto que devuelve el servicio', async () => {
    const delServicio = { id: 'f1', ibanCobro: IBAN, cuentaBancariaCobroId: 'cb1' };
    obtenerPorId.mockResolvedValue(delServicio);
    await ficha(['ventas:read']);
    expect(delServicio.ibanCobro).toBe(IBAN);
  });
});
