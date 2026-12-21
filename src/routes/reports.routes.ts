/**
 * RUTAS DE INFORMES - /api/reports/*
 *
 * Endpoints para:
 * - Balance General
 * - Cuenta de Pérdidas y Ganancias
 * - Mayor por cuenta
 * - Evolución mensual
 * - Análisis por cliente
 */

import { Router, Request, Response } from 'express';
import { reportsService } from '../services/reports.service';
import { authorize } from '../middleware/authorize.middleware';
import { asyncHandler } from '../utils/async-handler';
import { badRequest } from '../utils/http-errors';
import { diaCompleto } from '../utils/listadoAsientos';
import { validarEjercicio } from '../utils/anios';
import { reportsController } from '../controllers/reports.controller';

// mergeParams: hereda :companyId del router padre (/companies/:companyId/reports).
export const reportsRoutes = Router({ mergeParams: true });

/** AUTZB-05: fecha AAAA-MM-DD que existe; si no, 400 con texto propio (antes llegaba sin validar a new Date). */
function fechaDeQuery(valor: unknown, campo: string): string {
  if (typeof valor !== 'string' || !diaCompleto(valor)) {
    throw badRequest(`Fecha no válida en «${campo}»: usa AAAA-MM-DD.`, { campo });
  }
  return valor;
}

/** AUTZB-05: código de cuenta del plan contable, solo cifras. */
function cuentaDeQuery(valor: unknown): string {
  if (typeof valor !== 'string' || !/^\d{1,12}$/.test(valor)) {
    throw badRequest('La cuenta tiene que ser un código del plan contable (solo cifras).', { campo: 'accountCode' });
  }
  return valor;
}

/**
 * GET /api/companies/:companyId/reports/balance
 *
 * Balance General (Activo/Pasivo/Patrimonio)
 *
 * Query params:
 *   - from: YYYY-MM-DD (REQUERIDO)
 *   - to: YYYY-MM-DD (REQUERIDO)
 *
 * Response:
 *   {
 *     fecha,
 *     activo: { noCirculante, circulante },
 *     pasivo: { noCirculante, circulante },
 *     patrimonioNeto
 *   }
 */
reportsRoutes.get(
  '/balance',
  authorize('contabilidad:read'),
  reportsController.balance
);

/**
 * GET /api/companies/:companyId/reports/profit-and-loss
 *
 * Cuenta de Pérdidas y Ganancias (Ingresos - Gastos)
 *
 * Query params:
 *   - from: YYYY-MM-DD (REQUERIDO)
 *   - to: YYYY-MM-DD (REQUERIDO)
 *
 * Response:
 *   { desde, hasta, ingresos, gastos, resultadoExplotacion }
 */
reportsRoutes.get(
  '/profit-and-loss',
  authorize('contabilidad:read'),
  reportsController.profitAndLoss
);

/**
 * GET /api/companies/:companyId/reports/ledger
 *
 * Mayor de una cuenta (movimientos debe/haber)
 *
 * Query params:
 *   - accountCode: string (REQUERIDO) - Código PGC (ej. "700")
 *   - from: YYYY-MM-DD (REQUERIDO)
 *   - to: YYYY-MM-DD (REQUERIDO)
 *
 * Response:
 *   {
 *     cuenta: string,
 *     movimientos: [{ fecha, referencia, debe, haber }],
 *     saldoFinal: number
 *   }
 */
reportsRoutes.get(
  '/ledger',
  authorize('contabilidad:read'),
  asyncHandler(async (req: Request, res: Response) => {
    const { companyId } = req.params;
    const { accountCode, from, to } = req.query;

    if (!accountCode || !from || !to) {
      return res.status(400).json({
        error:
          'Parameters "accountCode", "from", "to" required',
      });
    }

    const mayor = await reportsService.obtenerMayor(
      companyId,
      cuentaDeQuery(accountCode),
      fechaDeQuery(from, 'from'),
      fechaDeQuery(to, 'to')
    );

    res.json(mayor);
  })
);

/**
 * GET /api/companies/:companyId/reports/analytics/monthly
 *
 * Evolución de ingresos/gastos/beneficio por mes
 *
 * Query params:
 *   - year: number (REQUERIDO) - Año (ej. 2026)
 *
 * Response:
 *   {
 *     year,
 *     meses: {
 *       "01": { ingresos, gastos, beneficio },
 *       "02": { ... },
 *       ...
 *     }
 *   }
 */
reportsRoutes.get(
  '/analytics/monthly',
  authorize('contabilidad:read'),
  asyncHandler(async (req: Request, res: Response) => {
    const { companyId } = req.params;
    const { year } = req.query;

    if (!year) {
      return res
        .status(400)
        .json({ error: 'Parameter "year" required (e.g. 2026)' });
    }

    const evolucion = await reportsService.obtenerEvolucionMensual(
      companyId,
      validarEjercicio(year, { campo: 'year' })
    );

    res.json(evolucion);
  })
);

/**
 * GET /api/companies/:companyId/reports/analytics/by-customer
 *
 * Análisis de facturación por cliente (total facturado, saldo pendiente)
 *
 * Query params:
 *   - from: YYYY-MM-DD (REQUERIDO)
 *   - to: YYYY-MM-DD (REQUERIDO)
 *
 * Response:
 *   {
 *     clientes: [
 *       { id, nombre, totalFacturado, saldoPendiente },
 *       ...
 *     ]
 *   }
 */
reportsRoutes.get(
  '/analytics/by-customer',
  authorize('ventas:read', 'contabilidad:read'),
  asyncHandler(async (req: Request, res: Response) => {
    const { companyId } = req.params;
    const { from, to } = req.query;

    if (!from || !to) {
      return res
        .status(400)
        .json({ error: 'Parameters "from" and "to" required' });
    }

    const analisis = await reportsService.obtenerAnalisisPorCliente(
      companyId,
      fechaDeQuery(from, 'from'),
      fechaDeQuery(to, 'to')
    );

    res.json(analisis);
  })
);

// ─────────────────────────────────────────────────────────────────────────────
// Informes financieros estructurados (módulo front)
// Todos aceptan: ?fromDate=YYYY-MM-DD&toDate=YYYY-MM-DD
//            o: ?year=2026&month=1
//            o: ?year=2026
// ─────────────────────────────────────────────────────────────────────────────

/** GET /companies/:companyId/reports/income — Ingresos contabilizados */
reportsRoutes.get('/income', authorize('ventas:read', 'contabilidad:read'), reportsController.income);

/** GET /companies/:companyId/reports/expenses — Gastos contabilizados */
reportsRoutes.get('/expenses', authorize('compras:read', 'contabilidad:read'), reportsController.expenses);

/** GET /companies/:companyId/reports/result — Resultado (ingresos - gastos) */
reportsRoutes.get('/result', authorize('contabilidad:read'), reportsController.result);

/** GET /companies/:companyId/reports/vat — IVA repercutido vs soportado */
reportsRoutes.get('/vat', authorize('impuestos:read', 'contabilidad:read'), reportsController.vat);

/** GET /companies/:companyId/reports/retentions — Retenciones IRPF practicadas */
reportsRoutes.get('/retentions', authorize('impuestos:read', 'contabilidad:read'), reportsController.retentions);

/** GET /companies/:companyId/reports/treasury — Tesorería (cuentas 57x POSTED) */
reportsRoutes.get('/treasury', authorize('tesoreria:read', 'contabilidad:read'), reportsController.treasury);
