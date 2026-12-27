/**
 * B8-CIE-22: los errores de /accounting/* tienen tambien la forma comun del
 * manejador global ({ message, statusCode, details }), sin perder `error`,
 * que es lo que ya leia la pantalla.
 */
import express from 'express';
import request from 'supertest';
import { Prisma } from '@prisma/client';

const fallo = jest.fn();
const prismaFalso = {
  company: { findUnique: (...a: unknown[]) => fallo(...a) },
  journalEntry: {
    findFirst: (...a: unknown[]) => fallo(...a),
    findMany: (...a: unknown[]) => fallo(...a),
    count: (...a: unknown[]) => fallo(...a),
  },
};
jest.mock('../config/database', () => ({ prisma: prismaFalso, default: prismaFalso }));
jest.mock('../middleware/auth.middleware', () => ({
  authMiddleware: (req: { user?: unknown }, _res: unknown, next: () => void) => {
    req.user = { userId: 'u', roles: ['admin'], companies: ['E'], rolesPorEmpresa: { E: ['admin'] } };
    next();
  },
}));
jest.mock('../config/logger', () => ({ logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() } }));

import { accountingEngineRoutes } from '../routes/accounting-engine.routes';

const app = express();
app.use(express.json());
app.use('/companies/:companyId/accounting', (req, _res, next) => {
  (req as unknown as { companyId: string }).companyId = 'E';
  next();
}, accountingEngineRoutes);

beforeEach(() => fallo.mockReset());

const base = '/companies/E/accounting';

describe('B8-CIE-22 forma de los errores del motor contable', () => {
  it('un HttpError trae message y statusCode además de error', async () => {
    fallo.mockResolvedValue(null);
    const r = await request(app).get(`${base}/journal-entries/A1`);
    expect(r.status).toBe(404);
    expect(r.body).toEqual({ error: 'Asiento A1 no encontrado.', message: 'Asiento A1 no encontrado.', statusCode: 404 });
  });

  it('un error no previsto (500) también, con el texto genérico', async () => {
    fallo.mockRejectedValue(new TypeError('detalle interno de la tabla X'));
    const r = await request(app).get(`${base}/journal-entries/A1`);
    expect(r.status).toBe(500);
    expect(r.body).toEqual({ error: 'Error interno del servidor', message: 'Error interno del servidor', statusCode: 500 });
  });

  it('un fallo de la base (503) conserva sus details junto a message y statusCode', async () => {
    fallo.mockRejectedValue(new Prisma.PrismaClientKnownRequestError('Timed out fetching a new connection from the connection pool', { code: 'P2024', clientVersion: 'x' }));
    const r = await request(app).get(`${base}/journal-entries/A1`);
    expect(r.status).toBe(503);
    expect(r.body.statusCode).toBe(503);
    expect(r.body.message).toBe(r.body.error);
    expect(r.body.details).toEqual(expect.objectContaining({ codigo: 'FALLO_BD' }));
  });
});
