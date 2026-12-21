/**
 * AUT-10: hash de contrasenas con scrypt y parametros OWASP (N=2^17, r=8, p=1),
 * guardados en el propio hash (scrypt$N$r$p$sal$hash), version asincrona y
 * verificacion retrocompatible con el formato antiguo (sal:hash con los
 * parametros por defecto de Node), que se rehace al entrar.
 *
 * Todas las contrasenas son sinteticas, generadas aqui.
 */
import { randomBytes, scryptSync } from 'crypto';
import {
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

const CLAVE = `Sintetica-${randomBytes(9).toString('base64url')}`;

describe('AUT-10 · scrypt con parametros en el hash', () => {
  it('los parametros por defecto son los de OWASP: N=2^17, r=8, p=1', () => {
    expect(PARAMETROS_SCRYPT).toEqual({ N: 2 ** 17, r: 8, p: 1 });
  });

  it('el hash nuevo es asincrono, lleva los parametros y verifica', async () => {
    const h = hashPassword(CLAVE);
    expect(h).toBeInstanceOf(Promise);
    const hash = await h;
    expect(hash).toMatch(/^scrypt\$131072\$8\$1\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]+$/);
    // Cabe en la columna passwordHash (VARCHAR(191) en MySQL/TiDB).
    expect(hash.length).toBeLessThan(191);
    expect(parametrosDelHash(hash)).toEqual({ N: 131072, r: 8, p: 1 });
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
      expect(espia.mock.calls[0][3]).toMatchObject({ N: 2 ** 17, r: 8, p: 1, maxmem: 128 * 2 ** 17 * 8 * 2 });
    } finally {
      espia.mockRestore();
    }
  });
});
