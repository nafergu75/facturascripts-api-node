/**
 * RUTAS DE HACIENDA - /api/tax/*
 *
 * Solo la exportacion del modelo 303 (la usa la pantalla del 303). Los libros
 * de IVA y los resumenes /tax/vat y /tax/retentions se retiraron: la web los
 * lee de /tax-models e /informes-contables.
 */

import { generarTxt303, opcionesBorrador303DeQuery } from '../services/impuestosModulo.service';
import { Router, Request, Response } from 'express';
import { taxDocumentsService } from '../services/tax-documents.service';
import { asyncHandler } from '../utils/async-handler';
import { authorize } from '../middleware/authorize.middleware';
import { auditarDescarga } from '../services/auditoria.service';

// mergeParams: hereda :companyId del router padre (/companies/:companyId/tax).
export const taxRoutes = Router({ mergeParams: true });

/**
 * GET /api/companies/:companyId/tax/export/modelo-303
 *
 * Exportar Modelo 303 (borrador)
 *
 * Query params:
 *   - period: string (REQUERIDO) - Q1-2026, Q2-2026, etc.; con format=txt, tambien
 *     el 303 mensual (REDEME o SII): M01-2026 ... M12-2026
 *   - format: 'txt' | 'json' (default: json)
 *   - con format=txt, las opciones del borrador (las mismas que GET /tax-models/303):
 *     tipoDeclaracion (I, U, C, D, N), aCompensar (importe) y cuentaBancariaId
 *
 * Response:
 *   - Si format=txt: String con contenido TXT
 *   - Si format=json: Object con datos del modelo
 */
taxRoutes.get(
  '/export/modelo-303',
  authorize('impuestos:read', 'contabilidad:read'),
  asyncHandler(async (req: Request, res: Response) => {
    const { companyId } = req.params;
    const { period, format = 'json' } = req.query;

    if (!period) {
      return res.status(400).json({
        error:
          'Parameter "period" required (format: Q1-2026, Q2-2026, etc.)',
      });
    }

    if (
      format &&
      !['txt', 'json'].includes(String(format))
    ) {
      return res.status(400).json({
        error: 'Parameter "format" must be txt or json',
      });
    }

    if (format === 'txt') {
      // Fichero OFICIAL para la sede de la AEAT (diseno de registro del 303,
      // ISO-8859-1). Antes se descargaba un resumen legible que la sede rechaza.
      const m = /^(?:Q([1-4])|M(0[1-9]|1[0-2]))-(\d{4})$/.exec(String(period));
      if (!m) {
        return res.status(400).json({ error: 'El periodo tiene que ser un trimestre (Q1-2026...) o un mes (M01-2026...).' });
      }
      const ejercicio = Number(m[3]);
      const periodo = m[1] ? `${m[1]}T` : m[2];
      const { nombre, contenido } = await generarTxt303(
        companyId,
        ejercicio,
        periodo,
        opcionesBorrador303DeQuery(req.query as Record<string, unknown>),
      );
      // ARI-19: la descarga del fichero oficial queda en la auditoria.
      await auditarDescarga(req, { action: 'DOWNLOAD_MODELO_AEAT', resourceType: 'MODELO_AEAT', resourceId: nombre, meta: { modelo: '303', ejercicio, periodo } });
      res.setHeader('Content-Type', 'text/plain; charset=ISO-8859-1');
      res.setHeader('Content-Disposition', `attachment; filename="${nombre}"`);
      return res.status(200).send(Buffer.from(contenido, 'latin1'));
    }

    const exportado = await taxDocumentsService.exportarModelo303(companyId, period as string, 'json');
    res.json(exportado);
  })
);
