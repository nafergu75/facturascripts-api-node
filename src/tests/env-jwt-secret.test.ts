/**
 * AUT-12 / SEG-10: JWT_SECRET de al menos 32 caracteres y distinto del texto de
 * ejemplo. En desarrollo y en test se exige al arrancar; en produccion solo se
 * avisa en el log (sin el valor ni su longitud), para no tumbar la API si el
 * secreto de Vercel no cumpliera.
 *
 * Todos los secretos de aqui son sinteticos: nunca el de un .env real.
 */
import { randomBytes } from 'crypto';
import { problemaJwtSecret } from '../config/env';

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

const SECRETO_BUENO = randomBytes(32).toString('hex');
const EJEMPLO = 'cambia-esto-por-un-secreto-largo-y-aleatorio'; // el de .env.example

/** Carga config/env de nuevo con este entorno y devuelve el error de arranque y lo escrito en el log. */
function arrancar(nodeEnv: string, secreto: string): { error: Error | undefined; log: string[] } {
  const log: string[] = [];
  jest.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    log.push(args.map(String).join(' '));
  });
  process.env.NODE_ENV = nodeEnv;
  process.env.JWT_SECRET = secreto;
  process.env.ENCRYPTION_KEY = randomBytes(32).toString('hex');
  process.env.DATABASE_URL = 'mysql://root@127.0.0.1:3397/conta_b6?sslaccept=strict';
  let error: Error | undefined;
  jest.isolateModules(() => {
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      require('../config/env');
    } catch (e) {
      error = e as Error;
    }
  });
  return { error, log };
}

describe('AUT-12: problemaJwtSecret', () => {
  it('un secreto aleatorio de 64 caracteres vale', () => {
    expect(problemaJwtSecret(SECRETO_BUENO)).toBeNull();
    expect(problemaJwtSecret('a'.repeat(31) + 'Z')).toBeNull();
  });

  it.each(['', 'a', 'test-secret', 'x'.repeat(31)])('menos de 32 caracteres: corto (%#)', (s) => {
    expect(problemaJwtSecret(s)).toBe('corto');
  });

  it.each([
    EJEMPLO,
    'cambia-este-secreto-por-uno-largo-y-aleatorio',
    'changeme-changeme-changeme-changeme-1',
    'my-example-secret-for-the-jwt-signature',
    'placeholder-placeholder-placeholder',
  ])('texto de ejemplo, aunque sea largo: ejemplo (%#)', (s) => {
    expect(problemaJwtSecret(s)).toBe('ejemplo');
  });
});

describe('AUT-12: arranque segun el entorno', () => {
  it.each(['test', 'development'])('en %s un JWT_SECRET corto impide arrancar, sin escribir el valor', (nodeEnv) => {
    const corto = 'abc123';
    const { error, log } = arrancar(nodeEnv, corto);
    expect(error).toBeDefined();
    expect(error?.message).toMatch(/JWT_SECRET/);
    expect(error?.message).not.toContain(corto);
    for (const l of log) expect(l).not.toContain(corto);
  });

  it.each(['test', 'development'])('en %s el texto de .env.example impide arrancar', (nodeEnv) => {
    const { error, log } = arrancar(nodeEnv, EJEMPLO);
    expect(error?.message).toMatch(/JWT_SECRET/);
    expect(error?.message).not.toContain(EJEMPLO);
    for (const l of log) expect(l).not.toContain(EJEMPLO);
  });

  it.each(['test', 'development', 'production'])('en %s un secreto aleatorio de 64 caracteres arranca sin aviso de JWT_SECRET', (nodeEnv) => {
    const { error, log } = arrancar(nodeEnv, SECRETO_BUENO);
    expect(error).toBeUndefined();
    expect(log.some((l) => /JWT_SECRET/.test(l))).toBe(false);
  });

  it('en produccion un JWT_SECRET corto impide arrancar, sin el valor ni su longitud', () => {
    const corto = 'q7Lw2';
    const { error, log } = arrancar('production', corto);
    expect(error).toBeDefined();
    expect(String(error)).toMatch(/no cumple el minimo de 32/);
    for (const t of [String(error), ...log]) {
      expect(t).not.toContain(corto);
      expect(t).not.toMatch(new RegExp(`\\b${corto.length}\\b`));
    }
  });

  it('en produccion el texto de ejemplo impide arrancar, sin el valor', () => {
    const { error, log } = arrancar('production', EJEMPLO);
    expect(error).toBeDefined();
    for (const t of [String(error), ...log]) expect(t).not.toContain(EJEMPLO);
  });

  it('32 espacios no cuentan como secreto valido', () => {
    const { error } = arrancar('test', ' '.repeat(40));
    expect(error).toBeDefined();
  });
});
