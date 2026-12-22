import { Router, type RequestHandler } from 'express';
import multer from 'multer';
import { badRequest } from '../utils/http-errors';
import { legalConfigController } from '../controllers/legalConfig.controller';
import { authorize } from '../middleware/authorize.middleware';
import { validarCuerpo } from '../middleware/validation.middleware';
import { legalConfigSchema } from '../schemas/entradas.schemas';

// Montado bajo /companies/:companyId/legal-config (scoped: companyScope ya validó acceso).
const router = Router({ mergeParams: true });

router.get('/', legalConfigController.obtener);
// Los datos de la empresa (NIF, razon social, domicilio, registro...) los cambia solo el administrador.
router.put('/', authorize('admin:empresa'), validarCuerpo(legalConfigSchema), legalConfigController.actualizar);

// Logo de la empresa para las facturas (en memoria; el servicio comprueba tipo y tamano).
const subidaLogo = multer({ storage: multer.memoryStorage(), limits: { fileSize: 1024 * 1024 } });
/** Un logo de mas de 1 MB da un 400 con su limite (el 413 general anuncia los 4 MB de los documentos). */
const subirLogo: RequestHandler = (req, res, next) =>
  subidaLogo.single('logo')(req, res, (err?: unknown) =>
    next(err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE' ? badRequest('El logo no puede pasar de 1 MB.', { campo: 'logo' }) : err),
  );
router.get('/logo', legalConfigController.obtenerLogo);
router.put('/logo', authorize('contabilidad:write', 'ventas:write'), subirLogo, legalConfigController.guardarLogo);
router.delete('/logo', authorize('contabilidad:write', 'ventas:write'), legalConfigController.borrarLogo);

export default router;
