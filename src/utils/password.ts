import { randomBytes, randomInt, scrypt, timingSafeEqual } from 'crypto';
import type { ScryptOptions } from 'crypto';
import { promisify } from 'util';

/**
 * Hash/verify de contrasenas con scrypt (AUT-10).
 *
 * Formato: `scrypt$N$r$p$sal$hash` (sal y hash en base64url sin relleno). Los
 * parametros van en el propio hash: se pueden subir sin invalidar los que ya
 * hay, y cada hash se verifica con los suyos. Ocupa unos 127 caracteres (la
 * columna passwordHash es VARCHAR(191)).
 *
 * Formato antiguo (usuarios dados de alta antes de AUT-10): `salHex:hashHex`,
 * con los parametros por defecto de Node (N=16384, r=8, p=1) y la sal usada
 * como texto. Sigue validando, y el login lo rehace con los parametros
 * vigentes (verificarYMigrar).
 */

export interface ParametrosScrypt {
  N: number;
  r: number;
  p: number;
}

/**
 * Parametros vigentes: el minimo de OWASP (Password Storage Cheat Sheet) para
 * scrypt. Medido en la maquina de desarrollo (Node 24, 12 hilos): 342 ms por
 * hash y 128 MiB de memoria de scrypt (pico de RSS ~175 MiB con uno, ~560 MiB
 * con cuatro a la vez, que es el tamano del pool de libuv). En Vercel puede
 * tardar algo mas.
 */
export const PARAMETROS_SCRYPT: Readonly<ParametrosScrypt> = Object.freeze({ N: 2 ** 17, r: 8, p: 1 });

/** Parametros por defecto de Node: los del formato antiguo sal:hash. */
const PARAMETROS_ANTIGUOS: Readonly<ParametrosScrypt> = Object.freeze({ N: 16384, r: 8, p: 1 });

const LONGITUD_HASH = 64;
const LONGITUD_SAL = 16;

/**
 * Limites de lo que se acepta al LEER un hash: un valor raro en la BD no puede
 * hacer que el servidor reserve gigas de memoria o tarde minutos.
 */
const N_MAX = 2 ** 20;
const R_MAX = 32;
const P_MAX = 16;

/**
 * Memoria maxima que se le permite a scrypt: el doble de lo que necesita
 * (128*N*r). Sin esto, N=2^17 falla: el limite por defecto de Node es 32 MiB.
 */
function maxmemDe({ N, r }: ParametrosScrypt): number {
  return 128 * N * r * 2;
}

type ScryptPromesa = (pw: string, salt: Buffer | string, len: number, o: ScryptOptions) => Promise<Buffer>;

/**
 * scrypt asincrono (pool de libuv): no bloquea el bucle de eventos mientras
 * calcula. crypto.scrypt se promisifica en cada llamada (no se guarda la
 * version promisificada) para que los tests puedan espiarla.
 */
function scryptAsync(plain: string, salt: Buffer | string, params: ParametrosScrypt): Promise<Buffer> {
  const opciones: ScryptOptions = { N: params.N, r: params.r, p: params.p, maxmem: maxmemDe(params) };
  return (promisify(scrypt) as ScryptPromesa)(plain, salt, LONGITUD_HASH, opciones);
}

interface HashLeido {
  params: ParametrosScrypt;
  salt: Buffer | string;
  hash: Buffer;
  antiguo: boolean;
}

function parametrosValidos({ N, r, p }: ParametrosScrypt): boolean {
  const entero = (x: number) => Number.isSafeInteger(x) && x > 0;
  return entero(N) && entero(r) && entero(p) && N > 1 && N <= N_MAX && (N & (N - 1)) === 0 && r <= R_MAX && p <= P_MAX;
}

const DECIMAL = /^[1-9][0-9]{0,8}$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const HEX = /^[0-9a-fA-F]+$/;

function leerHash(stored: unknown): HashLeido | null {
  if (typeof stored !== 'string' || !stored) return null;
  if (stored.startsWith('scrypt$')) {
    const partes = stored.split('$');
    if (partes.length !== 6) return null;
    const [, n, r, p, sal, hash] = partes;
    if (![n, r, p].every((x) => DECIMAL.test(x)) || !BASE64URL.test(sal) || !BASE64URL.test(hash)) return null;
    const params = { N: Number(n), r: Number(r), p: Number(p) };
    if (!parametrosValidos(params)) return null;
    const hashBuf = Buffer.from(hash, 'base64url');
    const salBuf = Buffer.from(sal, 'base64url');
    if (hashBuf.length !== LONGITUD_HASH || salBuf.length === 0) return null;
    return { params, salt: salBuf, hash: hashBuf, antiguo: false };
  }
  // Formato antiguo: salHex:hashHex (la sal se usaba como texto, tal cual).
  const partes = stored.split(':');
  if (partes.length !== 2) return null;
  const [sal, hash] = partes;
  if (!sal || !hash || !HEX.test(hash)) return null;
  const hashBuf = Buffer.from(hash, 'hex');
  if (hashBuf.length !== LONGITUD_HASH) return null;
  return { params: { ...PARAMETROS_ANTIGUOS }, salt: sal, hash: hashBuf, antiguo: true };
}

/** Parametros con los que se hizo un hash (null si no es un hash valido). */
export function parametrosDelHash(stored: string): ParametrosScrypt | null {
  const leido = leerHash(stored);
  return leido ? { ...leido.params } : null;
}

