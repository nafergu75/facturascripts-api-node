// GET /companies/:id (AUTZA-09): el admin global entra aunque no sea miembro,
// como en companyScope, y la respuesta no lleva fsBaseUrl (dato heredado de
// FacturaScripts que el frontend no usa). Las altas, ediciones y bajas van por
// /admin/empresas: aqui no quedan rutas que solo devolvian 501. Sin BD.
jest.mock('../config/database', () => ({
  prisma: {
    company: { findUnique: jest.fn() },
    membership: { findMany: jest.fn(async () => []) },
  },
}));

import express, { NextFunction, Request, Response } from 'express';
import request from 'supertest';
import companiesRoutes from '../routes/companies.routes';
import { prisma } from '../config/database';
import { HttpError } from '../utils/http-errors';
import type { AuthUser } from '../types/express';

const bd = prisma as unknown as { company: { findUnique: jest.Mock } };

function appCon(usuario: AuthUser) {
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    req.user = usuario;
    next();
  });
  app.use('/companies', companiesRoutes);
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    res.status(err instanceof HttpError ? err.statusCode : 500).json({ error: (err as Error).message });
  });
  return app;
}

const ADMIN: AuthUser = { userId: 'admin', roles: [], companies: [], esAdminGlobal: true };
const NORMAL: AuthUser = { userId: 'u1', roles: [], companies: ['MIA'] };

beforeEach(() => {
  // Como Prisma con un select sin fsBaseUrl: devuelve solo lo pedido.
  bd.company.findUnique.mockImplementation(async ({ where, select }: { where: { id: string }; select?: Record<string, boolean> }) => {
    const fila: Record<string, unknown> = { id: where.id, name: 'Empresa', fsBaseUrl: 'http://fs.antiguo', isActive: true };
    if (!select) return fila;
    return Object.fromEntries(Object.keys(select).filter((k) => select[k]).map((k) => [k, fila[k]]));
  });
});

describe('GET /companies/:id', () => {
  it('admin global no miembro: 200 y sin fsBaseUrl', async () => {
    const r = await request(appCon(ADMIN)).get('/companies/OTRA');
    expect(r.status).toBe(200);
    const datos = r.body.data ?? r.body;
    expect(datos.id).toBe('OTRA');
    expect(datos).not.toHaveProperty('fsBaseUrl');
  });

  it('miembro: 200 y sin fsBaseUrl', async () => {
    const r = await request(appCon(NORMAL)).get('/companies/MIA');
    expect(r.status).toBe(200);
    expect(r.body.data ?? r.body).not.toHaveProperty('fsBaseUrl');
  });

  it('usuario normal no miembro: 403', async () => {
    const r = await request(appCon(NORMAL)).get('/companies/OTRA');
    expect(r.status).toBe(403);
    expect(bd.company.findUnique).not.toHaveBeenCalled();
  });

  it('admin global con una empresa que no existe: 404', async () => {
    bd.company.findUnique.mockResolvedValueOnce(null);
    const r = await request(appCon(ADMIN)).get('/companies/NO-EXISTE');
    expect(r.status).toBe(404);
  });
});

describe('sin rutas 501 de alta, edicion y baja', () => {
  it.each([
    ['post', '/companies'],
    ['put', '/companies/MIA'],
    ['delete', '/companies/MIA'],
  ] as const)('%s %s ya no responde 501', async (metodo, ruta) => {
    const r = await request(appCon(ADMIN))[metodo](ruta);
    expect(r.status).not.toBe(501);
  });
});
