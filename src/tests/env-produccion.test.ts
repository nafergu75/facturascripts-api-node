/**
 * Configuracion en produccion (SEG-10, CFG-13). Sin TLS verificado con la base
 * la API no arranca (D49, decision del propietario del 28-12-2026). CORS_ORIGIN
 * y BLOB_READ_WRITE_TOKEN solo se AVISAN en el log. Ni el error ni los avisos
 * llevan el valor de la variable (ni la URL de la BD ni el secreto).
 *
 * config se lee al cargar el modulo: la prueba de arranque lo carga de nuevo
 * con su entorno (jest.isolateModules).
 */
import { avisosEntorno } from '../config/env';

const URL_SIN_TLS = 'mysql://usuario:contrasenaMuySecreta@bd.ejemplo.internal:4000/conta';

const VARIABLES = ['NODE_ENV', 'DATABASE_URL', 'JWT_SECRET', 'ENCRYPTION_KEY', 'CORS_ORIGIN', 'BLOB_READ_WRITE_TOKEN'];
const ORIGINAL: Record<string, string | undefined> = {};
for (const k of VARIABLES) ORIGINAL[k] = process.env[k];

afterEach(() => {
  for (const k of VARIABLES) {
    if (ORIGINAL[k] === undefined) delete process.env[k];
    else process.env[k] = ORIGINAL[k];
  }
  jest.restoreAllMocks();
});

const prod = (extra: Record<string, string>) => ({ NODE_ENV: 'production', ...extra });

/** Carga config/env de nuevo con ese entorno. Devuelve config, o el error si no arranca, y lo escrito en el log. */
function arrancar(NODE_ENV: string | undefined, DATABASE_URL: string) {
  const errores: string[] = [];
  jest.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    errores.push(args.map(String).join(' '));
  });
  // Cadena vacia y no delete en las demas: dotenv no pisa una variable ya definida.
  if (NODE_ENV === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = NODE_ENV;
  process.env.DATABASE_URL = DATABASE_URL;
  process.env.JWT_SECRET = 'f'.repeat(64);
  process.env.ENCRYPTION_KEY = 'ab'.repeat(32);
  let config: typeof import('../config/env').config | undefined;
  let error: Error | undefined;
  jest.isolateModules(() => {
    jest.doMock('dotenv', () => ({ __esModule: true, default: { config: () => ({}) } }));
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      config = (require('../config/env') as typeof import('../config/env')).config;
    } catch (e) {
      error = e as Error;
    }
  });
  jest.dontMock('dotenv');
  return { config, error, errores };
}

describe('SEG-10 / D49: en produccion, sin TLS verificado con la base, la API no arranca', () => {
  // Prisma 5 con el conector mysql (sin adapter) solo entiende sslaccept, sslcert,
  // sslidentity y sslpassword: ssl=... y sslmode=... se ignoran, asi que no verifican nada.
  it.each([
    ['sin nada', URL_SIN_TLS],
    ['sslaccept=accept_invalid_certs', `${URL_SIN_TLS}?sslaccept=accept_invalid_certs`],
    ['ssl=false', `${URL_SIN_TLS}?ssl=false`],
    ['ssl con rejectUnauthorized', `${URL_SIN_TLS}?ssl={"rejectUnauthorized":true}`],
    ['sslmode=verify-full', `${URL_SIN_TLS}?sslmode=verify-full`],
    // Con el parametro repetido Prisma aplica el ultimo.
    ['sslaccept repetido, el ultimo sin verificar', `${URL_SIN_TLS}?sslaccept=strict&sslaccept=accept_invalid_certs`],
    ['la URL pegada dos veces (22-12-2026)', `${URL_SIN_TLS}?sslaccept=strict${URL_SIN_TLS}?sslaccept=strict`],
  ])('%s: no arranca y dice que falta, sin escribir la URL ni la contrasena', (_caso, url) => {
    const { config, error, errores } = arrancar('production', url);
    expect(config).toBeUndefined();
    expect(error?.message).toMatch(/DATABASE_URL/);
    expect(error?.message).toMatch(/sslaccept=strict/);
    expect(errores.some((e) => /DATABASE_URL/.test(e) && /sslaccept=strict/.test(e))).toBe(true);
    for (const e of [...errores, String(error?.stack)]) {
      expect(e).not.toContain('contrasenaMuySecreta');
      expect(e).not.toContain('bd.ejemplo.internal');
    }
  });

  it('sin NODE_ENV cuenta como produccion: tampoco arranca', () => {
    expect(arrancar(undefined, URL_SIN_TLS).error?.message).toMatch(/sslaccept=strict/);
  });

  it.each([
    ['solo sslaccept', `${URL_SIN_TLS}?sslaccept=strict`],
    ['con connection_limit delante', `${URL_SIN_TLS}?connection_limit=1&sslaccept=strict`],
    ['con connection_limit detras', `${URL_SIN_TLS}?sslaccept=strict&connection_limit=1`],
  ])('con sslaccept=strict arranca (%s)', (_caso, url) => {
    const { config, error, errores } = arrancar('production', url);
    expect(error).toBeUndefined();
    expect(config?.isProd).toBe(true);
    expect(errores.some((e) => /DATABASE_URL/.test(e))).toBe(false);
  });

  it.each(['test', 'development'])('en %s la base local sin TLS sigue valiendo', (entorno) => {
    const { config, error } = arrancar(entorno, URL_SIN_TLS);
    expect(error).toBeUndefined();
    expect(config?.isProd).toBe(false);
  });
});

