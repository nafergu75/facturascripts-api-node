// A1/A2 (bloque 7): GET /bancos/cuentas daba el IBAN completo, la subcuenta contable y las
// cuentas inactivas a cualquier area (Ventas incluida). Ahora el IBAN va siempre tapado y,
// sin Tesoreria ni Contabilidad, solo salen las activas y sin la subcuenta.
import express from 'express';
import request from 'supertest';

const IBAN_1 = 'ES9121000418450200051332';
const IBAN_2 = 'ES7921000813610123456789';
jest.mock('../services/bancos.service', () => ({
  listarCuentasBancarias: jest.fn(async () => [
    { id: 'c1', companyId: 'E', iban: IBAN_1, bancoNombre: 'Banco Uno', subcuentaCodigo: '5720001', activa: true, moneda: 'EUR' },
    { id: 'c2', companyId: 'E', iban: IBAN_2, bancoNombre: 'Banco Dos', subcuentaCodigo: '5550002', activa: true, moneda: 'EUR' },
    { id: 'c3', companyId: 'E', iban: 'ES1000000000000000009999', bancoNombre: 'Cerrada', subcuentaCodigo: '5720003', activa: false, moneda: 'EUR' },
  ]),
  importarMovimientosDesdeCSV: jest.fn(),
  listarMovimientos: jest.fn(),
}));
jest.mock('../controllers/partidas.controller', () => ({ partidasController: { conciliar: jest.fn() } }));

import bancosRouter from '../routes/bancos.routes';
import { errorMiddleware } from '../middleware/error.middleware';
import { permisosDeRoles } from '../services/rbac.service';

function app(permisos: string[]) {
  const a = express();
  a.use((req, _res, next) => {
    (req as unknown as { user: unknown }).user = { userId: 'u', roles: ['x'], companies: ['E'], permisosPorEmpresa: { E: permisos } };
    (req as unknown as { companyId: string }).companyId = 'E';
    next();
  });
  a.use('/bancos', bancosRouter);
  a.use(errorMiddleware);
  return a;
}
const cuentas = async (permisos: string[]) => {
  const r = await request(app(permisos)).get('/bancos/cuentas');
  expect(r.status).toBe(200);
  return { lista: r.body.data as Array<Record<string, unknown>>, texto: JSON.stringify(r.body) };
};

describe('GET /bancos/cuentas: IBAN tapado y lo justo para cada area', () => {
  it.each([['admin'], ['contable'], ['ventas'], ['solo_lectura']])('perfil %s: ningun IBAN completo en la respuesta', async (rol) => {
    const { texto } = await cuentas(permisosDeRoles([rol]));
    expect(texto).not.toContain(IBAN_1);
    expect(texto).not.toContain(IBAN_2);
    expect(texto).toContain('ES** **** **** 1332');
  });

  it.each([['ventas', ['ventas:read', 'ventas:write']], ['solo compras', ['compras:read']], ['solo nominas', ['nominas:read']]])(
    '%s: solo las activas, sin subcuenta contable ni empresa, con el aviso de subcuenta',
    async (_n, permisos) => {
      const { lista, texto } = await cuentas(permisos as string[]);
      expect(lista.map((c) => c.id)).toEqual(['c1', 'c2']);
      expect(texto).not.toContain('5720001');
      expect(texto).not.toContain('subcuentaCodigo');
      expect(lista[0]).toMatchObject({ id: 'c1', bancoNombre: 'Banco Uno', activa: true, moneda: 'EUR', subcuentaValida: true });
      expect(lista[1]).toMatchObject({ id: 'c2', subcuentaValida: false });
    },
  );

  it.each([['contable'], ['solo_lectura']])('perfil %s (Tesoreria o Contabilidad): todas, con su subcuenta', async (rol) => {
    const { lista } = await cuentas(permisosDeRoles([rol]));
    expect(lista.map((c) => c.id)).toEqual(['c1', 'c2', 'c3']);
    expect(lista[0]).toMatchObject({ subcuentaCodigo: '5720001', subcuentaValida: true });
  });
});
