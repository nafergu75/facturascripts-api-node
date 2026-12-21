/**
 * ARI-19: las descargas de informes contables (PDF y Excel) y de ficheros y
 * documentos de modelos de la AEAT dejan una fila en la auditoría, con el
 * usuario, la empresa y lo que se descargó. La consulta en pantalla (JSON) no.
 *
 * Los ficheros AEAT se simulan (spyOn): aquí solo importa que la descarga
 * quede registrada. Necesita MySQL (tabla AuditLog).
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, jest } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import { prisma } from '../config/database';
import { informesContablesRoutes } from '../routes/informesContables.routes';
import borradoresAeatRoutes from '../routes/borradores-aeat.routes';
import impuestosModuloRoutes from '../routes/impuestosModulo.routes';
import { taxRoutes } from '../routes/tax.routes';
import { errorMiddleware } from '../middleware/error.middleware';
import * as taxModels from '../services/tax-models.service';
import * as borrador349 from '../services/borradoresAeat/borrador349.service';
import * as borradoresAeat from '../services/borradoresAeat.service';
import * as impuestosModulo from '../services/impuestosModulo.service';

const E = `audit-desc-${Date.now()}`;
const U = `u-${E}`;

function app() {
  const a = express();
  a.use((req, _res, next) => {
    req.user = {
      userId: U,
      email: 'u@test.local',
      roles: ['x'],
      companies: [E],
      rolesPorEmpresa: { [E]: ['x'] },
      permisosPorEmpresa: { [E]: ['contabilidad:read', 'impuestos:read'] },
    } as never;
    req.companyId = E;
    next();
  });
  a.use('/informes-contables', informesContablesRoutes);
  a.use('/tax-models', borradoresAeatRoutes);
  a.use('/impuestos', impuestosModuloRoutes);
  a.use('/companies/:companyId/tax', taxRoutes);
  a.use(errorMiddleware);
  return a;
}

const filas = (action: string) => prisma.auditLog.findMany({ where: { companyId: E, action } });

beforeAll(async () => {
  await prisma.company.create({ data: { id: E, name: 'Auditoría Descargas SL', fsBaseUrl: 'http://localhost', fsApiKeyEnc: 'k' } });
});

afterEach(async () => {
  jest.restoreAllMocks();
  await prisma.auditLog.deleteMany({ where: { companyId: E } });
});

afterAll(async () => {
  await prisma.auditLog.deleteMany({ where: { companyId: E } });
  await prisma.company.deleteMany({ where: { id: E } });
});

describe('ARI-19: auditoría de descargas', () => {
  it('el balance en PDF y en Excel deja una fila cada uno; en JSON no', async () => {
    const a = app();
    expect((await request(a).get('/informes-contables/balance?ejercicio=2026')).status).toBe(200);
    expect(await filas('DOWNLOAD_INFORME_CONTABLE')).toHaveLength(0);

    expect((await request(a).get('/informes-contables/balance?ejercicio=2026&formato=pdf')).status).toBe(200);
    expect((await request(a).get('/informes-contables/balance?ejercicio=2026&formato=xlsx')).status).toBe(200);
    const r = await filas('DOWNLOAD_INFORME_CONTABLE');
    expect(r).toHaveLength(2);
    expect(r[0]).toMatchObject({ userId: U, companyId: E, resourceType: 'INFORME_CONTABLE', resourceId: 'balance_situacion_2026-12-31' });
    expect(r.map((x) => (x.meta as { formato: string }).formato).sort()).toEqual(['pdf', 'xlsx']);
  });

  it('el fichero del 111 de /tax-models deja su fila con modelo, ejercicio y periodo', async () => {
    jest.spyOn(taxModels, 'ficheroRetenciones').mockResolvedValue({ nombre: '111_2026_1T.txt', contenido: 'X' } as never);
    const res = await request(app()).get('/tax-models/111/fichero?ejercicio=2026&periodo=1T');
    expect(res.status).toBe(200);
    const r = await filas('DOWNLOAD_MODELO_AEAT');
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ userId: U, resourceType: 'MODELO_AEAT', resourceId: '111_2026_1T.txt' });
    expect(r[0].meta).toMatchObject({ modelo: '111', ejercicio: 2026, periodo: '1T' });
  });

  it('el fichero del 349 deja su fila', async () => {
    jest.spyOn(borrador349, 'ficheroModelo349').mockResolvedValue({ nombre: '349.txt', contenido: 'X' } as never);
    expect((await request(app()).get('/tax-models/349/fichero?ejercicio=2026&periodo=1T')).status).toBe(200);
    expect((await filas('DOWNLOAD_MODELO_AEAT'))[0].meta).toMatchObject({ modelo: '349', ejercicio: 2026, periodo: '1T' });
  });

  it('el fichero del 347 de /impuestos/borradores deja su fila', async () => {
    jest.spyOn(borradoresAeat, 'fichero347').mockResolvedValue({ nombre: '347.txt', contenido: 'X' } as never);
    expect((await request(app()).get('/impuestos/borradores/347/fichero?ejercicio=2026')).status).toBe(200);
    expect((await filas('DOWNLOAD_MODELO_AEAT'))[0].meta).toMatchObject({ modelo: '347', ejercicio: 2026 });
  });

  it('el TXT y el PDF de un modelo de /impuestos/modelos dejan su fila', async () => {
    jest.spyOn(impuestosModulo, 'generarTxtModelo').mockResolvedValue({ nombre: '303.txt', contenido: 'X' } as never);
    jest.spyOn(impuestosModulo, 'generarPdfModelo').mockResolvedValue({ nombre: '303.pdf', contenido: Buffer.from('%PDF') } as never);
    expect((await request(app()).get('/impuestos/modelos/m1/txt')).status).toBe(200);
    expect((await request(app()).get('/impuestos/modelos/m1/pdf')).status).toBe(200);
    const r = await filas('DOWNLOAD_MODELO_AEAT');
    expect(r.map((x) => x.resourceId).sort()).toEqual(['303.pdf', '303.txt']);
    expect(r.every((x) => (x.meta as { modeloId: string }).modeloId === 'm1')).toBe(true);
  });

  it('el TXT oficial del 303 de /tax/export/modelo-303 deja su fila', async () => {
    jest.spyOn(impuestosModulo, 'generarTxt303').mockResolvedValue({ nombre: '303_2026_1T.txt', contenido: 'X' } as never);
    expect((await request(app()).get(`/companies/${E}/tax/export/modelo-303?period=Q1-2026&format=txt`)).status).toBe(200);
    const r = await filas('DOWNLOAD_MODELO_AEAT');
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ userId: U, resourceType: 'MODELO_AEAT', resourceId: '303_2026_1T.txt' });
    expect(r[0].meta).toMatchObject({ modelo: '303', ejercicio: 2026, periodo: '1T' });
  });
});
