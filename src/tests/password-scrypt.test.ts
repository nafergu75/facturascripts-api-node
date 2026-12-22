/**
 * AUT-10: hash de contrasenas con scrypt, en dos fases de despliegue.
 *  - Fase 1 (por defecto): se leen los dos formatos, se escribe el antiguo
 *    (sal:hash, el que entiende main) y no se rehace nada: volver atras no deja
 *    a nadie fuera.
 *  - Fase 2 (PASSWORD_HASH_FORMATO=scrypt): scrypt$N$r$p$sal$hash con la
 *    alternativa de OWASP N=2^14, r=8, p=5 (16 MiB por hash) y los antiguos se
 *    rehacen al entrar.
 *
 * Todas las contrasenas son sinteticas, generadas aqui.
 */
import { randomBytes, scryptSync, timingSafeEqual } from 'crypto';
import {
  formatoHashVigente,
  hashPassword,
  necesitaRehash,
  PARAMETROS_SCRYPT,
  parametrosDelHash,
  verificarContraFicticio,
  verificarYMigrar,
  verifyPassword,
} from '../utils/password';

/** Hash con el formato ANTIGUO (el que hay en la BD de usuarios ya existentes). */
function hashAntiguo(plain: string): string {
  const salt = randomBytes(16).toString('hex');
  return `${salt}:${scryptSync(plain, salt, 64).toString('hex')}`;
}

/** Copia literal de verifyPassword de main (antes de AUT-10): lo que haria un rollback. */
function verifyPasswordDeMain(plain: string, stored: string): boolean {
  const [salt, hash] = stored.split(':');
  if (!salt || !hash) return false;
  const hashBuf = Buffer.from(hash, 'hex');
  const testBuf = scryptSync(plain, salt, 64);
  return hashBuf.length === testBuf.length && timingSafeEqual(hashBuf, testBuf);
}

const CLAVE = `Sintetica-${randomBytes(9).toString('base64url')}`;
const ENV_ORIGINAL = process.env.PASSWORD_HASH_FORMATO;
const restaurarEnv = () => {
  if (ENV_ORIGINAL === undefined) delete process.env.PASSWORD_HASH_FORMATO;
  else process.env.PASSWORD_HASH_FORMATO = ENV_ORIGINAL;
};

describe('AUT-10 · fase 1 (por defecto): se escribe el formato antiguo y volver atras es seguro', () => {
  beforeEach(() => {
    delete process.env.PASSWORD_HASH_FORMATO;
  });
  afterAll(restaurarEnv);

  it('sin PASSWORD_HASH_FORMATO (o con otro valor) la fase es la 1', () => {
    expect(formatoHashVigente({})).toBe('antiguo');
    expect(formatoHashVigente({ PASSWORD_HASH_FORMATO: 'antiguo' })).toBe('antiguo');
    expect(formatoHashVigente({ PASSWORD_HASH_FORMATO: 'loquesea' })).toBe('antiguo');
    expect(formatoHashVigente({ PASSWORD_HASH_FORMATO: ' Scrypt ' })).toBe('scrypt');
  });

  it('el hash nuevo es sal:hash y lo valida el codigo de main', async () => {
    const hash = await hashPassword(CLAVE);
    expect(hash).toMatch(/^[0-9a-f]{32}:[0-9a-f]{128}$/);
    expect(verifyPasswordDeMain(CLAVE, hash)).toBe(true);
    expect(verifyPasswordDeMain(`${CLAVE}x`, hash)).toBe(false);
    await expect(verifyPassword(CLAVE, hash)).resolves.toBe(true);
    expect(parametrosDelHash(hash)).toEqual({ N: 16384, r: 8, p: 1 });
  });

  it('el login no rehace nada: ni el antiguo ni uno scrypt$ que ya hubiera', async () => {
    const antiguo = hashAntiguo(CLAVE);
    expect(necesitaRehash(antiguo)).toBe(false);
    await expect(verificarYMigrar(CLAVE, antiguo)).resolves.toEqual({ ok: true });
    await expect(verificarYMigrar('mala', antiguo)).resolves.toEqual({ ok: false });
    const nuevo = await hashPassword(CLAVE, PARAMETROS_SCRYPT);
    await expect(verificarYMigrar(CLAVE, nuevo)).resolves.toEqual({ ok: true });
  });

  it('vuelta atras desde la fase 2: los hashes scrypt$ que ya se escribieron siguen entrando', async () => {
    process.env.PASSWORD_HASH_FORMATO = 'scrypt';
    const escritoEnFase2 = await hashPassword(CLAVE);
    expect(escritoEnFase2.startsWith('scrypt$')).toBe(true);
    delete process.env.PASSWORD_HASH_FORMATO;
    await expect(verifyPassword(CLAVE, escritoEnFase2)).resolves.toBe(true);
    await expect(verificarYMigrar(CLAVE, escritoEnFase2)).resolves.toEqual({ ok: true });
  });

  it('verificarContraFicticio hace el trabajo del formato antiguo (N=16384, p=1)', async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const crypto = require('crypto') as typeof import('crypto');
    const espia = jest.spyOn(crypto, 'scrypt');
    try {
      await expect(verificarContraFicticio(CLAVE)).resolves.toBe(false);
      expect(espia).toHaveBeenCalledTimes(1);
      expect(espia.mock.calls[0][3]).toMatchObject({ N: 16384, r: 8, p: 1 });
    } finally {
      espia.mockRestore();
    }
  });
});

