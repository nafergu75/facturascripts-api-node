import { createHash } from 'crypto';
import { prisma } from '../config/database';
import { logger } from '../config/logger';

/**
 * Contadores de intentos COMPARTIDOS entre instancias (CFG-09, AUT-03).
 *
 * En Vercel cada instancia tiene su memoria: un limite en proceso (rateLimit)
 * se reparte entre instancias y no frena a quien lanza peticiones en paralelo.
 * Aqui la cuenta vive en la tabla LimiteIntento, con ventana fija por cubos:
 * clave = sha256(`${ambito}|${sujeto}|${cubo}`), cubo = floor(ahora / ventana).
 * Cada ventana es una fila nueva (nada se resetea) y la purga diaria borra las
 * caducadas. Con el hash la tabla no guarda correos en claro.
 *
 * Red de seguridad: si la tabla no existe en el cliente (tests con Prisma
 * simulado, esquema sin aplicar) o la base falla, se cuenta en memoria del
 * proceso con la misma clave y caducidad, con un aviso en el log. Nunca queda
 * peor que el limitador en proceso de antes.
 */

export interface DefinicionLimite {
  ambito: string;
  ventanaMs: number;
  max: number;
}

/**
 * Fallos de inicio de sesion por correo + IP: 10 en 15 minutos (AUT-06). Es el
 * corte duro: quien prueba contrasenas desde una IP queda fuera, pero el
 * titular sigue entrando desde la suya.
 */
export const LOGIN_CUENTA_IP: DefinicionLimite = { ambito: 'login-cuenta-ip', ventanaMs: 15 * 60_000, max: 10 };
/**
 * Fallos de inicio de sesion por correo, vengan de donde vengan: 50 en 15
 * minutos (AUT-06). Frena el ataque repartido entre muchas IP sin que diez
 * fallos de un tercero bloqueen al titular. Precio aceptado: con muchas IP se
 * pasa de 10 a 50 intentos por ventana contra una cuenta.
 */
export const LOGIN_CUENTA: DefinicionLimite = { ambito: 'login-cuenta', ventanaMs: 15 * 60_000, max: 50 };

/** Sujeto de LOGIN_CUENTA_IP. La ruta y el servicio tienen que usar el mismo. */
export function sujetoCuentaIp(email: string, ip: string | undefined): string {
  return `${email}|${ip ?? ''}`;
}
/** Contrasena actual erronea al cambiarla, por usuario: 10 en 15 minutos. */
export const CAMBIO_USUARIO: DefinicionLimite = { ambito: 'cambio-contrasena', ventanaMs: 15 * 60_000, max: 10 };
/** comprobar-correo y alta de usuarios, por usuario: 60 en 10 minutos. */
export const CORREOS_USUARIO: DefinicionLimite = { ambito: 'comprobar-correo', ventanaMs: 10 * 60_000, max: 60 };

/**
 * Lo que se ha reservado con sumarIntento. Quien sabe que el intento fue bueno
 * (contrasena correcta) lo devuelve con devolverIntento: asi la cuenta solo
 * guarda fallos sin depender de nada que corra despues de responder.
 */
export interface Reserva {
  clave: string;
  caducaEn: Date;
  /** Contado en la memoria del proceso (la base no estaba disponible). */
  enMemoria: boolean;
}

export interface ResultadoIntento {
  intentos: number;
  retryAfterS: number;
  reserva: Reserva;
}

export function normalizarSujeto(s: string): string {
  return String(s ?? '').trim().toLowerCase();
}

export function claveLimite(ambito: string, sujeto: string, ventanaMs: number, ahora: number): { clave: string; caducaEn: Date } {
  const cubo = Math.floor(ahora / ventanaMs);
  const clave = createHash('sha256').update(`${ambito}|${normalizarSujeto(sujeto)}|${cubo}`).digest('hex');
  return { clave, caducaEn: new Date((cubo + 1) * ventanaMs) };
}

const segundosHasta = (caducaEn: Date, ahora: number) => Math.max(1, Math.ceil((caducaEn.getTime() - ahora) / 1000));

// ---------------------------------------------------------------------------
// Base de datos (con comprobacion de que el cliente tiene la tabla)
// ---------------------------------------------------------------------------

type Fila = { intentos: number };
interface ClienteLimite {
  upsert(args: unknown): Promise<Fila>;
  update(args: unknown): Promise<Fila>;
  updateMany(args: unknown): Promise<{ count: number }>;
  findUnique(args: unknown): Promise<Fila | null>;
  deleteMany(args: unknown): Promise<{ count: number }>;
}

function cliente(): ClienteLimite | null {
  const c = (prisma as unknown as { limiteIntento?: Partial<ClienteLimite> }).limiteIntento;
  return c && typeof c.upsert === 'function' ? (c as ClienteLimite) : null;
}

const codigoDe = (err: unknown): string | undefined => (err as { code?: unknown } | null)?.code as string | undefined;

