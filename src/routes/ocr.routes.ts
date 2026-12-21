/**
 * OCR Routes
 * Rutas para procesamiento de OCR de facturas con iLovePDF
 */

import { RequestHandler, Router } from 'express';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import ocrController from '../controllers/ocr.controller';
import ILovePDFConfig from '../config/ilovepdf.config';
import { authorize } from '../middleware/authorize.middleware';
import { detectarTipo } from '../utils/archivo-subido';
import { badRequest, HttpError } from '../utils/http-errors';

// mergeParams: sin el, req.params.companyId llega undefined (montado bajo /companies/:companyId).
const router = Router({ mergeParams: true });

// Configurar multer para uploads de PDFs. La carpeta se crea en la primera
// subida, no al cargar el modulo (en serverless el disco es de solo lectura).
const uploadsDir = ILovePDFConfig.paths.tempUpload;

/**
 * Tamano maximo de un PDF de factura (SEG-12; antes 150 MB a disco). 4 MB:
 * Vercel corta las peticiones de mas de ~4,5 MB (CFG-14).
 */
const TAMANO_MAXIMO_PDF = 4 * 1024 * 1024;

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    fs.mkdir(uploadsDir, { recursive: true }, (err) => cb(err ?? null, uploadsDir));
  },
  filename: (req, file, cb) => {
    const timestamp = Date.now();
    const random = Math.random().toString(36).substr(2, 9);
    const ext = path.extname(file.originalname);
    const name = path.basename(file.originalname, ext);
    cb(null, `${name}_${timestamp}_${random}${ext}`);
  },
});

const upload = multer({
  storage,
  limits: {
    fileSize: TAMANO_MAXIMO_PDF,
  },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (['.pdf'].includes(ext)) {
      cb(null, true);
    } else {
      cb(badRequest('Solo se admiten ficheros PDF.'));
    }
  },
});

/**
 * Sube el PDF y comprueba su contenido (bytes %PDF) antes de crear nada: la
 * extension la elige el cliente. Si no es un PDF, se borra y responde 400.
 */
const subirPdf: RequestHandler = (req, res, next) => {
  upload.single('file')(req, res, (err?: unknown) => {
    if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
      return next(new HttpError(413, 'El PDF no puede pasar de 4 MB.'));
    }
    if (err) return next(err);
    if (!req.file) return next();
    const cabecera = Buffer.alloc(8);
    try {
      const fd = fs.openSync(req.file.path, 'r');
      try {
        fs.readSync(fd, cabecera, 0, cabecera.length, 0);
      } finally {
        fs.closeSync(fd);
      }
    } catch (e) {
      return next(e);
    }
    if (detectarTipo(cabecera) !== 'application/pdf') {
      fs.rmSync(req.file.path, { force: true });
      return next(badRequest('El fichero no es un PDF válido.'));
    }
    return next();
  });
};

/**
 * POST /companies/ocr/invoices
 * Procesa un PDF de factura con OCR
 *
 * Body (multipart/form-data):
 *   - file: archivo PDF
 *   - invoiceType: 'expense' | 'income' (opcional, default: 'expense')
 *   - language: código de idioma (opcional, default: 'es')
 *   - source: 'email' | 'manual' | 'api' (opcional, default: 'manual')
 *
 * Response:
 * {
 *   "ok": true,
 *   "data": {
 *     "ocrText": "texto extraído del PDF",
 *     "pages": 1,
 *     "originalFileName": "factura_123.pdf",
 *     "processingTime": 5,
 *     "invoiceType": "expense",
 *     "charCount": 2500
 *   }
 * }
 */
router.post(
  '/ocr/invoices',
  authorize('compras:write', 'ventas:write'),
  subirPdf,
  ocrController.processInvoiceOcr.bind(ocrController)
);

/**
 * GET /companies/ocr/status
 * Obtiene información sobre el estado del servicio OCR
 *
 * Response:
 * {
 *   "ok": true,
 *   "data": {
 *     "service": "iLovePDF",
 *     "status": "operational",
 *     "limits": { ... },
 *     "account": { ... },
 *     "diskUsage": { ... }
 *   }
 * }
 */
router.get('/ocr/status', authorize('compras:read', 'ventas:read', 'contabilidad:read'), ocrController.getOCRStatus.bind(ocrController));

/**
 * POST /companies/ocr/cleanup
 * Limpia archivos temporales antiguos
 * Requiere autenticación de admin
 *
 * Body (opcional):
 * {
 *   "daysOld": 7  (archivos más antiguos que esto serán eliminados)
 * }
 *
 * Response:
 * {
 *   "ok": true,
 *   "data": {
 *     "deleted": 5,
 *     "failed": 0,
 *     "timestamp": "2026-07-18T..."
 *   }
 * }
 */
router.post(
  '/ocr/cleanup',
  // Borra temporales de TODAS las empresas: solo el administrador de la plataforma.
  authorize('admin:global'),
  ocrController.cleanupTemporaryFiles.bind(ocrController)
);

export default router;
