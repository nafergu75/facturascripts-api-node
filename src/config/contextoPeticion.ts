import { AsyncLocalStorage } from 'async_hooks';
import type { Request, RequestHandler } from 'express';

/**
 * Datos de la peticion HTTP en curso que la auditoria guarda (SEG-14): la IP
 * del cliente (req.ip, que con `trust proxy` es la del X-Forwarded-For que
 * pone el proxy) y su User-Agent. Viajan en un AsyncLocalStorage para que
 * registrarAuditoria los vea sin que cada llamada tenga que pasar `req`.
 *
 * Un stream (body-parser, multer) puede llamar a next() fuera del contexto:
 * por eso asyncHandler vuelve a entrar en el de la peticion antes del handler.
 */
export interface ContextoPeticion {
  ip?: string;
  userAgent?: string;
}

/** Largo de las columnas AuditLog.ip (IPv6 cabe en 45) y AuditLog.userAgent. */
export const MAX_IP = 45;
export const MAX_USER_AGENT = 255;

const almacen = new AsyncLocalStorage<ContextoPeticion>();

/** Sin caracteres de control (saltos de linea...) y cortado a `max`; vacio => undefined. */
function limpio(valor: unknown, max: number): string | undefined {
  if (typeof valor !== 'string') return undefined;
  // eslint-disable-next-line no-control-regex
  const texto = valor.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
  return texto || undefined;
}

/** IP y User-Agent de la peticion, ya cortados al largo de las columnas. */
export function contextoDe(req: Request): ContextoPeticion {
  return {
    ip: limpio(req.ip, MAX_IP),
    userAgent: limpio(req.headers?.['user-agent'], MAX_USER_AGENT),
  };
}

/** Ejecuta `fn` con el contexto de `req` (lo usa asyncHandler). */
export function enContextoDe<T>(req: Request, fn: () => T): T {
  return almacen.run(contextoDe(req), fn);
}

/** Middleware global: el resto de la peticion corre con su contexto. */
export const contextoPeticion: RequestHandler = (req, _res, next) => {
  almacen.run(contextoDe(req), next);
};

/** Contexto de la peticion en curso (undefined fuera de una peticion: crons, scripts). */
export function contextoActual(): ContextoPeticion | undefined {
  return almacen.getStore();
}
