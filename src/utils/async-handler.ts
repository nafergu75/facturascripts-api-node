import { NextFunction, Request, RequestHandler, Response } from 'express';
import { enContextoDe } from '../config/contextoPeticion';

/**
 * Envuelve un handler async y reenvia cualquier rechazo al middleware de error.
 * Lo ejecuta con el contexto de la peticion (IP y User-Agent para la auditoria,
 * SEG-14): un parser de streams (multer) puede haberlo perdido por el camino.
 */
export function asyncHandler(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>,
): RequestHandler {
  return (req, res, next) => {
    enContextoDe(req, () => Promise.resolve(fn(req, res, next)).catch(next));
  };
}
