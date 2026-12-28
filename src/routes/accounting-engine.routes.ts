/**
 * RUTAS DE CONTABILIZACIÓN - /api/accounting/*
 *
 * Endpoints para:
 * - Contabilizar facturas (automático/manual)
 * - Listar asientos
 * - Obtener detalle de asiento
 * - Aprobar asientos
 * - Recalcular asientos
 * - Ajustar líneas
 * - Asiento manual (MC-01): crear y corregir un borrador, y anularlo
 *   (contabilizarlo es aprobarlo)
 */

import { Router, Request, Response } from 'express';
import { accountingEngineController } from '../controllers/accounting-engine.controller';
import { authorize } from '../middleware/authorize.middleware';
import { authMiddleware } from '../middleware/auth.middleware';
import { validarCuerpo, validate } from '../middleware/validation.middleware';
import { contabilizarQuerySchema } from '../schemas/accounting-engine.schemas';
import { anularAsientoManualSchema, asientoManualSchema } from '../schemas/entradas.schemas';
import { HttpError } from '../utils/http-errors';
import { logger } from '../config/logger';
import { autorizado } from '../services/rbac.service';
import type { LectorContable } from '../services/nominas/lecturaAgrupada';
import { anularAsientoManual, crearAsientoManual, editarAsientoManual } from '../services/asientosManuales.service';
import { errorFalloBD, QUE_HACER_GENERICO } from '../utils/errores-bd';
import { consultaListadoAsientos, MAX_LISTADO_SIN_PAGINAR } from '../utils/listadoAsientos';

// mergeParams: hereda :companyId del router padre (/companies/:companyId/accounting).
export const accountingEngineRoutes = Router({ mergeParams: true });

/**
 * D22: a quien tiene Contabilidad y no Nóminas, los asientos de nómina le llegan
 * agrupados por mes. Toda ruta que enseñe asientos tiene que pasarlo.
 */
const lectorDe = (req: Request): LectorContable => ({ verNominas: !!req.user && autorizado(req.user, req.params.companyId, ['nominas:read']) });

/**
 * Respuesta de error de estas rutas ({ error, message, statusCode, details }: la
 * forma comun de error.middleware mas `error`, que es lo que leia la pantalla y
 * se conserva): un HttpError, con su
 * codigo y sus details; un fallo de la base de datos que nadie haya traducido,
 * con el 503 claro (utils/errores-bd), nunca un 400 con el texto de Prisma; el
 * resto (error no previsto), 500 con un texto generico y el detalle solo en el
 * log, como hace error.middleware (AUTZA-10).
 */
function responderError(req: Request, res: Response, err: unknown): void {
  const e = err instanceof HttpError ? err : errorFalloBD(err, QUE_HACER_GENERICO, `atender ${req.method} ${req.originalUrl.split('?')[0]}`) ?? err;
  if (!(e instanceof HttpError)) {
    const x = e as { name?: unknown; code?: unknown; message?: unknown; stack?: unknown };
    logger.error(`Unhandled error en ${req.method} ${req.originalUrl.split('?')[0]}`, { name: x?.name, code: x?.code, message: x?.message ?? String(e), stack: x?.stack });
    res.status(500).json({ error: 'Error interno del servidor', message: 'Error interno del servidor', statusCode: 500 });
    return;
  }
  const statusCode = e.statusCode;
  const message = e.message;
  // Los details (p. ej. { motivo: 'periodo_bloqueado', enlace } o { codigo: 'FALLO_BD' }) dicen a la pantalla que hacer.
  const details = e instanceof HttpError && e.details !== undefined ? { details: e.details } : {};
  res.status(statusCode).json({ error: message, message, statusCode, ...details });
}

/**
 * POST /api/companies/:companyId/accounting/contabilizar/:invoiceId
 *
 * Contabilizar factura manualmente (o disparar automático nuevamente)
 *
 * Query params:
 *   - tipo: 'INGRESO' | 'GASTO' (REQUERIDO)
 *   - mode: 'AUTO' | 'MANUAL' (default: AUTO)
 *
 * Response:
 *   { journalEntryId, estado: 'DRAFT' | 'PENDING_REVIEW', advertencias?: [] }
 */
