/**
 * Bloque 7, C1 — archivo de cierres (PR 21): la ruta interna de cada documento
 * (`storagePath`: donde esta guardado el fichero) no sale en ninguna lectura. La subida
 * y la lista general ya tenian prueba; aqui, las otras dos: el archivo de un ejercicio
 * (GET /:ejercicio) y sus documentos (GET /:ejercicio/files).
 *
 * Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { randomBytes } from 'crypto';
import express from 'express';
import request from 'supertest';
import { prisma } from '../config/database';
import { errorMiddleware } from '../middleware/error.middleware';
import closuresRoutes from '../routes/accounting-closure.routes';
import { borrarEmpresas } from './b7-c1-limpieza';

const E = `b7c1-cierres-${Date.now()}-${randomBytes(3).toString('hex')}`;
const ruta = `/companies/${E}/accounting/closures`;
const RUTA_INTERNA = `accounting-closures/${E}/2022/secreto-interno-Memoria_2022.pdf`;
let archivoId = '';

const app = express();
app.use(express.json());
app.use('/companies/:companyId', (req, _res, next) => {
  req.user = { userId: 'u-contable', roles: ['contable'], rolesPorEmpresa: { [E]: ['contable'] } } as never;
  req.companyId = req.params.companyId;
  next();
});
app.use('/companies/:companyId/accounting/closures', closuresRoutes);
app.use(errorMiddleware);

beforeAll(async () => {
  await prisma.company.create({ data: { id: E, name: 'Archivo Cierres C1 SL', fsBaseUrl: 'http://localhost:8080', fsApiKeyEnc: 'k' } });
  const cierre = await prisma.accountingClosure.create({ data: { companyId: E, ejercicio: 2022 } });
  // El documento, directo en la base (sin subir ningun fichero): lo que importa es lo que se devuelve al leerlo.
  archivoId = (
    await prisma.accountingClosureFile.create({
      data: { closureId: cierre.id, companyId: E, ejercicio: 2022, nombre: 'Memoria_2022.pdf', tipoArchivo: 'PDF', mimeType: 'application/pdf', fileSize: 1234, storagePath: RUTA_INTERNA, tipoContenido: 'MEMORIA', uploadedBy: 'u-contable' },
    })
  ).id;
});

afterAll(async () => {
  await borrarEmpresas([E]);
}, 60_000);

describe('la ruta interna de un documento del archivo de cierres no sale al leerlo', () => {
  it('GET /:ejercicio trae el documento con sus datos, sin storagePath', async () => {
    const res = await request(app).get(`${ruta}/2022`);
    expect(res.status).toBe(200);
    const texto = JSON.stringify(res.body);
    // El documento sale (si no saliera, lo de abajo no probaria nada).
    expect(texto).toContain(archivoId);
    expect(texto).toContain('"nombre":"Memoria_2022.pdf"');
    expect(texto).toContain('"tipoContenido":"MEMORIA"');
    expect(texto).not.toContain('storagePath');
    expect(texto).not.toContain('secreto-interno');
  });

  it('GET /:ejercicio/files lista el documento, sin storagePath', async () => {
    const res = await request(app).get(`${ruta}/2022/files`);
    expect(res.status).toBe(200);
    const texto = JSON.stringify(res.body);
    expect(texto).toContain(archivoId);
    expect(texto).toContain('"fileSize":1234');
    expect(texto).toContain('"uploadedBy":"u-contable"');
    expect(texto).not.toContain('storagePath');
    expect(texto).not.toContain('secreto-interno');
  });
});
