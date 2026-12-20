/**
 * GET /health/bd (CFG-06): comprueba que la base responde, para la vigilancia
 * programada de GitHub Actions. Sin detalle del error: puede llevar el host.
 * El tiempo maximo se pasa a createApp (50 ms) en vez de usar temporizadores
 * falsos, que con supertest se cuelgan.
 */
const mockQueryRaw = jest.fn();

jest.mock('../config/database', () => ({
  prisma: { $queryRaw: mockQueryRaw },
  connectDatabase: jest.fn(),
  disconnectDatabase: jest.fn(),
}));

import request from 'supertest';
import { createApp, TIMEOUT_BD_MS } from '../app';

beforeEach(() => mockQueryRaw.mockReset());

describe('GET /health/bd', () => {
  it('la base responde: 200 { ok: true, bd: "ok" }', async () => {
    mockQueryRaw.mockResolvedValue([{ 1: 1 }]);
    const res = await request(createApp()).get('/health/bd');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, bd: 'ok' });
    expect(typeof res.body.ms).toBe('number');
  });

  it('la base falla: 503 sin el mensaje del error', async () => {
    mockQueryRaw.mockRejectedValue(new Error("Can't reach database server at host.tidb.example:4000"));
    const res = await request(createApp()).get('/health/bd');
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ ok: false, bd: 'caida' });
    expect(res.text).not.toContain('tidb');
  });

  it('la base no contesta: 503 al pasar el tiempo maximo', async () => {
    mockQueryRaw.mockReturnValue(new Promise(() => {}));
    const res = await request(createApp({ timeoutBdMs: 50 })).get('/health/bd');
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ ok: false, bd: 'caida' });
  });

  it('el tiempo maximo por defecto deja margen al despertar de TiDB', () => {
    expect(TIMEOUT_BD_MS).toBeGreaterThanOrEqual(10_000);
  });
});
