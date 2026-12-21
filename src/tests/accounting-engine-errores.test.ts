// AUTZA-10: las rutas del motor contable devolvian el texto interno de cualquier
// error no previsto con un 400. Ahora: HttpError con su codigo y sus details;
// cualquier otro error, 500 con un texto generico y el detalle solo en el log.
// Se recorre el controlador REAL (sus catch envolvian el error en un 400 con
// err.message antes de llegar a responderError); solo se simula prisma.
import express from 'express';
import request from 'supertest';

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
const logError = jest.fn();
jest.mock('../config/logger', () => ({ logger: { error: (...a: unknown[]) => logError(...a), warn: jest.fn(), info: jest.fn(), debug: jest.fn() } }));

import { accountingEngineRoutes } from '../routes/accounting-engine.routes';

const app = express();
app.use(express.json());
app.use('/companies/:companyId/accounting', (req, _res, next) => {
  (req as unknown as { companyId: string }).companyId = 'E';
  next();
}, accountingEngineRoutes);

beforeEach(() => {
  fallo.mockReset();
  logError.mockReset();
});

const base = '/companies/E/accounting';
const rutas: Array<[string, () => request.Test]> = [
  ['contabilizar ingreso', () => request(app).post(`${base}/contabilizar/F1?tipo=INGRESO`)],
  ['contabilizar gasto', () => request(app).post(`${base}/contabilizar/F1?tipo=GASTO`)],
  ['listado sin paginar', () => request(app).get(`${base}/journal-entries`)],
  ['listado paginado', () => request(app).get(`${base}/journal-entries?page=1`)],
  ['detalle de asiento', () => request(app).get(`${base}/journal-entries/A1`)],
  ['aprobar asiento', () => request(app).post(`${base}/journal-entries/A1/approve`).send({})],
  ['ajustar linea', () => request(app).patch(`${base}/journal-entries/A1/lines/L1`).send({ debe: 1 })],
];

describe('errores de las rutas del motor contable (controlador real)', () => {
  it.each(rutas)('%s: un TypeError no previsto da 500 sin el detalle interno, y el detalle va al log', async (_n, pedir) => {
    fallo.mockRejectedValue(new TypeError('detalle interno de la tabla X'));
    const r = await pedir();
    expect(r.status).toBe(500);
    expect(JSON.stringify(r.body)).not.toContain('detalle interno');
    expect(r.body.error).toEqual(expect.any(String));
    expect(JSON.stringify(logError.mock.calls)).toContain('detalle interno de la tabla X');
  });

  it('un HttpError del controlador conserva su codigo y su mensaje', async () => {
    fallo.mockResolvedValue(null);
    const r = await request(app).get(`${base}/journal-entries/A1`);
    expect(r.status).toBe(404);
    expect(r.body.error).toBe('Asiento A1 no encontrado.');
  });
});
