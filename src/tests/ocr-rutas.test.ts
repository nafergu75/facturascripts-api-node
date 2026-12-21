/**
 * SEG-12: ruta antigua de OCR con iLovePDF (/companies/:companyId/ocr/...).
 *
 * Antes: aceptaba hasta 150 MB a disco, filtraba solo por la extension .pdf
 * (el contenido se miraba despues de crear la sesion), creaba la carpeta
 * temporal al cargar el modulo, /ocr/status no pedia permiso, la respuesta
 * devolvia ocrPdfPath (ruta interna del servidor) y el log guardaba el nombre
 * original del fichero.
 */
import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs';
import express, { Express } from 'express';
import request from 'supertest';

const DIR = path.join(os.tmpdir(), `ocr-rutas-${process.pid}-${Date.now()}`, 'uploads');
process.env.TEMP_UPLOAD_DIR = DIR;

jest.mock('../services/ocr-persistence.service', () => ({
  __esModule: true,
  default: {
    createSession: jest.fn(async () => ({ id: 'ses-1' })),
    markSessionFailed: jest.fn(async () => undefined),
    updateSession: jest.fn(async () => undefined),
    markSessionCompleted: jest.fn(async () => undefined),
    createDocument: jest.fn(async () => ({ id: 'doc-1' })),
    getOCRStats: jest.fn(async () => ({ total: 0 })),
    getSessionHistory: jest.fn(async () => []),
  },
}));
jest.mock('../services/ilovepdf.service', () => ({
  __esModule: true,
  default: {
    ocrInvoicePdf: jest.fn(async () => ({ ocrPdfPath: '/tmp/ocr/processed/interno_ocr.pdf', fileSize: 10, pages: 1 })),
    getAccountInfo: jest.fn(async () => ({})),
  },
}));
jest.mock('../utils/pdfTextExtractor', () => ({
  validatePdfFile: jest.fn(async () => ({ isValid: true, pages: 1 })),
  extractTextFromPdf: jest.fn(async () => ({ text: 'texto', pages: 1, cleanCharCount: 5 })),
}));

import OCRPersistenceService from '../services/ocr-persistence.service';
import ILovePDFConfig from '../config/ilovepdf.config';
import { logger } from '../config/logger';
import { errorMiddleware } from '../middleware/error.middleware';
import type { AuthUser } from '../types/express';

// Se carga despues de fijar TEMP_UPLOAD_DIR y los mocks.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const ocrRoutes = require('../routes/ocr.routes').default;

const EMPRESA = 'emp-ocr';
function appCon(roles: string[]): Express {
  const app = express();
  app.use(express.json());
  app.use('/companies/:companyId', (req, _res, next) => {
    req.user = { userId: 'u1', roles, rolesPorEmpresa: { [EMPRESA]: roles }, companies: [EMPRESA] } as AuthUser;
    req.companyId = EMPRESA;
    next();
  }, ocrRoutes);
  app.use(errorMiddleware);
  return app;
}

afterAll(() => fs.rmSync(path.dirname(DIR), { recursive: true, force: true }));
beforeEach(() => jest.clearAllMocks());

describe('OCR iLovePDF: subida y estado', () => {
  it('cargar el modulo no crea la carpeta temporal', () => {
    expect(fs.existsSync(DIR)).toBe(false);
  });

  it('un .pdf cuyo contenido es texto plano responde 400 sin crear sesion', async () => {
    const r = await request(appCon(['admin']))
      .post(`/companies/${EMPRESA}/ocr/invoices`)
      .attach('file', Buffer.from('esto no es un pdf'), 'factura.pdf');
    expect(r.status).toBe(400);
    expect(OCRPersistenceService.createSession).not.toHaveBeenCalled();
    expect(fs.readdirSync(DIR)).toEqual([]); // no se queda en disco
  });

  it('un PDF de mas de 15 MB se rechaza', async () => {
    const grande = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(15 * 1024 * 1024 + 10, 0x20)]);
    const r = await request(appCon(['admin'])).post(`/companies/${EMPRESA}/ocr/invoices`).attach('file', grande, 'grande.pdf');
    expect(r.status).toBe(413);
    expect(OCRPersistenceService.createSession).not.toHaveBeenCalled();
  });

  it('la respuesta de exito no lleva ocrPdfPath y el log no guarda el nombre original', async () => {
    const info = jest.spyOn(logger, 'info');
    const r = await request(appCon(['admin']))
      .post(`/companies/${EMPRESA}/ocr/invoices`)
      .attach('file', Buffer.from('%PDF-1.4\n%%EOF\n'), 'Nomina-Juan-Perez.pdf');
    expect(r.status).toBe(200);
    expect(r.body.data).not.toHaveProperty('ocrPdfPath');
    expect(JSON.stringify(r.body)).not.toContain('/tmp/ocr');
    expect(r.body.data).toMatchObject({ sessionId: 'ses-1', documentId: 'doc-1' });
    expect(JSON.stringify(info.mock.calls)).not.toContain('Juan-Perez');
    info.mockRestore();
  });

  it('/ocr/status sin permiso de compras o ventas responde 403', async () => {
    jest.spyOn(ILovePDFConfig, 'validate').mockImplementation(() => undefined);
    const sin = await request(appCon([])).get(`/companies/${EMPRESA}/ocr/status`);
    expect(sin.status).toBe(403);
    const con = await request(appCon(['admin'])).get(`/companies/${EMPRESA}/ocr/status`);
    expect(con.status).toBe(200);
  });

  it('AUTZB-04: /ocr/status no devuelve la cuenta de iLovePDF ni el disco del servidor', async () => {
    jest.spyOn(ILovePDFConfig, 'validate').mockImplementation(() => undefined);
    const r = await request(appCon(['admin'])).get(`/companies/${EMPRESA}/ocr/status`);
    expect(r.status).toBe(200);
    expect(r.body.data).not.toHaveProperty('account');
    expect(r.body.data).not.toHaveProperty('diskUsage');
  });

  it('AUTZB-04: /ocr/status con solo ventas:read no cuenta ni lista las de gasto, y limit va con tope', async () => {
    jest.spyOn(ILovePDFConfig, 'validate').mockImplementation(() => undefined);
    const app = express();
    app.use('/companies/:companyId', (req, _res, next) => {
      req.user = { userId: 'u1', roles: [], permisosPorEmpresa: { [EMPRESA]: ['ventas:read'] }, companies: [EMPRESA] } as AuthUser;
      req.companyId = EMPRESA;
      next();
    }, ocrRoutes);
    app.use(errorMiddleware);

    const r = await request(app).get(`/companies/${EMPRESA}/ocr/status?limit=100000`);
    expect(r.status).toBe(200);
    expect(OCRPersistenceService.getOCRStats).toHaveBeenCalledWith(EMPRESA, undefined, ['income']);
    const opciones = (OCRPersistenceService.getSessionHistory as jest.Mock).mock.calls[0][1];
    expect(opciones.invoiceTypes).toEqual(['income']);
    expect(opciones.limit).toBeLessThanOrEqual(50);
  });
});
