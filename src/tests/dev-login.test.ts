/**
 * AUT-13: /auth/dev-login tenia un solo candado (NODE_ENV=development) y la
 * ruta existia siempre, tambien en produccion. Ahora hacen falta los dos
 * candados de config.devLoginPermitido (NODE_ENV=development y
 * ALLOW_INSECURE_DEV_AUTH=1) y no estar en Vercel; si no, la ruta no existe
 * y el servicio tambien se niega (401). Una ruta que no existe bajo /auth la
 * para authMiddleware (401 sin token) o el 404: nunca llega a devLogin, cuyo
 * mensaje habla del usuario demo.
 *
 * Cada caso carga la app de nuevo con su entorno (jest.isolateModules), porque
 * config se lee al cargar el modulo.
 */
import type { Express } from 'express';
import request from 'supertest';

jest.mock('../config/database', () => ({
  prisma: { user: { findUnique: jest.fn(async () => null) } },
  connectDatabase: jest.fn(),
  disconnectDatabase: jest.fn(),
}));

const ORIGINAL = { ...process.env };

afterEach(() => {
  for (const k of ['NODE_ENV', 'ALLOW_INSECURE_DEV_AUTH', 'VERCEL', 'DATABASE_URL']) {
    if (ORIGINAL[k] === undefined) delete process.env[k];
    else process.env[k] = ORIGINAL[k];
  }
});

/** La peticion no llego a devLogin (la ruta no esta registrada). */
function noLlegaADevLogin(res: request.Response): void {
  expect([401, 404]).toContain(res.status);
  expect(String(res.body?.message ?? '')).not.toMatch(/demo|dev login/i);
  expect(res.body?.token ?? res.body?.data?.token).toBeUndefined();
}

function cargar(entorno: { ALLOW_INSECURE_DEV_AUTH: string; VERCEL?: string; NODE_ENV?: string }) {
  process.env.NODE_ENV = entorno.NODE_ENV ?? 'development';
  // En produccion la API no arranca sin TLS con la base (D49). Aqui no se llega a consultar.
  if (entorno.NODE_ENV === 'production') process.env.DATABASE_URL = 'mysql://usuario:clave@bd.ejemplo.test:4000/conta?sslaccept=strict';
  // Cadena vacia y no delete: dotenv no pisa una variable ya definida.
  process.env.ALLOW_INSECURE_DEV_AUTH = entorno.ALLOW_INSECURE_DEV_AUTH;
  if (entorno.VERCEL === undefined) delete process.env.VERCEL;
  else process.env.VERCEL = entorno.VERCEL;
  let app: Express | undefined;
  let servicio: typeof import('../services/auth.service').authService | undefined;
  jest.isolateModules(() => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    app = (require('../app') as typeof import('../app')).createApp();
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    servicio = (require('../services/auth.service') as typeof import('../services/auth.service')).authService;
  });
  return { app: app!, servicio: servicio! };
}

describe('dev-login: solo con los dos candados y fuera de Vercel (AUT-13)', () => {
  it('NODE_ENV=development sin ALLOW_INSECURE_DEV_AUTH: la ruta no existe y el servicio se niega', async () => {
    const { app, servicio } = cargar({ ALLOW_INSECURE_DEV_AUTH: '' });
    const res = await request(app).post('/auth/dev-login').send({});
    noLlegaADevLogin(res);
    await expect(servicio.devLogin()).rejects.toMatchObject({ statusCode: 401, message: expect.stringContaining('solo disponible') });
  });

  it('con VERCEL definido: la ruta no existe aunque esten los dos candados', async () => {
    const { app, servicio } = cargar({ ALLOW_INSECURE_DEV_AUTH: '1', VERCEL: '1' });
    const res = await request(app).post('/auth/dev-login').send({});
    noLlegaADevLogin(res);
    await expect(servicio.devLogin()).rejects.toMatchObject({ statusCode: 401, message: expect.stringContaining('solo disponible') });
  });

  it('desarrollo local con ALLOW_INSECURE_DEV_AUTH=1: la ruta existe (sin usuario demo, 401)', async () => {
    const { app } = cargar({ ALLOW_INSECURE_DEV_AUTH: '1' });
    const res = await request(app).post('/auth/dev-login').send({});
    expect(res.status).toBe(401);
    expect(res.body.message).toMatch(/demo no encontrado/);
    expect(res.body?.token ?? res.body?.data?.token).toBeUndefined();
  });
});

// SOB-06: el atajo que aceptaba tokens sin firma valida y cualquier companyId
// (allowInsecureDevAuth) ya no existe, ni con NODE_ENV=development y
// ALLOW_INSECURE_DEV_AUTH=1. Ese flag solo abre /auth/dev-login, que emite
// tokens firmados de un usuario real.
describe('sin atajo de tokens sin firma (SOB-06)', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const jwt = require('jsonwebtoken') as typeof import('jsonwebtoken');
  const falso = jwt.sign({ sub: 'intruso', companies: ['1'], roles: ['admin'] }, 'otro-secreto-que-no-es-el-de-la-api');

  for (const NODE_ENV of ['development', 'production']) {
    it(`NODE_ENV=${NODE_ENV} con ALLOW_INSECURE_DEV_AUTH=1: token sin firma valida -> 401 (en /auth/me y en una ruta de empresa)`, async () => {
      const { app } = cargar({ ALLOW_INSECURE_DEV_AUTH: '1', NODE_ENV });
      const me = await request(app).get('/auth/me').set('Authorization', `Bearer ${falso}`);
      expect(me.status).toBe(401);
      const ajena = await request(app).get('/companies/999/anios').set('Authorization', `Bearer ${falso}`);
      expect(ajena.status).toBe(401);
    });
  }
});
