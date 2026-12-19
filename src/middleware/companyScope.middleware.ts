import { RequestHandler } from 'express';
import { badRequest, forbidden, notFound, unauthorized } from '../utils/http-errors';
import { config } from '../config/env';
import { prisma } from '../config/database';
import { logger } from '../config/logger';

/**
 * Control de acceso multiempresa.
 *
 * 1. Obtiene companyId (prioriza params, luego query, luego body).
 * 2. Comprueba que ese companyId esta en la lista de empresas del usuario
 *    autenticado (req.user.companies). Si no, responde 403. Esa lista (y
 *    esAdminGlobal) son los de la BD en este momento, no los del token:
 *    authMiddleware los sustituye en cada peticion.
 * 3. Adjunta el companyId normalizado a req.companyId.
 * 4. Si es el admin global en una empresa de la que no es miembro, comprueba
 *    que existe (404 si no).
 *
 * Requiere que authMiddleware se haya ejecutado antes (necesita req.user).
 */
export const companyScope: RequestHandler = (req, _res, next) => {
  if (!req.user) {
    return next(unauthorized('Usuario no autenticado.'));
  }

  const raw =
    (req.params.companyId as string | undefined) ??
    (req.query.companyId as string | undefined) ??
    (req.body?.companyId as string | undefined);

  if (!raw) {
    return next(badRequest('Falta companyId (en params, query o body).'));
  }

  const companyId = String(raw);

  // El admin GLOBAL puede acceder a cualquier empresa valida; el resto, solo a
  // las empresas de su token (memberships).
  // Solo con el atajo de desarrollo explicito se acepta cualquier companyId.
  if (!req.user.esAdminGlobal && !req.user.companies.includes(companyId)) {
    if (!config.allowInsecureDevAuth) {
      return next(forbidden('El usuario no tiene acceso a esta empresa.', { companyId }));
    }
  }

  req.companyId = companyId;

  // El admin global entra en empresas de las que no es miembro: hay que
  // comprobar que existen, o cada servicio actuaria a su manera con un id
  // inventado (listas vacias, o filas creadas sobre la marcha como LegalConfig).
  // Los demas ya vienen filtrados: req.user.companies son sus empresas ACTIVAS
  // de la BD (sesionDeBd).
  if (req.user.esAdminGlobal && !req.user.companies.includes(companyId)) {
    prisma.company
      .findUnique({ where: { id: companyId }, select: { id: true } })
      .then(
        (c) => (c ? next() : next(notFound('Esa empresa no existe.', { companyId }))),
        // Sin poder comprobarla no se sigue con un id sin verificar (la BD
        // estara caida y la ruta fallaria igual). then(ok, error) y no .catch:
        // asi no se recogen los errores del resto de la cadena.
        (e: unknown) => {
          logger.warn('[companyScope] No se pudo comprobar la empresa', { error: e instanceof Error ? e.name : 'Error' });
          next(e);
        },
      );
    return;
  }
  return next();
};
