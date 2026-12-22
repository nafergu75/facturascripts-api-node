/**
 * SOB-12: el registro de peticiones (pensado para encontrar endpoints muertos)
 * no debe ir activo en produccion. En Vercel hacia un console.log por peticion
 * con userId y companyId. Ahora solo se monta en desarrollo o con REQUEST_LOG=1.
 */
import fs from 'fs';
import request from 'supertest';
import { createApp } from '../app';
import { config } from '../config/env';
import { logger } from '../config/logger';

const nodeEnvOriginal = config.nodeEnv;
const requestLogOriginal = process.env.REQUEST_LOG;
const vercelOriginal = process.env.VERCEL;
let espiaLog: jest.SpyInstance;
let espiaFichero: jest.SpyInstance;

beforeEach(() => {
  // En Vercel la linea va al logger (SOB-14); fuera, al fichero logs/requests.jsonl.
  espiaLog = jest.spyOn(logger, 'info').mockImplementation(() => undefined);
  espiaFichero = jest.spyOn(fs, 'appendFileSync').mockImplementation(() => undefined);
  jest.spyOn(fs, 'mkdirSync').mockImplementation(() => undefined);
});

afterEach(() => {
  (config as { nodeEnv: string }).nodeEnv = nodeEnvOriginal;
  if (requestLogOriginal === undefined) delete process.env.REQUEST_LOG;
  else process.env.REQUEST_LOG = requestLogOriginal;
  if (vercelOriginal === undefined) delete process.env.VERCEL;
  else process.env.VERCEL = vercelOriginal;
  jest.restoreAllMocks();
});

function lineasDePeticion(): unknown[] {
  return [...espiaLog.mock.calls, ...espiaFichero.mock.calls].filter((args) =>
    args.some((a: unknown) => typeof a === 'string' && a.includes('"path":"/health"')),
  );
}

describe('SOB-12 registro de peticiones', () => {
  it('en produccion no registra cada peticion (ni en stdout ni en logs/)', async () => {
    (config as { nodeEnv: string }).nodeEnv = 'production';
    delete process.env.REQUEST_LOG;
    process.env.VERCEL = '1';
    const app = createApp();
    await request(app).get('/health').expect(200);
    delete process.env.VERCEL;
    await request(app).get('/health').expect(200);
    expect(lineasDePeticion()).toHaveLength(0);
  });

  it('con REQUEST_LOG=1 si registra, aunque sea produccion', async () => {
    (config as { nodeEnv: string }).nodeEnv = 'production';
    process.env.REQUEST_LOG = '1';
    delete process.env.VERCEL;
    const app = createApp();
    await request(app).get('/health').expect(200);
    expect(lineasDePeticion()).toHaveLength(1);
  });

  it('en desarrollo sigue registrando', async () => {
    (config as { nodeEnv: string }).nodeEnv = 'development';
    delete process.env.REQUEST_LOG;
    delete process.env.VERCEL;
    const app = createApp();
    await request(app).get('/health').expect(200);
    expect(lineasDePeticion()).toHaveLength(1);
  });
});
