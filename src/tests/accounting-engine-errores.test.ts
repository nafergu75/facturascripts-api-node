// AUTZA-10: las rutas del motor contable devolvian el texto interno de cualquier
// error no previsto con un 400. Ahora: HttpError con su codigo y sus details;
// cualquier otro error, 500 con un texto generico y el detalle solo en el log.
import express from 'express';
import request from 'supertest';
import { unprocessable } from '../utils/http-errors';

const obtenerAsientoDetallado = jest.fn();
jest.mock('../controllers/accounting-engine.controller', () => ({
  accountingEngineController: { obtenerAsientoDetallado: (...a: unknown[]) => obtenerAsientoDetallado(...a) },
}));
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
  obtenerAsientoDetallado.mockReset();
  logError.mockReset();
});

describe('errores de las rutas del motor contable', () => {
  it('un Error no previsto da 500 sin el detalle interno, y el detalle va al log', async () => {
    obtenerAsientoDetallado.mockRejectedValue(new Error('detalle interno de la tabla X'));
    const r = await request(app).get('/companies/E/accounting/journal-entries/A1');
    expect(r.status).toBe(500);
    expect(JSON.stringify(r.body)).not.toContain('detalle interno');
    expect(r.body.error).toEqual(expect.any(String));
    expect(logError).toHaveBeenCalled();
    expect(JSON.stringify(logError.mock.calls)).toContain('detalle interno de la tabla X');
  });

  it('un HttpError conserva su codigo, su mensaje y sus details', async () => {
    obtenerAsientoDetallado.mockRejectedValue(unprocessable('El asiento no cuadra.', { motivo: 'descuadre' }));
    const r = await request(app).get('/companies/E/accounting/journal-entries/A1');
    expect(r.status).toBe(422);
    expect(r.body).toEqual({ error: 'El asiento no cuadra.', details: { motivo: 'descuadre' } });
  });
});