/** Aviso sin el sujeto (puede ser un correo): solo el ambito y el tipo de error. */
function avisarMemoria(ambito: string, err?: unknown): void {
  logger.warn('[limite] contador compartido no disponible; uso memoria', {
    ambito,
    ...(err ? { error: (err as { name?: string })?.name ?? 'Error', code: codigoDe(err) } : {}),
  });
}

// ---------------------------------------------------------------------------
// Memoria del proceso (red de seguridad)
// ---------------------------------------------------------------------------

const memoria = new Map<string, { intentos: number; caducaEn: number }>();
let ultimaPurgaMemoria = 0;
const PURGA_MEMORIA_MS = 60_000;

/** Barrido de lo caducado, como mucho una vez por minuto (como rateLimit). */
function purgarMemoria(ahora: number, forzar = false): number {
  if (!forzar && ahora - ultimaPurgaMemoria < PURGA_MEMORIA_MS) return 0;
  ultimaPurgaMemoria = ahora;
  let n = 0;
  for (const [clave, v] of memoria) {
    if (v.caducaEn <= ahora) {
      memoria.delete(clave);
      n++;
    }
  }
  return n;
}

function sumarEnMemoria(clave: string, caducaEn: Date, ahora: number): number {
  purgarMemoria(ahora);
  const previa = memoria.get(clave);
  const intentos = (previa && previa.caducaEn > ahora ? previa.intentos : 0) + 1;
  memoria.set(clave, { intentos, caducaEn: caducaEn.getTime() });
  return intentos;
}

// ---------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------

/**
 * Suma un intento y devuelve el total de la ventana. El incremento es atomico
 * en la base (`SET intentos = intentos + 1`). Prisma con MySQL hace el upsert
 * como lectura + escritura: si dos instancias crean la fila a la vez, una
 * recibe P2002 y reintenta una vez con update.
 */
export async function sumarIntento(ambito: string, sujeto: string, ventanaMs: number, ahora: number = Date.now()): Promise<ResultadoIntento> {
  const { clave, caducaEn } = claveLimite(ambito, sujeto, ventanaMs, ahora);
  const retryAfterS = segundosHasta(caducaEn, ahora);
  const db = cliente();
  if (db) {
    try {
      const fila = await db.upsert({
        where: { clave },
        create: { clave, intentos: 1, caducaEn },
        update: { intentos: { increment: 1 } },
      });
      return { intentos: fila.intentos, retryAfterS, reserva: { clave, caducaEn, enMemoria: false } };
    } catch (err) {
      if (codigoDe(err) === 'P2002') {
        try {
          const fila = await db.update({ where: { clave }, data: { intentos: { increment: 1 } } });
          return { intentos: fila.intentos, retryAfterS, reserva: { clave, caducaEn, enMemoria: false } };
        } catch (err2) {
          avisarMemoria(ambito, err2);
        }
      } else {
        avisarMemoria(ambito, err);
      }
    }
  } else {
    avisarMemoria(ambito);
  }
  return { intentos: sumarEnMemoria(clave, caducaEn, ahora), retryAfterS, reserva: { clave, caducaEn, enMemoria: true } };
}

/** Intentos de la ventana actual, sin sumar. Sin fila, 0. */
export async function intentosActuales(
  ambito: string,
  sujeto: string,
  ventanaMs: number,
  ahora: number = Date.now(),
): Promise<{ intentos: number; retryAfterS: number }> {
  const { clave, caducaEn } = claveLimite(ambito, sujeto, ventanaMs, ahora);
  const retryAfterS = segundosHasta(caducaEn, ahora);
  const db = cliente();
  if (db) {
    try {
      const fila = await db.findUnique({ where: { clave } });
      return { intentos: fila?.intentos ?? 0, retryAfterS };
    } catch (err) {
      avisarMemoria(ambito, err);
    }
  }
  const m = memoria.get(clave);
  return { intentos: m && m.caducaEn > ahora ? m.intentos : 0, retryAfterS };
}

/**
 * Devuelve un intento reservado (el intento fue bueno). Nunca lanza: si falla,
 * el intento queda contado, que es lo estricto.
 */
export async function devolverIntento(reserva: Reserva | undefined | null): Promise<void> {
  if (!reserva) return;
  if (reserva.enMemoria) {
    const m = memoria.get(reserva.clave);
    if (m && m.intentos > 0) m.intentos--;
    return;
  }
  const db = cliente();
  if (!db) return;
  try {
    await db.updateMany({ where: { clave: reserva.clave, intentos: { gt: 0 } }, data: { intentos: { decrement: 1 } } });
  } catch (err) {
    logger.warn('[limite] no se ha podido devolver un intento', { error: (err as { name?: string })?.name ?? 'Error' });
  }
}

/**
 * Purga diaria: borra las filas caducadas. Tolera que el cliente no tenga la
 * tabla (devuelve 0). Barre tambien la memoria del proceso.
 */
export async function purgarLimites(ahora: Date = new Date()): Promise<number> {
  purgarMemoria(ahora.getTime(), true);
  const db = cliente();
  if (!db) return 0;
  const r = await db.deleteMany({ where: { caducaEn: { lt: ahora } } });
  return r.count;
}
