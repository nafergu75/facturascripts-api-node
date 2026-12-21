/**
 * Avisos de configuracion en produccion (SEG-10, CFG-13). En produccion una
 * variable debil o ausente se AVISA en el log y la API arranca igual: un
 * rechazo al arrancar podria dejar produccion caida. Los avisos nunca llevan
 * el valor de la variable (ni la URL de la BD ni el secreto).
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

describe('SEG-10: la BD de produccion sin TLS verificado se avisa', () => {
  it('sin sslaccept=strict avisa, sin escribir la URL ni la contrasena', () => {
    const avisos = avisosEntorno(prod({ DATABASE_URL: URL_SIN_TLS }));
    const tls = avisos.filter((a) => /DATABASE_URL/.test(a));
    expect(tls).toHaveLength(1);
    expect(tls[0]).toMatch(/sslaccept=strict/);
    for (const a of avisos) {
      expect(a).not.toContain('contrasenaMuySecreta');
      expect(a).not.toContain('bd.ejemplo.internal');
    }
  });

  it('sslaccept=accept_invalid_certs tambien avisa (no verifica el certificado)', () => {
    const avisos = avisosEntorno(prod({ DATABASE_URL: `${URL_SIN_TLS}?sslaccept=accept_invalid_certs` }));
    expect(avisos.some((a) => /DATABASE_URL/.test(a))).toBe(true);
  });

  it('con sslaccept=strict no avisa', () => {
    const url = `${URL_SIN_TLS}?sslaccept=strict`;
    expect(avisosEntorno(prod({ DATABASE_URL: url })).some((a) => /DATABASE_URL/.test(a))).toBe(false);
  });

  // Prisma 5 con el conector mysql (sin adapter) solo entiende sslaccept, sslcert,
  // sslidentity y sslpassword: ssl=... y sslmode=... se ignoran, asi que no verifican nada.
  it.each([
    `${URL_SIN_TLS}?ssl=false`,
    `${URL_SIN_TLS}?ssl={"rejectUnauthorized":false}`,
    `${URL_SIN_TLS}?ssl={"rejectUnauthorized":true}`,
    `${URL_SIN_TLS}?sslmode=verify-full`,
    `${URL_SIN_TLS}?sslmode=verify-ca`,
  ])('ssl / sslmode no los lee Prisma: avisa con %s', (url) => {
    expect(avisosEntorno(prod({ DATABASE_URL: url })).some((a) => /DATABASE_URL/.test(a))).toBe(true);
  });

  it('fuera de produccion no avisa', () => {
    expect(avisosEntorno({ NODE_ENV: 'test', DATABASE_URL: URL_SIN_TLS })).toEqual([]);
    expect(avisosEntorno({ NODE_ENV: 'development', DATABASE_URL: URL_SIN_TLS })).toEqual([]);
  });

  it('al arrancar en produccion con BD sin TLS y JWT_SECRET corto: avisa en el log y arranca', () => {
    const errores: string[] = [];
    jest.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errores.push(args.map(String).join(' '));
    });
    process.env.NODE_ENV = 'production';
    process.env.DATABASE_URL = URL_SIN_TLS;
    process.env.JWT_SECRET = 'a';
    process.env.ENCRYPTION_KEY = 'ab'.repeat(32);
    let config: typeof import('../config/env').config | undefined;
    jest.isolateModules(() => {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      config = (require('../config/env') as typeof import('../config/env')).config;
    });
    expect(config?.isProd).toBe(true);
    expect(errores.some((e) => /DATABASE_URL/.test(e) && /sslaccept=strict/.test(e))).toBe(true);
    expect(errores.some((e) => /JWT_SECRET/.test(e))).toBe(true);
    for (const e of errores) {
      expect(e).not.toContain('contrasenaMuySecreta');
      expect(e).not.toContain('bd.ejemplo.internal');
    }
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

  it('JWT_SECRET con el texto de ejemplo de .env.example: avisa sin escribir el valor', () => {
    const ejemplo = 'cambia-este-secreto-por-uno-largo-y-aleatorio';
    const avisos = avisosEntorno(prod({ ...completa, JWT_SECRET: ejemplo }));
    expect(avisos.filter((a) => /JWT_SECRET/.test(a))).toHaveLength(1);
    for (const a of avisos) expect(a).not.toContain(ejemplo);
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
