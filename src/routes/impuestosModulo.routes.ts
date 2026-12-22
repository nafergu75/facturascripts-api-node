import { Router, type RequestHandler } from 'express';
import multer from 'multer';
import { impuestosModuloController as c } from '../controllers/impuestosModulo.controller';
import { borradoresAeatController as b } from '../controllers/borradoresAeat.controller';
import { authorize } from '../middleware/authorize.middleware';
import { badRequest } from '../utils/http-errors';
import { MAX_JUSTIFICANTE_FUERA_APP } from '../services/impuestosModulo.service';

/**
 * Modulo "Impuestos" (montado en /companies/:companyId/impuestos). Flujo Quipu:
 * lista (vigente/expirado/omitido/presentado) -> editar (recalcular/guardar) ->
 * listo para presentar -> TXT AEAT + copia PDF. Protegido con authMiddleware +
 * companyScope (router padre) + impuestos:read/write.
 */
const router = Router({ mergeParams: true });

/**
 * Justificante opcional de «presentado fuera de la app» (ARI-11): multipart,
 * campo "justificante", 4 MB como mucho. Sin multipart no hace nada (JSON vacío
 * sigue valiendo). Que sea un PDF lo comprueba el servicio por el contenido.
 */
const subidaJustificante = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_JUSTIFICANTE_FUERA_APP, files: 1 } });
const justificanteOpcional: RequestHandler = (req, res, next) =>
  subidaJustificante.single('justificante')(req, res, (err: unknown) => {
    if (err instanceof multer.MulterError) {
      return next(badRequest(err.code === 'LIMIT_FILE_SIZE' ? 'El justificante ocupa más de 4 MB.' : `Fichero no válido (${err.code}).`, { campo: 'justificante' }));
    }
    next(err as Error | undefined);
  });

// Lista del calendario fiscal. ?ejercicio=&tab=activos|omitidos|presentados
router.get('/modelos', authorize('impuestos:read'), c.listar);
router.get('/modelos/:modeloId', authorize('impuestos:read'), c.detalle);

// "Recalcular importes" (autorrelleno; guarda automaticamente, pisa lo manual)
router.post('/modelos/:modeloId/recalcular', authorize('impuestos:write'), c.recalcular);
// "Guardar" (conserva ediciones manuales; origen manual-mixto)
router.put('/modelos/:modeloId', authorize('impuestos:write'), c.guardar);

// Estados (pestanas del video)
router.post('/modelos/:modeloId/omitir', authorize('impuestos:write'), c.omitir);
router.post('/modelos/:modeloId/recuperar', authorize('impuestos:write'), c.recuperar);
router.post('/modelos/:modeloId/listo-para-presentar', authorize('impuestos:write'), c.listoParaPresentar);
router.post('/modelos/:modeloId/no-presentado', authorize('impuestos:write'), c.noPresentado);
// Presentado fuera de la app (gestoria, sede): un modelo o todo lo terminado de un ejercicio.
router.post('/modelos/:modeloId/presentado-fuera-app', authorize('impuestos:write'), justificanteOpcional, c.presentadoFueraApp);
router.post('/ejercicios/:ejercicio/presentado-fuera-app', authorize('impuestos:write'), c.ejercicioPresentadoFueraApp);

// Descargas
router.get('/modelos/:modeloId/txt', authorize('impuestos:read'), c.txt);
router.get('/modelos/:modeloId/pdf', authorize('impuestos:read'), c.pdf);
// Justificante PDF adjuntado al marcarlo como presentado fuera de la app (ARI-11).
router.get('/modelos/:modeloId/justificante', authorize('impuestos:read'), c.justificanteFueraApp);

// Excel de ingresos/gastos para validar antes de presentar. ?ejercicio=&periodo=Q1|1T|0A
router.get('/ingresos-gastos/excel', authorize('impuestos:read'), c.excelIngresosGastos);

// Calculo directo de casillas oficiales (sin tocar borradores guardados).
// ?model_type=303|111&year=2026&period=1T
router.get('/calculate', authorize('impuestos:read'), c.calculate);
// PDF a partir de un JSON de casillas (p.ej. editadas en el front).
router.post('/generate-pdf', authorize('impuestos:read'), c.generatePdf);

// Borradores del 347, 390 y 200 con el diseño oficial de la AEAT: casillas en
// pantalla y fichero importable en la sede, del mismo cálculo. ?ejercicio=2027
router.get('/borradores/:modelo', authorize('impuestos:read'), b.borrador);
router.get('/borradores/:modelo/fichero', authorize('impuestos:read'), b.fichero);

export default router;
