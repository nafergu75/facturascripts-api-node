/**
 * SEG-07 (4): el cuerpo JSON y de formulario de una ruta normal no pasa de 1 MB.
 *
 * Antes cualquier ruta aceptaba 4,5 MB de JSON. Ahora solo las subidas e
 * importaciones (extractos, nominas, puesta en marcha, arranque, archivo,
 * cierres, diligencia, certificados...) conservan los 4,5 MB, y el lector de
 * facturas sus 20 MB para el archivo en base64. El exceso es un 413 en
 * castellano que dice el limite de la ruta.
 */
import express from 'express';
import request from 'supertest';
import { createApp, LIMITE_CUERPO } from '../app';
import archivoRoutes from '../routes/archivo.routes';
import { errorMiddleware } from '../middleware/error.middleware';
import { crearDocumentoArchivo } from '../services/documentoArchivo.service';
import type { AuthUser } from '../types/express';

jest.mock('../services/documentoArchivo.service', () => ({
  ...jest.requireActual('../services/documentoArchivo.service'),
  crearDocumentoArchivo: jest.fn(async () => ({ id: 'doc-1' })),
}));
jest.mock('../config/logger', () => ({ logger: { warn: jest.fn(), info: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

const EMPRESA = 'emp-seg07';
const MB = 1024 * 1024;
const json = (bytes: number) => JSON.stringify({ relleno: 'x'.repeat(bytes) });

describe('SEG-07 limite del cuerpo', () => {
  it('un JSON de 1,5 MB a una ruta normal da 413 con el limite de 1 MB', async () => {
    for (const ruta of ['proveedores', 'clientes', 'productos', 'accounting/journal-entries', 'ajustes-facturacion']) {
      const r = await request(createApp())
        .post(`/companies/${EMPRESA}/${ruta}`)
        .set('Content-Type', 'application/json')
        .send(json(1.5 * MB));
      expect([ruta, r.status]).toEqual([ruta, 413]);
      expect(r.body.message).toMatch(/demasiado grande.*1 MB/i);
    }
  });

  it('un formulario urlencoded de 1,5 MB a una ruta normal tambien da 413', async () => {
    const r = await request(createApp())
      .post(`/companies/${EMPRESA}/clientes`)
      .set('Content-Type', 'application/x-www-form-urlencoded')
      .send(`relleno=${'x'.repeat(1.5 * MB)}`);
    expect(r.status).toBe(413);
  });

  it('un JSON de 0,9 MB a una ruta normal pasa el parser (luego pide sesion)', async () => {
    const r = await request(createApp())
      .post(`/companies/${EMPRESA}/proveedores`)
      .set('Content-Type', 'application/json')
      .send(json(0.9 * MB));
    expect(r.status).toBe(401);
  });

  it('las rutas de subida e importacion conservan los 4,5 MB (3 MB no da 413)', async () => {
    const rutas = [
      `/companies/${EMPRESA}/treasury/bank-accounts/cta1/statements`,
      `/companies/${EMPRESA}/nominas/importar`,
      `/companies/${EMPRESA}/puesta-en-marcha/apertura`,
      `/companies/${EMPRESA}/arranque/2026/cargas/c1/confirmar`,
      `/companies/${EMPRESA}/archivo`,
      `/companies/${EMPRESA}/accounting/closures`,
      `/companies/${EMPRESA}/accounting/closures/2025/upload`,
      `/companies/${EMPRESA}/verifactu/certificado`,
      `/legalization-packages/p1/diligence`,
    ];
    for (const ruta of rutas) {
      const r = await request(createApp()).post(ruta).set('Content-Type', 'application/json').send(json(3 * MB));
      expect([ruta, r.status]).toEqual([ruta, 401]);
    }
  });

  it('una subida por encima de 4,5 MB sigue dando 413 tambien en su ruta', async () => {
    const r = await request(createApp())
      .post(`/companies/${EMPRESA}/treasury/bank-accounts/cta1/statements`)
      .set('Content-Type', 'application/json')
      .send(json(5 * MB));
    expect(r.status).toBe(413);
    expect(r.body.message).toMatch(/4,5 MB/);
  });

  it('una ruta parecida que no es de subida no hereda el limite grande', async () => {
    // /archivo-x y /productos (sin /importar) son rutas normales.
    for (const ruta of [`/companies/${EMPRESA}/archivo-x`, `/companies/${EMPRESA}/productos/familias`]) {
      const r = await request(createApp()).post(ruta).set('Content-Type', 'application/json').send(json(1.5 * MB));
      expect([ruta, r.status]).toEqual([ruta, 413]);
    }
  });

  it('un fichero multipart de 3 MB sigue llegando a su ruta de subida (el parser de 1 MB no lo toca)', async () => {
    // Mismo orden que createApp: parser general de 1 MB y despues la ruta con multer.
    const app = express();
    app.use(express.json({ limit: LIMITE_CUERPO }));
    app.use(express.urlencoded({ extended: true, limit: LIMITE_CUERPO }));
    app.use('/companies/:companyId', (req, _res, next) => {
      req.user = { userId: 'u1', roles: ['admin'], rolesPorEmpresa: { [EMPRESA]: ['admin'] }, companies: [EMPRESA] } as AuthUser;
      req.companyId = EMPRESA;
      next();
    });
    app.use('/companies/:companyId/archivo', archivoRoutes);
    app.use(errorMiddleware);
    const r = await request(app)
      .post(`/companies/${EMPRESA}/archivo`)
      .field('tipo', 'gasto')
      .field('fecha', '2026-03-01')
      .attach('archivo', Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(3 * MB, 0x20)]), 'grande.pdf');
    expect(r.status).toBe(201);
    expect(crearDocumentoArchivo).toHaveBeenCalledWith(EMPRESA, expect.objectContaining({ tipo: 'gasto', fecha: '2026-03-01' }));
  });
});
