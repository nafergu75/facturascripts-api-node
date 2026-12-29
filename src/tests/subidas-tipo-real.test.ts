/**
 * SEG-13: el archivo documental, los documentos de nóminas y los ficheros del
 * cierre aceptaban el tipo que declaraba el cliente (mimetype o extensión):
 * un HTML declarado como application/pdf se guardaba y se servía como tal.
 * Ahora se mira el contenido (bytes mágicos o texto plano sin '<' al inicio) y
 * el tipo y la extensión guardados salen de lo detectado.
 */
import express from 'express';
import request from 'supertest';

const mockCreados: Array<Record<string, unknown>> = [];
jest.mock('../config/database', () => {
  // D37: el documento y su rastro van en una transaccion; aqui la transaccion es el mismo cliente simulado.
  const prisma: Record<string, unknown> = {
    accountingClosure: { findFirst: jest.fn(async () => ({ id: 'cierre-1' })) },
    accountingClosureFile: {
      create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
        mockCreados.push(data);
        return { id: 'f1', ...data };
      }),
    },
    documentoArchivo: {
      findFirst: jest.fn(async () => null),
      findMany: jest.fn(async () => []),
      updateMany: jest.fn(async () => ({ count: 0 })),
      create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
        mockCreados.push(data);
        return { id: 'd1', createdAt: new Date(), ...data };
      }),
    },
    nomina: { findMany: jest.fn(async () => []) },
    auditLog: { create: jest.fn(async () => ({})) },
    $transaction: jest.fn(async (fn: (tx: unknown) => unknown) => fn(prisma)),
  };
  return { prisma };
});
const mockPut = jest.fn(async (key: string, _b: Buffer, _t?: string) => `storage/${key}`);
jest.mock('../utils/storage', () => ({
  putObject: (...a: unknown[]) => mockPut(...(a as [string, Buffer, string])),
  getObject: jest.fn(),
  deleteObject: jest.fn(),
}));

import { subirArchivoCierre } from '../services/accounting-closure.service';
import { subirDocumentoNominas } from '../services/nominas/documentos';
import archivoRoutes from '../routes/archivo.routes';
import { errorMiddleware } from '../middleware/error.middleware';
import { detectarTipo } from '../utils/archivo-subido';
import type { AuthUser } from '../types/express';

const PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n');
const HTML = Buffer.from('<html><script>alert(1)</script></html>');
const TIFF = Buffer.concat([Buffer.from([0x49, 0x49, 0x2a, 0x00]), Buffer.alloc(16)]);
const XLSX = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('....[Content_Types].xml....xl/workbook.xml....')]);
const CSV = Buffer.from('fecha;concepto;importe\n2026-01-01;Saldo inicial;1.234,56\n');
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

beforeEach(() => {
  mockCreados.length = 0;
  mockPut.mockClear();
});

