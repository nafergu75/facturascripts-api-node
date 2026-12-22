import { ErrorRequestHandler, RequestHandler } from 'express';
import multer from 'multer';
import { HttpError } from '../utils/http-errors';
import { logger } from '../config/logger';
import { config } from '../config/env';
import { errorFalloBD, QUE_HACER_GENERICO } from '../utils/errores-bd';

/** Handler para rutas no encontradas (404). */
export const notFoundHandler: RequestHandler = (req, res) => {
  res.status(404).json({
    message: `Ruta no encontrada: ${req.method} ${req.originalUrl}`,
    statusCode: 404,
  });
};

/** Fichero por encima del limite de multer de la ruta (4 MB en las subidas de documentos). */
export const MENSAJE_FICHERO_GRANDE = 'El fichero pesa demasiado: el máximo son 4 MB por fichero. Redúcelo o comprímelo antes de subirlo.';
/**
 * Cuerpo JSON o de formulario por encima del limite del parser. El limite
 * cambia por ruta (SEG-07: 1 MB en general, 4,5 MB en las subidas): se dice el
 * de la ruta, que body-parser deja en err.limit (bytes).
 */
export function mensajeCuerpoGrande(limiteBytes?: unknown): string {
  const mb = typeof limiteBytes === 'number' && limiteBytes > 0 ? Math.round((limiteBytes / (1024 * 1024)) * 10) / 10 : null;
  return mb === null ? 'La petición es demasiado grande.' : `La petición es demasiado grande: el máximo son ${String(mb).replace('.', ',')} MB.`;
}

/**
 * CFG-14: los limites de subida (multer) y del cuerpo (body-parser) son un 413
 * con el motivo en castellano, no un 500 «Error interno del servidor».
 */
function traducirLimite(err: unknown): HttpError | null {
  if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') return new HttpError(413, MENSAJE_FICHERO_GRANDE);
  const e = err as { type?: unknown; limit?: unknown } | null;
  if (e?.type === 'entity.too.large') return new HttpError(413, mensajeCuerpoGrande(e.limit));
  return null;
}

/** Manejador global de errores. Responde JSON { message, statusCode }. */
export const errorMiddleware: ErrorRequestHandler = (errEntrada, req, res, _next) => {
  const errOriginal = traducirLimite(errEntrada) ?? errEntrada;
  // Un fallo de la base de datos (tiempo agotado, sin conexion, transaccion
  // caducada...) que nadie ha traducido antes: la persona lee la causa en
  // castellano y que hacer, con un 503 si es pasajero, nunca «Error interno del
  // servidor». errorFalloBD deja el detalle tecnico en el log.
  const deBD =
    errOriginal instanceof HttpError ? null : errorFalloBD(errOriginal, QUE_HACER_GENERICO, `atender ${req.method} ${req.originalUrl.split('?')[0]}`);
  const err = deBD ?? errOriginal;
  const isHttp = err instanceof HttpError;
  const statusCode = isHttp ? err.statusCode : 500;
  const rawMessage = err instanceof Error ? err.message : 'Error interno del servidor';

  if (statusCode >= 500 && !deBD) {
    // El detalle interno (mensaje + stack) se registra en servidor, NUNCA se
    // devuelve al cliente: evita filtrar rutas, SQL, nombres de tabla, etc.
    // Solo nombre, codigo, mensaje y stack: el objeto entero puede llevar
    // cabeceras, config de axios o meta con valores (SEG-15).
    const e = err as { name?: unknown; code?: unknown; stack?: unknown };
    logger.error(`Unhandled error: ${rawMessage}`, { name: e?.name, code: e?.code, message: rawMessage, stack: e?.stack });
  }

  // Para errores 5xx exponemos un mensaje generico (OWASP: no leak de internals).
  // Los errores HttpError (4xx) si llevan su mensaje, son intencionados y seguros.
  const message = isHttp ? rawMessage : 'Error interno del servidor';

  const body: Record<string, unknown> = { message, statusCode };
  if (isHttp && err.details !== undefined) {
    body.details = err.details;
  }

  res.status(statusCode).json(body);
};
