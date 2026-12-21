/**
 * SEG-14: GET /companies/:companyId/auditoria. Solo el administrador de la
 * empresa (admin:empresa, o el admin global) consulta su auditoria, paginada
 * (take 1..100, skip >= 0), de la mas reciente a la mas antigua y sin el meta
 * (puede llevar datos personales). Nunca filas de otra empresa. BD real.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import { prisma } from '../config/database';
import auditoriaRoutes from '../routes/auditoria.routes';
import { companyScope } from '../middleware/companyScope.middleware';
import { errorMiddleware } from '../middleware/error.middleware';

const SUFIJO = Date.now();
const A = `seg14-aud-a-${SUFIJO}`;
const B = `seg14-aud-b-${SUFIJO}`;

/** Usuario con un rol en cada empresa indicada (como lo deja authMiddleware). */
function appCon(rolesPorEmpresa: Record<string, string[]>, esAdminGlobal = false) {
  const app = express();
  app.use((req, _res, next) => {
    req.user = {
      userId: 'u-test',
      roles: Object.values(rolesPorEmpresa).flat(),
      companies: Object.keys(rolesPorEmpresa),
      rolesPorEmpresa,
      esAdminGlobal,
    } as never;
    next();
  });
  const scoped = express.Router({ mergeParams: true });
  scoped.use(companyScope);
  scoped.use('/auditoria', auditoriaRoutes);
  app.use('/companies/:companyId', scoped);
  app.use(errorMiddleware);
  return app;
}

const admin = () => appCon({ [A]: ['admin'] });

beforeAll(async () => {
  for (const id of [A, B]) await prisma.company.create({ data: { id, name: id, fsBaseUrl: 'http://localhost:8080', fsApiKeyEnc: 'k' } });
  const base = Date.UTC(2026, 11, 1, 10, 0, 0);
  await prisma.auditLog.createMany({
    data: [
      ...Array.from({ length: 5 }, (_, i) => ({
        companyId: A,
        userId: 'u-a',
        action: `ACCION_${i}`,
        resourceType: 'PRUEBA',
        resourceId: `r${i}`,
        timestamp: new Date(base + i * 60_000),
        meta: { email: 'cliente@privado.es' },
        ip: '203.0.113.5',
        userAgent: 'navegador/1.0',
      })),
      { companyId: B, userId: 'u-b', action: 'DE_OTRA', resourceType: 'PRUEBA', timestamp: new Date(base) },
    ],
  });
});

afterAll(async () => {
  await prisma.auditLog.deleteMany({ where: { companyId: { in: [A, B] } } });
  await prisma.company.deleteMany({ where: { id: { in: [A, B] } } });
  await prisma.$disconnect();
});

describe('GET /companies/:companyId/auditoria', () => {
  it('el administrador ve la de su empresa, de la mas reciente a la mas antigua, sin el meta', async () => {
    const res = await request(admin()).get(`/companies/${A}/auditoria`);
    expect(res.status).toBe(200);
    const { filas, total, take, skip } = res.body.data;
    expect({ total, take, skip }).toEqual({ total: 5, take: 50, skip: 0 });
    expect(filas.map((f: { action: string }) => f.action)).toEqual(['ACCION_4', 'ACCION_3', 'ACCION_2', 'ACCION_1', 'ACCION_0']);
    expect(filas[0]).toEqual({
      id: expect.any(String),
      timestamp: new Date(Date.UTC(2026, 11, 1, 10, 4, 0)).toISOString(),
      userId: 'u-a',
      action: 'ACCION_4',
      resourceType: 'PRUEBA',
      resourceId: 'r4',
      ip: '203.0.113.5',
      userAgent: 'navegador/1.0',
    });
    expect(JSON.stringify(res.body)).not.toContain('cliente@privado.es');
    expect(JSON.stringify(res.body)).not.toContain('DE_OTRA');
  });

  it('pagina con take y skip', async () => {
    const res = await request(admin()).get(`/companies/${A}/auditoria?take=2&skip=1`);
    expect(res.status).toBe(200);
    expect(res.body.data.filas.map((f: { action: string }) => f.action)).toEqual(['ACCION_3', 'ACCION_2']);
    expect(res.body.data).toMatchObject({ total: 5, take: 2, skip: 1 });
  });

  it.each([['take=0'], ['take=101'], ['take=abc'], ['take=1.5'], ['skip=-1'], ['skip=x'], ['take=1&take=2']])('%s => 400', async (q) => {
    expect((await request(admin()).get(`/companies/${A}/auditoria?${q}`)).status).toBe(400);
  });

  it('take=100 es el tope admitido', async () => {
    const res = await request(admin()).get(`/companies/${A}/auditoria?take=100`);
    expect(res.status).toBe(200);
    expect(res.body.data.take).toBe(100);
  });

  it('el contable y el de solo lectura reciben un 403', async () => {
    expect((await request(appCon({ [A]: ['contable'] })).get(`/companies/${A}/auditoria`)).status).toBe(403);
    expect((await request(appCon({ [A]: ['solo_lectura'] })).get(`/companies/${A}/auditoria`)).status).toBe(403);
  });

  it('el administrador de otra empresa no la ve (403)', async () => {
    expect((await request(appCon({ [B]: ['admin'] })).get(`/companies/${A}/auditoria`)).status).toBe(403);
    expect((await request(appCon({ [B]: ['admin'], [A]: ['contable'] })).get(`/companies/${A}/auditoria`)).status).toBe(403);
  });

  it('el admin global la ve', async () => {
    const res = await request(appCon({}, true)).get(`/companies/${B}/auditoria`);
    expect(res.status).toBe(200);
    expect(res.body.data.filas.map((f: { action: string }) => f.action)).toEqual(['DE_OTRA']);
  });
});
