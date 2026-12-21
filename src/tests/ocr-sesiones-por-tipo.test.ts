/**
 * AUTZB-04: las sesiones OCR de gasto y de venta se leian con cualquiera de
 * compras:read, ventas:read o contabilidad:read. Ahora cada uno ve su tipo:
 * compras -> gasto (expense), ventas -> ingreso (income), contabilidad -> los dos.
 */
const findMany = jest.fn(async (_a?: unknown) => []);
const findFirst = jest.fn(async (_a?: unknown) => null as unknown);
const count = jest.fn(async (_a?: unknown) => 0);
const aggregate = jest.fn(async (_a?: unknown) => ({ _avg: { processingTimeSeconds: null } }));
jest.mock('../config/database', () => ({
  prisma: { oCRSession: { findMany, findFirst, count, aggregate } },
}));

import express, { Express } from 'express';
import request from 'supertest';
import ocrSessionsRoutes from '../routes/ocr-sessions.routes';
import { errorMiddleware } from '../middleware/error.middleware';
import type { AuthUser } from '../types/express';

const EMPRESA = 'emp-ocr-tipo';
function appCon(permisos: string[]): Express {
  const a = express();
  a.use('/companies/:companyId', (req, _res, next) => {
    req.user = { userId: 'u1', roles: [], permisosPorEmpresa: { [EMPRESA]: permisos }, companies: [EMPRESA] } as AuthUser;
    req.companyId = EMPRESA;
    next();
  }, ocrSessionsRoutes);
  a.use(errorMiddleware);
  return a;
}

type Args = { where: Record<string, unknown> };
const whereDe = (m: jest.Mock, i = 0) => (m.mock.calls[i][0] as Args).where;

beforeEach(() => jest.clearAllMocks());

describe('AUTZB-04: sesiones OCR segun el area', () => {
  it('solo ventas:read lista solo las de ingreso, aunque pida las de gasto', async () => {
    await request(appCon(['ventas:read'])).get(`/companies/${EMPRESA}/ocr/sessions`).expect(200);
    expect(whereDe(findMany).invoiceType).toEqual({ in: ['income'] });

    await request(appCon(['ventas:read'])).get(`/companies/${EMPRESA}/ocr/sessions?invoiceType=expense`).expect(200);
    expect(whereDe(findMany, 1).invoiceType).toEqual({ in: [] });
  });

  it('solo compras:read lista solo las de gasto', async () => {
    await request(appCon(['compras:read'])).get(`/companies/${EMPRESA}/ocr/sessions`).expect(200);
    expect(whereDe(findMany).invoiceType).toEqual({ in: ['expense'] });
  });

  it('contabilidad:read ve las dos, y puede filtrar por una', async () => {
    await request(appCon(['contabilidad:read'])).get(`/companies/${EMPRESA}/ocr/sessions`).expect(200);
    expect(whereDe(findMany).invoiceType).toEqual({ in: ['expense', 'income'] });
    await request(appCon(['contabilidad:read'])).get(`/companies/${EMPRESA}/ocr/sessions?invoiceType=income`).expect(200);
    expect(whereDe(findMany, 1).invoiceType).toEqual({ in: ['income'] });
  });

  it('el detalle de una sesion de gasto con solo ventas:read busca solo las de ingreso (404)', async () => {
    const r = await request(appCon(['ventas:read'])).get(`/companies/${EMPRESA}/ocr/sessions/ses-gasto`);
    expect(r.status).toBe(404);
    expect(whereDe(findFirst)).toMatchObject({ id: 'ses-gasto', companyId: EMPRESA, invoiceType: { in: ['income'] } });
  });

  it('las estadisticas cuentan solo los tipos visibles', async () => {
    await request(appCon(['compras:read'])).get(`/companies/${EMPRESA}/ocr/stats`).expect(200);
    for (const llamada of [...count.mock.calls, ...aggregate.mock.calls]) {
      expect((llamada[0] as Args).where.invoiceType).toEqual({ in: ['expense'] });
    }
    expect(count).toHaveBeenCalled();
  });
});