describe('AUT-10 · fase 2 (PASSWORD_HASH_FORMATO=scrypt): scrypt con parametros en el hash', () => {
  beforeEach(() => {
    process.env.PASSWORD_HASH_FORMATO = 'scrypt';
  });
  afterAll(restaurarEnv);

  it('los parametros son la alternativa de OWASP: N=2^14, r=8, p=5 (16 MiB por hash)', () => {
    expect(PARAMETROS_SCRYPT).toEqual({ N: 2 ** 14, r: 8, p: 5 });
    expect(128 * PARAMETROS_SCRYPT.N * PARAMETROS_SCRYPT.r).toBe(16 * 1024 * 1024);
  });

  it('el hash nuevo es asincrono, lleva los parametros y verifica', async () => {
    const h = hashPassword(CLAVE);
    expect(h).toBeInstanceOf(Promise);
    const hash = await h;
    expect(hash).toMatch(/^scrypt\$16384\$8\$5\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]+$/);
    // Cabe en la columna passwordHash (VARCHAR(191) en MySQL/TiDB).
    expect(hash.length).toBeLessThan(191);
    expect(parametrosDelHash(hash)).toEqual({ N: 16384, r: 8, p: 5 });
    // El codigo de main no lo entiende: por eso esta fase va en un despliegue posterior.
    expect(verifyPasswordDeMain(CLAVE, hash)).toBe(false);
    await expect(verifyPassword(CLAVE, hash)).resolves.toBe(true);
    expect(necesitaRehash(hash)).toBe(false);
    // Sal aleatoria: dos hashes de la misma contrasena son distintos.
    expect(await hashPassword(CLAVE)).not.toBe(hash);
  });

  it('contrasena erronea falla (nuevo y antiguo)', async () => {
    await expect(verifyPassword(`${CLAVE}x`, await hashPassword(CLAVE))).resolves.toBe(false);
    await expect(verifyPassword(`${CLAVE}x`, hashAntiguo(CLAVE))).resolves.toBe(false);
  });

  it('los parametros se leen del propio hash (no de la configuracion actual)', async () => {
    const barato = await hashPassword(CLAVE, { N: 1024, r: 4, p: 2 });
    expect(barato.startsWith('scrypt$1024$4$2$')).toBe(true);
    expect(parametrosDelHash(barato)).toEqual({ N: 1024, r: 4, p: 2 });
    await expect(verifyPassword(CLAVE, barato)).resolves.toBe(true);
    await expect(verifyPassword('otra', barato)).resolves.toBe(false);
    // Parametros distintos de los vigentes: se rehace al entrar.
    expect(necesitaRehash(barato)).toBe(true);
  });

  it('el hash antiguo (sal:hash) sigue validando, se marca para rehacer y se rehace al entrar', async () => {
    const antiguo = hashAntiguo(CLAVE);
    expect(parametrosDelHash(antiguo)).toEqual({ N: 16384, r: 8, p: 1 });
    await expect(verifyPassword(CLAVE, antiguo)).resolves.toBe(true);
    expect(necesitaRehash(antiguo)).toBe(true);

    const r = await verificarYMigrar(CLAVE, antiguo);
    expect(r.ok).toBe(true);
    expect(r.nuevoHash).toBeDefined();
    expect(parametrosDelHash(r.nuevoHash as string)).toEqual(PARAMETROS_SCRYPT);
    await expect(verifyPassword(CLAVE, r.nuevoHash as string)).resolves.toBe(true);

    // Con la contrasena mala no se rehace nada.
    await expect(verificarYMigrar('mala', antiguo)).resolves.toEqual({ ok: false });
    // Con un hash ya vigente, no hace falta rehacerlo.
    await expect(verificarYMigrar(CLAVE, await hashPassword(CLAVE))).resolves.toEqual({ ok: true });
  });

  it('hashes mal formados o con parametros fuera de rango no validan (ni gastan memoria)', async () => {
    for (const malo of [
      '',
      'basura',
      'abc:',
      ':abc',
      'scrypt$131072$8$1$sal',
      'scrypt$100000$8$1$c2Fs$aGFzaA', // N no es potencia de 2
      `scrypt$${2 ** 24}$8$1$c2Fs$aGFzaA`, // N enorme: no se intenta
      'scrypt$131072$999$1$c2Fs$aGFzaA',
      'scrypt$131072$8$0$c2Fs$aGFzaA',
      'scrypt$abc$8$1$c2Fs$aGFzaA',
    ]) {
      await expect(verifyPassword(CLAVE, malo)).resolves.toBe(false);
      expect(parametrosDelHash(malo)).toBeNull();
    }
  });

  it('verificarContraFicticio hace el trabajo de scrypt con los parametros vigentes y devuelve false', async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const crypto = require('crypto') as typeof import('crypto');
    const espia = jest.spyOn(crypto, 'scrypt');
    try {
      await expect(verificarContraFicticio(CLAVE)).resolves.toBe(false);
      expect(espia).toHaveBeenCalledTimes(1);
      expect(espia.mock.calls[0][3]).toMatchObject({ N: 2 ** 14, r: 8, p: 5, maxmem: 128 * 2 ** 14 * 8 * 2 });
    } finally {
      espia.mockRestore();
    }
  });
});
