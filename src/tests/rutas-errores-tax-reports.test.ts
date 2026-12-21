/**
 * CAL-11 / AUTZB-05: /tax y las rutas heredadas de /reports (ya retiradas) respondian 400 con
 * el mensaje interno de cualquier error (catch propio con err.message). Ahora
 * los errores pasan al middleware global: lo imprevisto sale como 500 generico
 * y un HttpError conserva su codigo y su texto.
 */
import express, { Express } from 'express';
import request from 'supertest';

jest.mock('../services/tax-documents.service', () => ({
  taxDocumentsService: {
    obtenerLibroIVAEmitidas: jest.fn(),
    obtenerLibroIVARecibidas: jest.fn(),
    obtenerResumen303: jest.fn(),
    obtenerResumen190: jest.fn(),
    exportarModelo303: jest.fn(),
  },
}));

import { taxDocumentsService } from '../services/tax-documents.service';
import { taxRoutes } from '../routes/tax.routes';
import { errorMiddleware } from '../middleware/error.middleware';
import { HttpError } from '../utils/http-errors';
import type { AuthUser } from '../types/express';

const EMPRESA = 'emp-cal11';
const INTERNO = 'detalle interno SQL: tabla Invoice columna x';

function app(): Express {
  const a = express();
  a.use('/companies/:companyId', (req, _res, next) => {
    req.user = { userId: 'u1', roles: ['admin'], rolesPorEmpresa: { [EMPRESA]: ['admin'] }, companies: [EMPRESA] } as AuthUser;
    req.companyId = EMPRESA;
    next();
  });
  a.use('/companies/:companyId/tax', taxRoutes);
  a.use(errorMiddleware);
  return a;
}

const falla = (fn: unknown, err: unknown) => (fn as jest.Mock).mockRejectedValue(err);

beforeEach(() => jest.resetAllMocks());

describe('CAL-11: /tax deja los errores al middleware global', () => {
  const casosTax: Array<[string, unknown]> = [
    ['/tax/vat/books/issued?period=Q1-2026', taxDocumentsService.obtenerLibroIVAEmitidas],
    ['/tax/vat/books/received?period=Q1-2026', taxDocumentsService.obtenerLibroIVARecibidas],
    ['/tax/vat/summary?period=Q1-2026', taxDocumentsService.obtenerResumen303],
    ['/tax/retentions/summary?year=2026', taxDocumentsService.obtenerResumen190],
    ['/tax/export/modelo-303?period=Q1-2026&format=json', taxDocumentsService.exportarModelo303],
  ];

  it.each(casosTax)('%s: un fallo imprevisto sale como 500 sin el texto interno', async (ruta, fn) => {
    falla(fn, new Error(INTERNO));
    const r = await request(app()).get(`/companies/${EMPRESA}${ruta}`);
    expect(r.status).toBe(500);
    expect(JSON.stringify(r.body)).not.toContain('detalle interno');
    expect(r.body.message).toBe('Error interno del servidor');
  });

  it.each(casosTax)('%s: un HttpError conserva su codigo y su mensaje', async (ruta, fn) => {
    falla(fn, new HttpError(400, 'Periodo no valido'));
    const r = await request(app()).get(`/companies/${EMPRESA}${ruta}`);
    expect(r.status).toBe(400);
    expect(r.body.message).toBe('Periodo no valido');
  });
});

describe('AUTZB-05: las rutas heredadas validan fechas, cuenta y año antes de consultar', () => {
  it.each([
    ['/tax/retentions/summary?year=20270', taxDocumentsService.obtenerResumen190],
  ])('%s responde 400 con texto propio y no consulta', async (ruta, fn) => {
    const r = await request(app()).get(`/companies/${EMPRESA}${ruta}`);
    expect(r.status).toBe(400);
    expect(typeof r.body.message).toBe('string');
    expect(fn as jest.Mock).not.toHaveBeenCalled();
  });
});