describe('CFG-13: variables debiles o ausentes en produccion se avisan, sin tumbar el arranque', () => {
  const TLS = `${URL_SIN_TLS}?sslaccept=strict`;
  const completa = {
    DATABASE_URL: TLS,
    JWT_SECRET: 'f'.repeat(64),
    CORS_ORIGIN: 'https://app.ejemplo.es',
    BLOB_READ_WRITE_TOKEN: 'vercel_blob_rw_tokenDePrueba',
  };

  it('con todo configurado no hay avisos', () => {
    expect(avisosEntorno(prod(completa))).toEqual([]);
  });

  it('JWT_SECRET ya no se avisa aqui: un secreto debil impide arrancar (AUT-12)', () => {
    const avisos = avisosEntorno(prod({ ...completa, JWT_SECRET: 'a' }));
    expect(avisos.filter((a) => /JWT_SECRET/.test(a))).toHaveLength(0);
  });

  it('sin CORS_ORIGIN avisa (la API caeria en los origenes de localhost)', () => {
    const { CORS_ORIGIN: _c, ...sin } = completa;
    expect(avisosEntorno(prod(sin)).filter((a) => /CORS_ORIGIN/.test(a))).toHaveLength(1);
  });

  it('sin BLOB_READ_WRITE_TOKEN avisa (los ficheros irian al disco del servidor)', () => {
    const { BLOB_READ_WRITE_TOKEN: _b, ...sin } = completa;
    const avisos = avisosEntorno(prod(sin));
    expect(avisos.filter((a) => /BLOB_READ_WRITE_TOKEN/.test(a))).toHaveLength(1);
  });

  it('al arrancar en produccion sin CORS_ORIGIN ni BLOB_READ_WRITE_TOKEN: avisa y arranca', () => {
    const errores: string[] = [];
    jest.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errores.push(args.map(String).join(' '));
    });
    process.env.NODE_ENV = 'production';
    process.env.DATABASE_URL = TLS;
    process.env.JWT_SECRET = completa.JWT_SECRET;
    process.env.ENCRYPTION_KEY = 'ab'.repeat(32);
    // Cadena vacia y no delete: dotenv no pisa una variable ya definida.
    process.env.CORS_ORIGIN = '';
    process.env.BLOB_READ_WRITE_TOKEN = '';
    let config: typeof import('../config/env').config | undefined;
    jest.isolateModules(() => {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      config = (require('../config/env') as typeof import('../config/env')).config;
    });
    expect(config?.isProd).toBe(true);
    expect(errores.some((e) => /CORS_ORIGIN/.test(e))).toBe(true);
    expect(errores.some((e) => /BLOB_READ_WRITE_TOKEN/.test(e))).toBe(true);
    for (const e of errores) expect(e).not.toContain(completa.JWT_SECRET);
  });
});
