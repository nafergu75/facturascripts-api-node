/**
 * CFG-14: limites de subida que Vercel no deja alcanzar.
 *
 * Vercel corta cualquier peticion de mas de ~4,5 MB antes de que llegue a la
 * API. Las rutas anunciaban 10, 15 o 50 MB y, al pasarse de su limite, multer
 * acababa en un 500 «Error interno del servidor». Ahora los ficheros sueltos
 * tienen 4 MB como mucho y el exceso es un 413 con el motivo en castellano. El
 * JSON general baja a 4,5 MB (1 MB desde SEG-07, salvo las subidas); el lector
 * de facturas conserva su limite para el archivo en base64.
 */
import { readFileSync } from 'fs';
import path from 'path';
import express, { Express, Router } from 'express';
import request from 'supertest';
import { errorMiddleware } from '../middleware/error.middleware';
import { createApp } from '../app';
import type { AuthUser } from '../types/express';

jest.mock('../config/logger', () => ({ logger: { warn: jest.fn(), info: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

const EMPRESA = 'emp-limites';
const MB = 1024 * 1024;
const fichero = (bytes: number) => Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(bytes, 0x20)]);

function appCon(montaje: string, router: Router): Express {
  const app = express();
  app.use(express.json());
  app.use('/companies/:companyId', (req, _res, next) => {
    req.user = { userId: 'u1', roles: ['admin'], rolesPorEmpresa: { [EMPRESA]: ['admin'] }, companies: [EMPRESA] } as AuthUser;
    req.companyId = EMPRESA;
    next();
  });
  app.use(`/companies/:companyId${montaje}`, router);
  app.use(errorMiddleware);
  return app;
}

/* eslint-disable @typescript-eslint/no-var-requires */
const RUTAS: Array<[string, string, string, string]> = [
  // [router, montaje, ruta, campo]
  ['archivo.routes', '/archivo', '/', 'archivo'],
  ['invoice-extractor.routes', '/invoice-extractor', '/extract', 'archivo'],
  ['income-reader.routes', '/income-reader', '/web-upload', 'archivo'],
  ['ingresos-extractor.routes', '/ingresos-extractor', '/extraer-ia', 'archivo'],
  ['arranque.routes', '/arranque', '/2026/cargas', 'archivos'],
  ['puestaEnMarcha.routes', '/puesta-en-marcha', '/apertura/vista-previa', 'archivo'],
];

describe('CFG-14 subidas de ficheros', () => {
  it.each(RUTAS)('%s: un fichero de 4,2 MB da 413 con el motivo en castellano', async (mod, montaje, ruta, campo) => {
    const router = require(`../routes/${mod}`).default as Router;
    const nombre = mod === 'arranque.routes' || mod === 'puestaEnMarcha.routes' ? 'grande.xlsx' : 'grande.pdf';
    const r = await request(appCon(montaje, router))
      .post(`/companies/${EMPRESA}${montaje}${ruta}`)
      .attach(campo, fichero(4.2 * MB), nombre);
    expect(r.status).toBe(413);
    expect(r.body.message).toMatch(/4 MB/);
  });

  it('registroMercantil (diligencia) y los demas no declaran mas de 4 MB por fichero', () => {
    const excesos: string[] = [];
    for (const f of ['registroMercantil', 'archivo', 'income-reader', 'ingresos-extractor', 'invoice-extractor', 'arranque', 'puestaEnMarcha']) {
      const texto = readFileSync(path.join(__dirname, '..', 'routes', `${f}.routes.ts`), 'utf8');
      for (const m of texto.matchAll(/fileSize:\s*(\d+)\s*\*\s*1024\s*\*\s*1024/g)) {
        if (Number(m[1]) > 4) excesos.push(`${f}: ${m[1]} MB`);
      }
    }
    expect(excesos).toEqual([]);
  });
});

describe('CFG-14 cuerpo JSON', () => {
  const json = (bytes: number) => JSON.stringify({ relleno: 'x'.repeat(bytes) });

  it('un JSON de 5 MB a una ruta normal da 413 con el motivo en castellano', async () => {
    const r = await request(createApp())
      .post(`/companies/${EMPRESA}/facturas`)
      .set('Content-Type', 'application/json')
      .send(json(5 * MB));
    expect(r.status).toBe(413);
    expect(r.body.message).toMatch(/demasiado grande/i);
  });

  it('un JSON de 3 MB a una ruta normal ya no pasa: el limite general es 1 MB (SEG-07)', async () => {
    const r = await request(createApp())
      .post(`/companies/${EMPRESA}/facturas`)
      .set('Content-Type', 'application/json')
      .send(json(3 * MB));
    expect(r.status).toBe(413);
  });

  it('un JSON de 3 MB a una ruta de subida sigue pasando el parser (luego pide sesion)', async () => {
    const r = await request(createApp())
      .post(`/companies/${EMPRESA}/treasury/bank-accounts/cta1/statements`)
      .set('Content-Type', 'application/json')
      .send(json(3 * MB));
    expect(r.status).toBe(401);
  });

  it('el lector de facturas conserva su limite para el archivo en base64 (6 MB no da 413)', async () => {
    for (const lector of ['gastos-extractor/extraer-ia', 'ingresos-extractor/extraer-ia', 'invoice-extractor/extract', 'income-reader/web-upload']) {
      const r = await request(createApp())
        .post(`/companies/${EMPRESA}/${lector}`)
        .set('Content-Type', 'application/json')
        .send(json(6 * MB));
      expect([lector, r.status]).toEqual([lector, 401]);
    }
  });
});