/** ¿Hay que rehacer este hash? Si es del formato antiguo o sus parametros no son los vigentes. */
export function necesitaRehash(stored: string, vigentes: ParametrosScrypt = PARAMETROS_SCRYPT): boolean {
  const leido = leerHash(stored);
  if (!leido) return false;
  if (leido.antiguo) return true;
  return leido.params.N !== vigentes.N || leido.params.r !== vigentes.r || leido.params.p !== vigentes.p;
}

export async function hashPassword(plain: string, params: ParametrosScrypt = PARAMETROS_SCRYPT): Promise<string> {
  if (!parametrosValidos(params)) throw new Error('Parametros de scrypt no validos.');
  const salt = randomBytes(LONGITUD_SAL);
  const hash = await scryptAsync(plain, salt, params);
  return `scrypt$${params.N}$${params.r}$${params.p}$${salt.toString('base64url')}$${hash.toString('base64url')}`;
}

/** Comprueba la contrasena con los parametros del propio hash, en tiempo constante. */
export async function verifyPassword(plain: string, stored: string): Promise<boolean> {
  const leido = leerHash(stored);
  if (!leido) return false;
  const calculado = await scryptAsync(plain, leido.salt, leido.params);
  return calculado.length === leido.hash.length && timingSafeEqual(calculado, leido.hash);
}

/**
 * Hash que no es de nadie, con los parametros vigentes: sal y "hash"
 * aleatorios, sin calcular nada al cargar el modulo. Verificar contra el hace
 * el mismo trabajo que contra el hash de un usuario real ya migrado.
 */
const HASH_FICTICIO = [
  'scrypt',
  PARAMETROS_SCRYPT.N,
  PARAMETROS_SCRYPT.r,
  PARAMETROS_SCRYPT.p,
  randomBytes(LONGITUD_SAL).toString('base64url'),
  randomBytes(LONGITUD_HASH).toString('base64url'),
].join('$');

/**
 * Hace el mismo trabajo que verifyPassword contra un hash que no es de nadie y
 * devuelve siempre false (AUT-07). El login la usa cuando el correo no tiene
 * usuario o esta desactivado: asi tarda lo mismo y el tiempo no delata que
 * correos tienen cuenta.
 */
export async function verificarContraFicticio(plain: string): Promise<false> {
  await verifyPassword(plain, HASH_FICTICIO);
  return false;
}

/**
 * Verificacion del login (AUT-10). Si la contrasena es buena y el hash no es
 * del formato vigente, devuelve `nuevoHash` con los parametros vigentes para
 * que quien llama lo guarde. Con un hash antiguo y la contrasena mala se hace
 * ademas el trabajo de un hash vigente (verificarContraFicticio): asi una
 * cuenta sin migrar no responde mucho antes que un correo sin cuenta (AUT-07).
 */
export async function verificarYMigrar(plain: string, stored: string): Promise<{ ok: boolean; nuevoHash?: string }> {
  const ok = await verifyPassword(plain, stored);
  if (!necesitaRehash(stored)) return { ok };
  if (!ok) {
    await verificarContraFicticio(plain);
    return { ok: false };
  }
  return { ok: true, nuevoHash: await hashPassword(plain) };
}

/** Sin caracteres que se confunden al dictarlos o copiarlos a mano (0/O, 1/l/I). */
const ALFABETO = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';

/**
 * Contrasena provisional (la que genera el servidor al dar de alta un usuario o
 * al restablecer la de otro). crypto.randomInt elige cada caracter sin sesgo de
 * modulo. Cumple siempre las reglas de admin.service (validarContrasena): 16
 * caracteres y nunca un mismo caracter repetido (si saliera, se repite).
 */
export function generarContrasenaProvisional(longitud = 16): string {
  for (;;) {
    let c = '';
    for (let i = 0; i < longitud; i++) c += ALFABETO[randomInt(ALFABETO.length)];
    if (!/^(.)\1*$/.test(c)) return c;
  }
}

/** Dias que vale la contrasena provisional que pone un administrador. */
export const DIAS_CONTRASENA_PROVISIONAL = 7;

/** Fecha hasta la que vale una contrasena provisional puesta ahora. */
export function caducidadContrasenaProvisional(ahora: Date = new Date()): Date {
  return new Date(ahora.getTime() + DIAS_CONTRASENA_PROVISIONAL * 24 * 60 * 60 * 1000);
}

/**
 * ¿La contrasena provisional ya no vale? Solo si tiene que cambiarla y tiene
 * fecha de caducidad pasada. Sin fecha (NULL) no caduca: la propia, o cuando el
 * administrador solo pidio que cambiara la que ya tenia.
 */
export function contrasenaProvisionalCaducada(
  u: { debeCambiarContrasena?: boolean | null; contrasenaProvisionalHasta?: Date | null },
  ahora: Date = new Date(),
): boolean {
  return u.debeCambiarContrasena === true && u.contrasenaProvisionalHasta instanceof Date && u.contrasenaProvisionalHasta.getTime() <= ahora.getTime();
}

/** Mensaje (401) cuando la contrasena provisional ha caducado. */
export const MENSAJE_PROVISIONAL_CADUCADA = 'Tu contraseña provisional ha caducado. Pide al administrador que te genere otra.';
