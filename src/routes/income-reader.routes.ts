import { Router, raw, json } from 'express';
import multer from 'multer';
import { incomeReaderController } from '../controllers/income-reader.controller';
import { authorize } from '../middleware/authorize.middleware';
import { exigirPlanAnterior } from '../middleware/planAnterior.middleware';
import { authMiddleware } from '../middleware/auth.middleware';
import { incomeReaderService } from '../services/income-reader.service';
import { HttpError } from '../utils/http-errors';

const router = Router({ mergeParams: true });

// Subida multipart (drag&drop web / foto movil): campo 'archivo', en memoria, 4 MB max.
// PENDIENTE BLOQUEADO no estaba aqui: faltaba este middleware por completo, por lo que
// req.file nunca llegaba a poblarse y extraerArchivo() fallaba siempre con
// "No archivo recibido" aunque el comentario decia "Soporta multipart (multer)".
// 4 MB: Vercel corta las peticiones de mas de ~4,5 MB (CFG-14).
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 4 * 1024 * 1024 } });

/**
 * Subir documento desde app móvil (foto).
 * POST /api/income-reader/mobile-upload
 * Soporta: multipart/form-data (multer) o binario crudo o JSON con base64
 */
router.post(
  '/mobile-upload',
  authorize('ventas:write'),
  upload.single('archivo'),
  incomeReaderController.subirDesdeMovil,
);

/**
 * Subir documento desde web (drag & drop).
 * POST /api/income-reader/web-upload
 */
router.post(
  '/web-upload',
  authorize('ventas:write'),
  upload.single('archivo'),
  incomeReaderController.subirDesdeWeb,
);

/**
 * Webhook para recibir facturas por email.
 * POST /api/income-reader/email-hook
 * Exige sesion, companyScope y ventas:write (crea documentos como /mobile-upload).
 */
router.post('/email-hook', authorize('ventas:write'), raw({ type: ['application/json', 'text/plain'], limit: '10mb' }), incomeReaderController.procesarDesdeEmail);

/**
 * Listar documentos pendientes de verificar.
 * GET /api/income-reader/pending
 */
router.get('/pending', authorize('ventas:read', 'contabilidad:read'), incomeReaderController.listarPendientes);

/**
 * Obtener configuración de email del lector.
 * GET /api/income-reader/config
 */
router.get('/config', authorize('ventas:read', 'contabilidad:read'), incomeReaderController.obtenerConfig);

/**
 * Crear/actualizar configuración de email del lector.
 * POST /api/income-reader/config
 */
router.post('/config', authorize('admin:empresa'), incomeReaderController.actualizarConfig);

/**
 * Obtener detalle de un documento.
 * GET /api/income-reader/:id
 */
router.get('/:id', authorize('ventas:read', 'contabilidad:read'), incomeReaderController.obtenerDetalle);

/**
 * Actualizar datos extraídos de un documento (correcciones manuales).
 * PUT /api/income-reader/:id
 */
router.put('/:id', authorize('ventas:write'), incomeReaderController.actualizar);

/**
 * Verificar documento y crear factura de ingreso.
 * POST /api/income-reader/:id/verify
 */
router.post('/:id/verify', authorize('ventas:write'), exigirPlanAnterior, incomeReaderController.verificar);

/**
 * Rechazar un documento.
 * POST /api/income-reader/:id/reject
 */
router.post('/:id/reject', authorize('ventas:write'), incomeReaderController.rechazar);

/**
 * Reintentar OCR de un documento en estado ERROR.
 * POST /api/companies/:companyId/income-reader/:id/reintent-ocr
 * Solo permitido si status = 'ERROR'
 */
router.post('/:id/reintent-ocr', authorize('ventas:write'), authMiddleware, async (req, res, next) => {
  try {
    const companyId = req.companyId as string;
    const { id } = req.params;
    const documento = await incomeReaderService.reintentarOCR(companyId, id);
    res.json({ ok: true, data: documento });
  } catch (err) {
    if (err instanceof HttpError) {
      res.status(err.statusCode).json({ error: err.message });
      return;
    }
    // Cualquier otro error (Prisma, OCR...) lo convierte errorMiddleware en un
    // 500 generico: su mensaje no llega al cliente.
    next(err);
  }
});

export default router;