accountingEngineRoutes.post(
  '/contabilizar/:invoiceId',
  authMiddleware,
  authorize('contabilidad:write'),
  validate(contabilizarQuerySchema, 'query'),
  async (req: Request, res: Response) => {
    try {
      const { companyId, invoiceId } = req.params;
      const { tipo, mode = 'AUTO' } = req.query;

      const resultado =
        String(tipo) === 'INGRESO'
          ? await accountingEngineController.contabilizarFacturaIngreso(
              companyId,
              invoiceId,
              (mode as 'AUTO' | 'MANUAL') || 'AUTO'
            )
          : await accountingEngineController.contabilizarFacturaGasto(
              companyId,
              invoiceId,
              (mode as 'AUTO' | 'MANUAL') || 'AUTO'
            );

      res.json(resultado);
    } catch (err) {
      responderError(req, res, err);
    }
  }
);

/**
 * GET /api/companies/:companyId/accounting/journal-entries
 *
 * Listar asientos con filtros (CAL-03)
 *
 * Query params:
 *   - estado: uno o varios separados por comas: DRAFT, PENDING_REVIEW, POSTED,
 *     REVERSED o SUSTITUIDO (p. ej. estado=DRAFT,PENDING_REVIEW)
 *   - desde: YYYY-MM-DD (fecha inicio)
 *   - hasta: YYYY-MM-DD (fecha fin, el dia entero)
 *   - origen: 'FACTURA_INGRESO' | 'FACTURA_GASTO' | ...
 *   - page / limit: paginado (50 por pagina por defecto, 200 como mucho)
 *
 * Response:
 *   - con page o limit: { items, total, limit, offset, page }; primero los que
 *     esperan aprobacion y, dentro de cada estado, de mas nuevo a mas antiguo.
 *     Las lineas de cada asiento llevan solo debe y haber.
 *   - sin page ni limit (modo antiguo): JournalEntry[] con las lineas completas,
 *     de mas nuevo a mas antiguo y como mucho MAX_LISTADO_SIN_PAGINAR (1.000).
 *     Si se recorta, la cabecera X-Listado-Recortado lo deja como traza (no la
 *     lee nadie: un frontend de otro origen no la ve sin Access-Control-Expose-Headers).
 *   - estado o fecha no validos: 400.
 *   - sin permiso de Nominas (D22), los asientos de nomina van agrupados por mes
 *     («nominas-2026-03-NOMINA-POSTED»): paginado, al final; sin paginar, en su fecha.
 */
accountingEngineRoutes.get(
  '/journal-entries',
  authMiddleware,
  authorize('contabilidad:read'),
  async (req: Request, res: Response) => {
    try {
      const { companyId } = req.params;
      const { filtros, pagina } = consultaListadoAsientos(req.query as Record<string, unknown>);
      if (pagina) {
        res.json(await accountingEngineController.listarAsientosPagina(companyId, filtros, pagina, lectorDe(req)));
        return;
      }
      const { asientos, recortado } = await accountingEngineController.listarAsientosConTope(companyId, filtros, MAX_LISTADO_SIN_PAGINAR, lectorDe(req));
      if (recortado) res.setHeader('X-Listado-Recortado', String(MAX_LISTADO_SIN_PAGINAR));
      res.json(asientos);
    } catch (err) {
      responderError(req, res, err);
    }
  }
);

/**
 * POST /api/companies/:companyId/accounting/journal-entries
 *
 * Asiento manual (MC-01): lo crea como BORRADOR (numero AJUSTE-NNNNN).
 * Body: { fecha, descripcion, lineas: [{ cuenta, debe, haber, concepto? }] }
 * Response 201: { journalEntryId, numeroAsiento, estado: 'DRAFT', avisos }
 */
accountingEngineRoutes.post('/journal-entries', authMiddleware, authorize('contabilidad:write'), validarCuerpo(asientoManualSchema), async (req: Request, res: Response) => {
  try {
    res.status(201).json(await crearAsientoManual(req.params.companyId, req.body, req.user?.userId ?? 'unknown'));
  } catch (err) {
    responderError(req, res, err);
  }
});

/**
 * PUT /api/companies/:companyId/accounting/journal-entries/:journalEntryId
 *
 * Cambia un borrador de asiento manual entero (mismo cuerpo que el alta).
 */
accountingEngineRoutes.put('/journal-entries/:journalEntryId', authMiddleware, authorize('contabilidad:write'), validarCuerpo(asientoManualSchema), async (req: Request, res: Response) => {
  try {
    res.json(await editarAsientoManual(req.params.companyId, req.params.journalEntryId, req.body, req.user?.userId ?? 'unknown'));
  } catch (err) {
    responderError(req, res, err);
  }
});

/**
 * POST /api/companies/:companyId/accounting/journal-entries/:journalEntryId/anular
 *
 * Anula un asiento manual. Body: { fecha?, motivo } (fecha del contraasiento si su periodo no esta abierto;
 * motivo obligatorio, MC-07: sin el, 400).
 * Response: { revertido, contraasiento }
 */
