/**
 * CAL-11 / AUTZB-05: /tax y las rutas heredadas de /reports respondian 400 con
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
jest.mock('../services/reports.service', () => ({
  reportsService: {
    obtenerMayor: jest.fn(),
    obtenerEvolucionMensual: jest.fn(),
    obtenerAnalisisPorCliente: jest.fn(),
  },
}));

import { taxDocumentsService } from '../services/tax-documents.service';
import { reportsService } from '../services/reports.service';
import { taxRoutes } from '../routes/tax.routes';
import { reportsRoutes } from '../routes/reports.routes';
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
  a.use('/companies/:companyId/reports', reportsRoutes);
  a.use(errorMiddleware);
  return a;
}

const falla = (fn: unknown, err: unknown) => (fn as jest.Mock).mockRejectedValue(err);

beforeEach(() => jest.resetAllMocks());

describe('CAL-11: /tax y /reports dejan los errores al middleware global', () => {
  const casosTax: Array<[string, unknown]> = [
    ['/tax/vat/books/issued?period=Q1-2026', taxDocumentsService.obtenerLibroIVAEmitidas],
    ['/tax/vat/books/received?period=Q1-2026', taxDocumentsService.obtenerLibroIVARecibidas],
    ['/tax/vat/summary?period=Q1-2026', taxDocumentsService.obtenerResumen303],
    ['/tax/retentions/summary?year=2026', taxDocumentsService.obtenerResumen190],
    ['/tax/export/modelo-303?period=Q1-2026&format=json', taxDocumentsService.exportarModelo303],
  ];
  const casosReports: Array<[string, unknown]> = [
    ['/reports/ledger?accountCode=570&from=2026-01-01&to=2026-03-31', reportsService.obtenerMayor],
    ['/reports/analytics/monthly?year=2026', reportsService.obtenerEvolucionMensual],
    ['/reports/analytics/by-customer?from=2026-01-01&to=2026-03-31', reportsService.obtenerAnalisisPorCliente],
  ];

  it.each([...casosTax, ...casosReports])('%s: un fallo imprevisto sale como 500 sin el texto interno', async (ruta, fn) => {
    falla(fn, new Error(INTERNO));
    const r = await request(app()).get(`/companies/${EMPRESA}${ruta}`);
    expect(r.status).toBe(500);
    expect(JSON.stringify(r.body)).not.toContain('detalle interno');
    expect(r.body.message).toBe('Error interno del servidor');
  });

  it.each([...casosTax, ...casosReports])('%s: un HttpError conserva su codigo y su mensaje', async (ruta, fn) => {
    falla(fn, new HttpError(400, 'Periodo no valido'));
    const r = await request(app()).get(`/companies/${EMPRESA}${ruta}`);
    expect(r.status).toBe(400);
    expect(r.body.message).toBe('Periodo no valido');
  });
});

describe('AUTZB-05: las rutas heredadas validan fechas, cuenta y año antes de consultar', () => {
  it.each([
    ['/reports/ledger?accountCode=570&from=xx&to=2026-03-31', reportsService.obtenerMayor],
    ['/reports/ledger?accountCode=570&from=2026-01-01&to=2026-02-30', reportsService.obtenerMayor],
    ['/reports/ledger?accountCode=57a&from=2026-01-01&to=2026-03-31', reportsService.obtenerMayor],
    ['/reports/analytics/monthly?year=abc', reportsService.obtenerEvolucionMensual],
    ['/reports/analytics/by-customer?from=2026-01-01&to=ayer', reportsService.obtenerAnalisisPorCliente],
    ['/tax/retentions/summary?year=20270', taxDocumentsService.obtenerResumen190],
  ])('%s responde 400 con texto propio y no consulta', async (ruta, fn) => {
    const r = await request(app()).get(`/companies/${EMPRESA}${ruta}`);
    expect(r.status).toBe(400);
    expect(typeof r.body.message).toBe('string');
    expect(fn as jest.Mock).not.toHaveBeenCalled();
  });
});
