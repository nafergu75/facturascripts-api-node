/**
 * CAL-13: los listados de facturas de venta y de gasto y los de movimientos
 * bancarios (bancos y tesoreria) piden a la base de datos con tope, recortan
 * los numeros fuera de rango y dan 400 (no 500) con un skip/take que no es numero.
 *
 * Necesita MySQL (en GitHub Actions lo levanta el workflow de tests).
 */
import { describe, it, expect, beforeAll, afterEach, jest } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import { prisma } from '../config/database';
import incomeInvoicesRoutes from '../routes/income-invoices.routes';
import expenseInvoicesRoutes from '../routes/expense-invoices.routes';
import bancosRoutes from '../routes/bancos.routes';
import treasuryRoutes from '../routes/treasury.routes';
import { errorMiddleware } from '../middleware/error.middleware';

const E = `cal13-${Date.now()}`;
let cuentaId: string;

function app() {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => {
    req.user = { userId: 'u-cal13', roles: ['admin'], companies: [E], rolesPorEmpresa: { [E]: ['admin'] } } as never;
    req.companyId = E;
    next();
  });
  a.use('/income-invoices', incomeInvoicesRoutes);
  a.use('/expense-invoices', expenseInvoicesRoutes);
  a.use('/bancos', bancosRoutes);
  a.use('/treasury', treasuryRoutes);
  a.use(errorMiddleware);
  return a;
}

type Args = { skip?: number; take?: number };
const ultimaLlamada = (spy: { mock: { calls: unknown[][] } }) => spy.mock.calls[spy.mock.calls.length - 1][0] as Args;

beforeAll(async () => {
  await prisma.company.create({ data: { id: E, name: 'CAL13 SL', fsBaseUrl: 'http://localhost:8080', fsApiKeyEnc: 'k' } });
  await prisma.legalConfig.create({ data: { companyId: E, denominacion: 'CAL13 SL', nif: 'B10000000' } });
  const c = await prisma.bankAccount.create({ data: { companyId: E, iban: 'ES0000000000000000001313', subcuentaCodigo: '5720000013' } });
  cuentaId = c.id;
  for (const [fecha, importe] of [['2026-01-10', 100], ['2026-02-10', -40], ['2026-03-10', 25]] as const) {
    await prisma.bankMovement.create({ data: { companyId: E, cuentaBancariaId: cuentaId, fecha, importe, concepto: `Mov ${fecha}`, origen: 'csv' } });
  }
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('CAL-13 GET /income-invoices', () => {
  it('take=100000 se recorta a 500 y skip negativo a 0', async () => {
    const spy = jest.spyOn(prisma.incomeInvoice, 'findMany');
    const r = await request(app()).get('/income-invoices?take=100000&skip=-5');
    expect(r.status).toBe(200);
    expect(ultimaLlamada(spy)).toMatchObject({ take: 500, skip: 0 });
    expect(r.body.data).toMatchObject({ take: 500, skip: 0 });
  });

  it('sin take sigue pidiendo 20; take=500 (proformas, ficha de cliente) se respeta', async () => {
    const spy = jest.spyOn(prisma.incomeInvoice, 'findMany');
    expect((await request(app()).get('/income-invoices')).status).toBe(200);
    expect(ultimaLlamada(spy)).toMatchObject({ take: 20, skip: 0 });
    expect((await request(app()).get('/income-invoices?estadoDocumento=PROFORMA&take=500')).status).toBe(200);
    expect(ultimaLlamada(spy)).toMatchObject({ take: 500 });
  });

  it('take o skip que no son numero: 400', async () => {
    expect((await request(app()).get('/income-invoices?take=abc')).status).toBe(400);
    expect((await request(app()).get('/income-invoices?skip=x')).status).toBe(400);
  });
});

describe('CAL-13 GET /expense-invoices', () => {
  it('limit=100000 se recorta a 100 (el tope de este listado) y page=0 a 1', async () => {
    const spy = jest.spyOn(prisma.expenseInvoice, 'findMany');
    const r = await request(app()).get('/expense-invoices?limit=100000&page=0');
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({ page: 1, limit: 100 });
    expect(spy.mock.calls.some((c) => (c[0] as Args).take === 100 && (c[0] as Args).skip === 0)).toBe(true);
  });

  it('limit o page que no son numero: 400', async () => {
    expect((await request(app()).get('/expense-invoices?limit=abc')).status).toBe(400);
    expect((await request(app()).get('/expense-invoices?page=x')).status).toBe(400);
  });
});

describe('CAL-13 GET /bancos/movimientos', () => {
  it('pide con tope (1000 por defecto) y sigue devolviendo la lista', async () => {
    const spy = jest.spyOn(prisma.bankMovement, 'findMany');
    const r = await request(app()).get(`/bancos/movimientos?cuentaId=${cuentaId}`);
    expect(r.status).toBe(200);
    expect(Array.isArray(r.body.data)).toBe(true);
    expect(r.body.data).toHaveLength(3);
    expect(ultimaLlamada(spy)).toMatchObject({ take: 1000, skip: 0 });
  });

  it('take y skip recortados y aplicados', async () => {
    const spy = jest.spyOn(prisma.bankMovement, 'findMany');
    const r = await request(app()).get(`/bancos/movimientos?cuentaId=${cuentaId}&take=999999&skip=1`);
    expect(r.status).toBe(200);
    expect(ultimaLlamada(spy)).toMatchObject({ take: 1000, skip: 1 });
    expect(r.body.data.map((m: { fecha: string }) => m.fecha)).toEqual(['2026-02-10', '2026-03-10']);
  });

  it('take que no es numero: 400', async () => {
    expect((await request(app()).get('/bancos/movimientos?take=abc')).status).toBe(400);
  });
});

describe('CAL-13 GET /treasury/bank-accounts/:id/movements', () => {
  it('pide con tope (1000 por defecto) y sigue devolviendo la lista', async () => {
    const spy = jest.spyOn(prisma.bankMovement, 'findMany');
    const r = await request(app()).get(`/treasury/bank-accounts/${cuentaId}/movements?estado=pendiente`);
    expect(r.status).toBe(200);
    expect(Array.isArray(r.body.data)).toBe(true);
    expect(r.body.data).toHaveLength(3);
    expect(ultimaLlamada(spy)).toMatchObject({ take: 1000, skip: 0 });
  });

  it('take recortado y aplicado (los mas recientes primero)', async () => {
    const r = await request(app()).get(`/treasury/bank-accounts/${cuentaId}/movements?take=1`);
    expect(r.status).toBe(200);
    expect(r.body.data.map((m: { fecha: string }) => m.fecha)).toEqual(['2026-03-10']);
  });

  it('take que no es numero: 400', async () => {
    expect((await request(app()).get(`/treasury/bank-accounts/${cuentaId}/movements?take=abc`)).status).toBe(400);
  });
});