accountingEngineRoutes.post('/journal-entries/:journalEntryId/anular', authMiddleware, authorize('contabilidad:write'), validarCuerpo(anularAsientoManualSchema), async (req: Request, res: Response) => {
  try {
    const { fecha, motivo } = (req.body ?? {}) as { fecha?: unknown; motivo?: unknown };
    res.json(
      await anularAsientoManual(
        req.params.companyId,
        req.params.journalEntryId,
        { fecha: typeof fecha === 'string' ? fecha : null, motivo: typeof motivo === 'string' ? motivo : null },
        req.user?.userId ?? 'unknown',
      ),
    );
  } catch (err) {
    responderError(req, res, err);
  }
});

/**
 * GET /api/companies/:companyId/accounting/journal-entries/:journalEntryId
 *
 * Obtener detalle completo de un asiento (para review/aprobación)
 *
 * Response:
 *   {
 *     asiento: JournalEntry,
 *     lineas: JournalEntryLine[],
 *     factura?: IncomeInvoice,
 *     validaciones: { cuadrado, errores, advertencias },
 *     permitidoAprobar: boolean,
 *     permitidoAjustar: boolean
 *   }
 *   Sin permiso de Nominas (D22): 404 en un asiento de nomina; el agrupado del mes, por su id.
 */
accountingEngineRoutes.get(
  '/journal-entries/:journalEntryId',
  authMiddleware,
  authorize('contabilidad:read'),
  async (req: Request, res: Response) => {
    try {
      const { companyId, journalEntryId } = req.params;
      const detalle = await accountingEngineController.obtenerAsientoDetallado(
        companyId,
        journalEntryId,
        lectorDe(req)
      );
      res.json(detalle);
    } catch (err) {
      responderError(req, res, err);
    }
  }
);

/**
 * POST /api/companies/:companyId/accounting/journal-entries/:journalEntryId/approve
 *
 * Aprobar/contabilizar un asiento (PENDING_REVIEW → POSTED)
 *
 * Body:
 *   { observaciones?: string, confirmaRectificar303?: boolean }
 *   confirmaRectificar303: tras el 409 rectificar_303 (abono que reduce el IVA
 *   de un 303 presentado), aprueba igualmente y deja la marca en la factura.
 *
 * Auth: Requiere role 'contable' o 'admin'
 *
 * Response:
 *   { journalEntryId, estado: 'POSTED', contabilizadoEn: Date }
 */
accountingEngineRoutes.post(
  '/journal-entries/:journalEntryId/approve',
  authMiddleware,
  authorize('contabilidad:write'),
  async (req: Request, res: Response) => {
    try {
      const { companyId, journalEntryId } = req.params;
      const { observaciones, confirmaRectificar303 } = req.body ?? {};
      const userId = req.user?.userId ?? 'unknown';

      const resultado = await accountingEngineController.aprobarAsiento(
        companyId,
        journalEntryId,
        userId,
        observaciones,
        { confirmaRectificar303: confirmaRectificar303 === true },
      );

      res.json(resultado);
    } catch (err) {
      responderError(req, res, err);
    }
  }
);

/**
 * PATCH /api/companies/:companyId/accounting/journal-entries/:journalEntryId/lines/:lineId
 *
 * Ajustar línea de asiento (cambiar cuenta, debe/haber)
 *
 * Restricciones:
 * - Solo si asiento está en DRAFT o PENDING_REVIEW
 * - Después de ajuste, DEBE validarse que debe = haber
 *
 * Body:
 *   { accountCode?: string, debe?: number, haber?: number }
 *
 * Auth: Requiere role 'contable' o 'admin'
 *
 * Response:
 *   { lineaActualizada: JournalEntryLine, asientoValidado: boolean }
 */
accountingEngineRoutes.patch(
  '/journal-entries/:journalEntryId/lines/:lineId',
  authMiddleware,
  authorize('contabilidad:write'),
  async (req: Request, res: Response) => {
    try {
      const { companyId, journalEntryId, lineId } = req.params;
      const { accountCode, debe, haber } = req.body;
      const userId = req.user?.userId ?? 'unknown';

      const resultado = await accountingEngineController.ajustarLineaAsiento(
        companyId,
        journalEntryId,
        lineId,
        { accountCode, debe, haber },
        userId
      );

      res.json(resultado);
    } catch (err) {
      responderError(req, res, err);
    }
  }
);
