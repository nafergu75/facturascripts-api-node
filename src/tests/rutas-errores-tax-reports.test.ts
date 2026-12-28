/**
 * CAL-11 / AUTZB-05: /tax y las rutas heredadas de /reports (ya retiradas) respondian 400 con
 * el mensaje interno de cualquier error (catch propio con err.message). Ahora
 * los errores pasan al middleware global: lo imprevisto sale como 500 generico
 * y un HttpError conserva su codigo y su texto.
 */
import express, { Express } from 'express';
import request from 'supertest';

jest.mock('../services/impuestosModulo.service', () => ({
  generarTxt303: jest.fn(),
  opcionesBorrador303DeQuery: jest.fn(() => ({})),
}));
jest.mock('../services/auditoria.service', () => ({ auditarDescarga: jest.fn(async () => undefined) }));

import { generarTxt303 } from '../services/impuestosModulo.service';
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
    ['/tax/export/modelo-303?period=Q1-2026&format=txt', generarTxt303],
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

describe('D21: el resumen simple del 303 esta retirado, queda solo el fichero oficial', () => {
  it.each(['&format=json', '', '&format=xml'])('period=Q1-2026%s: 400 que manda al fichero oficial', async (resto) => {
    const r = await request(app()).get(`/companies/${EMPRESA}/tax/export/modelo-303?period=Q1-2026${resto}`);
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(/fichero oficial.*format=txt/);
    expect(generarTxt303).not.toHaveBeenCalled();
  });

  it('format=txt sigue descargando el fichero oficial', async () => {
    (generarTxt303 as jest.Mock).mockResolvedValue({ nombre: '303_2026_1T.txt', contenido: '<T3030>' });
    const r = await request(app()).get(`/companies/${EMPRESA}/tax/export/modelo-303?period=Q1-2026&format=txt`);
    expect(r.status).toBe(200);
    expect(r.text).toBe('<T3030>');
    expect(generarTxt303).toHaveBeenCalledWith(EMPRESA, 2026, '1T', undefined);
  });

  it('el servicio ya no tiene el resumen que restaba todo el IVA soportado', () => {
    expect(taxDocumentsService).not.toHaveProperty('obtenerResumen303');
    expect(taxDocumentsService).not.toHaveProperty('exportarModelo303');
  });
});
