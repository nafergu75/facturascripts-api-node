import { RequestHandler } from 'express';
import { ZodError, ZodSchema } from 'zod';
import { badRequest } from '../utils/http-errors';

type Source = 'body' | 'query' | 'params';

/**
 * Valida req[source] contra un esquema Zod. En caso de error responde 400 con
 * el detalle de los campos. Si pasa, sustituye req[source] por los datos saneados.
 */
export function validate(schema: ZodSchema, source: Source = 'body'): RequestHandler {
  return (req, _res, next) => {
    const result = schema.safeParse(req[source]);
    if (!result.success) {
      return next(badRequest('Datos de entrada invalidos.', result.error.flatten().fieldErrors));
    }
    (req as unknown as Record<string, unknown>)[source] = result.data;
    return next();
  };
}

/** Mensaje en castellano del primer problema del esquema, con el campo (details.campo, como los servicios). */
function problemaDeEsquema(error: ZodError): { mensaje: string; campo: string } {
  const issue = error.issues[0];
  const ruta = issue.path.join('.');
  if (issue.code === 'unrecognized_keys') {
    const campo = ruta ? `${ruta}.${issue.keys[0]}` : issue.keys[0];
    return { campo, mensaje: `El campo «${campo}» no se admite aquí.` };
  }
  if (issue.code === 'too_big' && issue.origin === 'string') {
    return { campo: ruta, mensaje: `«${ruta}» admite ${issue.maximum} caracteres como mucho.` };
  }
  if (issue.code === 'too_big' && issue.origin === 'array') {
    return { campo: ruta, mensaje: `«${ruta}» admite ${issue.maximum} elementos como mucho.` };
  }
  if (issue.code === 'too_big' || issue.code === 'too_small') {
    return { campo: ruta, mensaje: `«${ruta}» se sale de los valores permitidos.` };
  }
  return { campo: ruta, mensaje: ruta ? `«${ruta}» no tiene un valor válido.` : 'Los datos enviados no tienen la forma esperada.' };
}

/**
 * SEG-07: valida el cuerpo contra un esquema estricto (sin campos de mas y con
 * longitudes maximas). No sustituye req.body: el servicio sigue normalizando y
 * dando sus mensajes; esto solo corta antes lo que no debe llegar. El 400 lleva
 * details.campo, como los de los servicios (la pantalla marca la casilla).
 */
export function validarCuerpo(schema: ZodSchema): RequestHandler {
  return (req, _res, next) => {
    const result = schema.safeParse(req.body ?? {});
    if (result.success) return next();
    const { mensaje, campo } = problemaDeEsquema(result.error);
    return next(badRequest(`Datos no válidos: ${mensaje}`, { campo }));
  };
}
