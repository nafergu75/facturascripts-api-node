/**
 * SEG-14: la auditoria guarda la IP y el User-Agent de la peticion, un fallo
 * al escribirla va a logger.error (sin datos personales) en vez de quedarse en
 * una lista en memoria que se pierde, y la tabla tiene indice por empresa y
 * fecha. Necesita MySQL (tabla AuditLog).
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, jest } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import { prisma } from '../config/database';
import { logger } from '../config/logger';
import { contextoPeticion, MAX_USER_AGENT } from '../config/contextoPeticion';
import { registrarAuditoria, listarAuditoria } from '../services/auditoria.service';
import { asyncHandler } from '../utils/async-handler';

const E = `seg14-ip-${Date.now()}`;

const auditar = (action: string, meta?: Record<string, unknown>) =>
  registrarAuditoria({ userId: 'u-seg14', companyId: E, action, resourceType: 'PRUEBA', meta });

function app(conMiddleware: boolean) {
  const a = express();
  a.set('trust proxy', 1);
  if (conMiddleware) a.use(contextoPeticion);
  a.post(
    '/auditar',
    asyncHandler(async (_req, res) => {
      await auditar('PRUEBA_IP');
      res.json({ ok: true });
    }),
  );
  return a;
}

const fila = (action: string) => prisma.auditLog.findFirstOrThrow({ where: { companyId: E, action } });

beforeAll(async () => {
  await prisma.auditLog.deleteMany({ where: { companyId: E } });
});

afterEach(async () => {
  jest.restoreAllMocks();
  await prisma.auditLog.deleteMany({ where: { companyId: E } });
});

afterAll(async () => {
  await prisma.auditLog.deleteMany({ where: { companyId: E } });
  await prisma.$disconnect();
});

describe('SEG-14: IP y User-Agent', () => {
  it('se guardan los de la peticion (IP del proxy) y el User-Agent se corta a 255', async () => {
    const largo = 'Mozilla/5.0 '.repeat(40);
    const res = await request(app(true)).post('/auditar').set('X-Forwarded-For', '203.0.113.9').set('User-Agent', largo);
    expect(res.status).toBe(200);
    const f = (await fila('PRUEBA_IP')) as unknown as { ip: string | null; userAgent: string | null };
    expect(f.ip).toBe('203.0.113.9');
    expect(f.userAgent).toBe(largo.slice(0, MAX_USER_AGENT).trim());
    expect(f.userAgent!.length).toBeLessThanOrEqual(255);
  });

  it('asyncHandler recupera el contexto aunque no pase por el middleware global (multer, streams)', async () => {
    await request(app(false)).post('/auditar').set('X-Forwarded-For', '198.51.100.4').set('User-Agent', 'prueba/1.0');
    const f = (await fila('PRUEBA_IP')) as unknown as { ip: string | null; userAgent: string | null };
    expect(f.ip).toBe('198.51.100.4');
    expect(f.userAgent).toBe('prueba/1.0');
  });

  it('fuera de una peticion (cron, script) quedan a null', async () => {
    await auditar('PRUEBA_SIN_PETICION');
    const f = (await fila('PRUEBA_SIN_PETICION')) as unknown as { ip: string | null; userAgent: string | null };
    expect(f.ip).toBeNull();
    expect(f.userAgent).toBeNull();
  });
});

describe('SEG-14: si la escritura falla', () => {
  it('logger.error sin datos personales, no lanza y no se guarda en memoria', async () => {
    jest.spyOn(prisma.auditLog, 'create').mockRejectedValueOnce(new Error('Duplicate entry demo@empresa.com') as never);
    const error = jest.spyOn(logger, 'error').mockImplementation(() => undefined);

    await expect(auditar('PRUEBA_FALLO', { email: 'demo@empresa.com' })).resolves.toBeUndefined();

    expect(error).toHaveBeenCalledTimes(1);
    const texto = JSON.stringify(error.mock.calls);
    expect(texto).toContain('PRUEBA_FALLO');
    expect(texto).not.toContain('demo@empresa.com');
    expect(texto).not.toContain('u-seg14');
    // Ni reserva en memoria: listarAuditoria no lo devuelve.
    jest.restoreAllMocks();
    expect((await listarAuditoria(E, { take: 100, skip: 0 })).filas.map((l) => l.action)).not.toContain('PRUEBA_FALLO');
  });
});

describe('SEG-14: indice por empresa y fecha', () => {
  it('AuditLog tiene un indice (companyId, timestamp)', async () => {
    const filas = await prisma.$queryRaw<Array<{ Key_name: string; Seq_in_index: bigint | number; Column_name: string }>>`SHOW INDEX FROM AuditLog`;
    const porIndice = new Map<string, string[]>();
    for (const f of [...filas].sort((a, b) => Number(a.Seq_in_index) - Number(b.Seq_in_index))) {
      porIndice.set(f.Key_name, [...(porIndice.get(f.Key_name) ?? []), f.Column_name]);
    }
    expect([...porIndice.values()]).toContainEqual(['companyId', 'timestamp']);
  });
});
