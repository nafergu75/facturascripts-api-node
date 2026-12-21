/**
 * AUTZB-07: /ocr/sessions y /movements aceptaban cualquier limit (take sin
 * tope) y pasaban los filtros de la query tal cual a Prisma (un status[]=x
 * llegaba como array).
 */
const ocrFindMany = jest.fn(async (_a?: unknown) => []);
const ocrCount = jest.fn(async (_a?: unknown) => 0);
const movFindMany = jest.fn(async (_a?: unknown) => []);
jest.mock('../config/database', () => ({
  prisma: {
    oCRSession: { findMany: ocrFindMany, count: ocrCount },
    movement: { findMany: movFindMany },
  },
}));

import express, { Express, RequestHandler } from 'express';
import request from 'supertest';
import ocrSessionsController from '../controllers/ocr-sessions.controller';
import { movementsController } from '../controllers/movements.controller';
import { errorMiddleware } from '../middleware/error.middleware';
import type { AuthUser } from '../types/express';

const EMPRESA = 'emp-tope';
function app(ruta: string, handler: RequestHandler): Express {
  const a = express();
  a.get(`/companies/:companyId${ruta}`, (req, _res, next) => {
    req.user = { userId: 'u1', roles: ['admin'], rolesPorEmpresa: { [EMPRESA]: ['admin'] }, companies: [EMPRESA] } as AuthUser;
    req.companyId = EMPRESA;
    next();
  }, handler);
  a.use(errorMiddleware);
  return a;
}

const argsDe = (m: jest.Mock) => m.mock.calls[0][0] as { take: number; skip: number; where: Record<string, unknown> };

beforeEach(() => jest.clearAllMocks());

describe('AUTZB-07: listados con tope y filtros normalizados', () => {
  it('/ocr/sessions?limit=100000 pide como mucho 200', async () => {
    const r = await request(app('/ocr/sessions', ocrSessionsController.getSessions.bind(ocrSessionsController)))
      .get(`/companies/${EMPRESA}/ocr/sessions?limit=100000`);
    expect(r.status).toBe(200);
    expect(argsDe(ocrFindMany).take).toBe(200);
    expect(r.body.pagination.limit).toBe(200);
  });

  it('/ocr/sessions con status[] e invoiceType[] no pasa arrays a Prisma', async () => {
    const r = await request(app('/ocr/sessions', ocrSessionsController.getSessions.bind(ocrSessionsController)))
      .get(`/companies/${EMPRESA}/ocr/sessions?status[]=x&invoiceType[]=y&limit=abc&offset=-5`);
    expect(r.status).toBe(200);
    const { where, take, skip } = argsDe(ocrFindMany);
    expect(Array.isArray(where.status)).toBe(false);
    // invoiceType[] no cuenta como filtro: quedan los tipos visibles (AUTZB-04).
    expect(where.status).toBeUndefined();
    expect(where.invoiceType).toEqual({ in: ['expense', 'income'] });
    expect(Number.isInteger(take)).toBe(true);
    expect(skip).toBe(0);
  });

  it('/movements?limit=100000 pide como mucho 200', async () => {
    const r = await request(app('/movements', movementsController.list)).get(`/companies/${EMPRESA}/movements?limit=100000&page=2`);
    expect(r.status).toBe(200);
    expect(argsDe(movFindMany).take).toBe(200);
    expect(argsDe(movFindMany).skip).toBe(200);
  });

  it('/movements con limit no numerico no rompe', async () => {
    const r = await request(app('/movements', movementsController.list)).get(`/companies/${EMPRESA}/movements?limit=abc&page=x`);
    expect(r.status).toBe(200);
    expect(argsDe(movFindMany).take).toBe(50);
    expect(argsDe(movFindMany).skip).toBe(0);
  });
});
