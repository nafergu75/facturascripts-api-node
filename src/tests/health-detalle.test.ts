/**
 * CFG-19: GET /health publico devuelve solo { ok: true }. El detalle (variables
 * presentes, Carmen, lector OCR, candado de VERI*FACTU) pasa a GET
 * /health/detalle, protegido con Authorization: Bearer CRON_SECRET comparado en
 * tiempo constante: 503 sin secreto configurado, 401 sin cabecera o si no casa.
 * /health/bd no cambia. El secreto es sintetico.
 */
const mockQueryRaw = jest.fn();

jest.mock('../config/database', () => ({
  prisma: { $queryRaw: mockQueryRaw },
  connectDatabase: jest.fn(),
  disconnectDatabase: jest.fn(),
}));

import request from 'supertest';
import { createApp } from '../app';
import { config } from '../config/env';

const SECRETO = 'secreto-sintetico-de-prueba-cfg19';
const cfg = config as unknown as { cronSecret?: string };
let antes: string | undefined;

beforeEach(() => {
  antes = cfg.cronSecret;
  cfg.cronSecret = SECRETO;
  mockQueryRaw.mockReset();
});
afterEach(() => {
  cfg.cronSecret = antes;
});

describe('GET /health (publico)', () => {
  it('devuelve exactamente { ok: true } con 200, sin detalle', async () => {
    const res = await request(createApp()).get('/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
  });
});

describe('GET /health/detalle', () => {
  it('401 sin cabecera Authorization', async () => {
    const res = await request(createApp()).get('/health/detalle');
    expect(res.status).toBe(401);
    expect(res.text).not.toContain('DATABASE_URL');
  });

  it('401 con un secreto incorrecto (misma longitud, otra longitud, sin Bearer)', async () => {
    const app = createApp();
    const malo = SECRETO.slice(0, -1) + 'X';
    for (const cabecera of [`Bearer ${malo}`, 'Bearer corto', SECRETO, `Bearer ${SECRETO}x`]) {
      const res = await request(app).get('/health/detalle').set('Authorization', cabecera);
      expect(res.status).toBe(401);
      expect(res.text).not.toContain('DATABASE_URL');
    }
  });

  it('sin CRON_SECRET configurado no queda abierta (503)', async () => {
    cfg.cronSecret = undefined;
    const res = await request(createApp()).get('/health/detalle').set('Authorization', 'Bearer undefined');
    expect(res.status).toBe(503);
    expect(res.text).not.toContain('DATABASE_URL');
  });

  it('200 con el secreto correcto y el detalle de antes, sin valores', async () => {
    const res = await request(createApp()).get('/health/detalle').set('Authorization', `Bearer ${SECRETO}`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, status: 'up' });
    expect(typeof res.body.uptime).toBe('number');
    expect(Object.keys(res.body.env).sort()).toEqual(
      ['ANTHROPIC_API_KEY', 'DATABASE_URL', 'ENCRYPTION_KEY', 'JWT_SECRET', 'NODE_ENV'].sort(),
    );
    expect(Object.keys(res.body.carmen).sort()).toEqual(['llmActivo', 'topeAgotado']);
    expect(res.body.ocr).toBeDefined();
    expect(Object.keys(res.body.verifactu).sort()).toEqual(['produccion', 'vercelEnv']);
    expect(res.text).not.toContain(SECRETO);
  });
});

describe('GET /health/bd (sin cambios)', () => {
  it('sigue siendo publica: 200 { ok: true, bd: "ok" } sin cabecera', async () => {
    mockQueryRaw.mockResolvedValue([{ 1: 1 }]);
    const res = await request(createApp()).get('/health/bd');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, bd: 'ok' });
  });
});