describe('cierre contable: tipo por contenido', () => {
  it('un HTML declarado como PDF responde 400 y no se guarda', async () => {
    await expect(
      subirArchivoCierre('e1', 2025, { buffer: HTML, originalname: 'balance.pdf', mimetype: 'application/pdf' }, 'BALANCE_GENERAL'),
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(mockPut).not.toHaveBeenCalled();
  });

  it('un PDF real declarado como image/png se guarda como application/pdf', async () => {
    await subirArchivoCierre('e1', 2025, { buffer: PDF, originalname: 'balance.png', mimetype: 'image/png' }, 'BALANCE_GENERAL');
    expect(mockPut.mock.calls[0][2]).toBe('application/pdf');
    expect(mockCreados[0]).toMatchObject({ mimeType: 'application/pdf', tipoArchivo: 'PDF' });
  });

  it('un XLSX y un CSV legítimos se siguen aceptando', async () => {
    await subirArchivoCierre('e1', 2025, { buffer: XLSX, originalname: 'sumas.xlsx', mimetype: 'application/octet-stream' }, 'BALANCE_GENERAL');
    await subirArchivoCierre('e1', 2025, { buffer: CSV, originalname: 'mayor.csv', mimetype: 'text/csv' }, 'BALANCE_GENERAL');
    expect(mockCreados.map((c) => [c.mimeType, c.tipoArchivo])).toEqual([
      [XLSX_MIME, 'EXCEL'],
      ['text/plain', 'TXT'],
    ]);
  });
});

describe('documentos de nóminas: tipo por contenido', () => {
  it('un HTML declarado como PDF responde 400 y no se guarda', async () => {
    await expect(subirDocumentoNominas('e1', 2026, 1, { buffer: HTML, originalname: 'nomina.pdf', mimetype: 'application/pdf' })).rejects.toMatchObject({
      statusCode: 400,
    });
    expect(mockPut).not.toHaveBeenCalled();
  });

  it('un PDF real declarado como image/png se guarda como PDF, con extensión .pdf', async () => {
    await subirDocumentoNominas('e1', 2026, 1, { buffer: PDF, originalname: 'recibo.png', mimetype: 'image/png' });
    const [clave, , tipo] = mockPut.mock.calls[0];
    expect(tipo).toBe('application/pdf');
    expect(clave).toMatch(/\.pdf$/);
    expect(mockCreados[0]).toMatchObject({ archivoTipo: 'application/pdf' });
  });
});

describe('archivo documental: tipo por contenido', () => {
  const app = express();
  app.use('/companies/:companyId/archivo', (req, _res, next) => {
    req.user = { userId: 'u1', roles: ['admin'], rolesPorEmpresa: { e1: ['admin'] }, companies: ['e1'] } as AuthUser;
    req.companyId = 'e1';
    next();
  }, archivoRoutes);
  app.use(errorMiddleware);

  const subir = (buffer: Buffer, nombre: string, tipo: string) =>
    request(app)
      .post('/companies/e1/archivo')
      .field('tipo', 'gasto')
      .field('fecha', '2026-03-15')
      .field('numeroFactura', 'F1')
      .attach('archivo', buffer, { filename: nombre, contentType: tipo });

  it('un HTML declarado como PDF responde 400 y no se guarda', async () => {
    const r = await subir(HTML, 'factura.pdf', 'application/pdf');
    expect(r.status).toBe(400);
    expect(mockPut).not.toHaveBeenCalled();
  });

  it('un PDF real declarado como image/png se guarda como application/pdf', async () => {
    const r = await subir(PDF, 'factura.png', 'image/png');
    expect(r.status).toBe(201);
    expect(mockPut.mock.calls[0][2]).toBe('application/pdf');
    expect(mockPut.mock.calls[0][0]).toMatch(/\.pdf$/);
    expect(mockCreados[0]).toMatchObject({ archivoTipo: 'application/pdf' });
  });

  it('un TIFF, un XLSX y un texto plano legítimos se siguen aceptando', async () => {
    expect((await subir(TIFF, 'scan.tif', 'image/tiff')).status).toBe(201);
    expect((await subir(XLSX, 'libro.xlsx', XLSX_MIME)).status).toBe(201);
    expect((await subir(CSV, 'extracto.txt', 'text/plain')).status).toBe(201);
    expect(mockCreados.map((c) => c.archivoTipo)).toEqual(['image/tiff', XLSX_MIME, 'text/plain']);
  });

  it('un HTML declarado como texto plano responde 400', async () => {
    expect((await subir(HTML, 'notas.txt', 'text/plain')).status).toBe(400);
  });
});

describe('detector de tipo: %PDF dentro de un HTML', () => {
  const HTML_CON_PDF = Buffer.from('<html><!--%PDF--><script>alert(1)</script></html>');

  it('un HTML con «%PDF» en un comentario no se toma como PDF', () => {
    expect(detectarTipo(HTML_CON_PDF)).toBeNull();
    expect(detectarTipo(Buffer.from('  \ufeff<!DOCTYPE html>%PDF-1.4'))).toBeNull();
  });

  it('un PDF con algo de basura binaria delante se sigue aceptando', () => {
    expect(detectarTipo(Buffer.concat([Buffer.from([0x00, 0x01, 0x02, 0x0d, 0x0a]), PDF]))).toBe('application/pdf');
  });

  it('un JPEG o un PNG con «%PDF» en sus metadatos siguen siendo imagen', () => {
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe1]), Buffer.from('Exif..%PDF-1.4..')]);
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('tEXt%PDF-1.4')]);
    expect(detectarTipo(jpeg)).toBe('image/jpeg');
    expect(detectarTipo(png)).toBe('image/png');
  });

  it('el archivo documental rechaza el HTML con «%PDF» declarado como PDF', async () => {
    const app = express();
    app.use('/companies/:companyId/archivo', (req, _res, next) => {
      req.user = { userId: 'u1', roles: ['admin'], rolesPorEmpresa: { e1: ['admin'] }, companies: ['e1'] } as AuthUser;
      req.companyId = 'e1';
      next();
    }, archivoRoutes);
    app.use(errorMiddleware);
    const r = await request(app)
      .post('/companies/e1/archivo')
      .field('tipo', 'gasto')
      .field('fecha', '2026-03-15')
      .field('numeroFactura', 'F1')
      .attach('archivo', HTML_CON_PDF, { filename: 'factura.pdf', contentType: 'application/pdf' });
    expect(r.status).toBe(400);
    expect(mockPut).not.toHaveBeenCalled();
  });

  it('el cierre rechaza el HTML con «%PDF» declarado como PDF', async () => {
    await expect(
      subirArchivoCierre('e1', 2025, { buffer: HTML_CON_PDF, originalname: 'balance.pdf', mimetype: 'application/pdf' }, 'BALANCE_GENERAL'),
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(mockPut).not.toHaveBeenCalled();
  });
});
