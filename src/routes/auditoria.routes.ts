import { Router } from 'express';
import { authorize } from '../middleware/authorize.middleware';
import { asyncHandler } from '../utils/async-handler';
import { sendOk } from '../utils/response';
import { badRequest } from '../utils/http-errors';
import { listarAuditoria, MAX_FILAS_AUDITORIA } from '../services/auditoria.service';

// Montado bajo /companies/:companyId/auditoria (scoped). Solo lectura y solo
// para el administrador de la empresa (o el admin global), SEG-14.
const router = Router({ mergeParams: true });

const TAKE_POR_DEFECTO = 50;

/** Entero de la query dentro de [min, max]; ausente => porDefecto; si no, 400. */
function enteroDeQuery(valor: unknown, nombre: string, porDefecto: number, min: number, max: number): number {
  if (valor === undefined) return porDefecto;
  const n = typeof valor === 'string' && /^\d+$/.test(valor) ? Number(valor) : NaN;
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw badRequest(`${nombre} tiene que ser un número entero entre ${min} y ${max}.`);
  }
  return n;
}

router.get(
  '/',
  authorize('admin:empresa'),
  asyncHandler(async (req, res) => {
    const take = enteroDeQuery(req.query.take, 'take', TAKE_POR_DEFECTO, 1, MAX_FILAS_AUDITORIA);
    const skip = enteroDeQuery(req.query.skip, 'skip', 0, 0, Number.MAX_SAFE_INTEGER);
    sendOk(res, await listarAuditoria(req.companyId!, { take, skip }));
  }),
);

export default router;
