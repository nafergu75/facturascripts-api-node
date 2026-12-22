/**
 * AUTZB-07: /movements aceptaba cualquier limit (take sin tope). Los casos de
 * /ocr/sessions se fueron con la bandeja OCR de iLovePDF (SOB-04).
 */
const movFindMany = jest.fn(async (_a?: unknown) => []);
jest.mock('../config/database', () => ({
  prisma: {
    movement: { findMany: movFindMany },
  },
}));

import express, { Express, RequestHandler } from 'express';
import request from 'supertest';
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
