/**
 * OCR Sessions Controller
 * Gestiona las sesiones de OCR y su historial
 */

import { Request, Response } from 'express';
// Cliente compartido: un pool de conexiones para toda la app (en serverless,
// un cliente por modulo agota las conexiones de la BD).
import { prisma } from '../config/database';
import { logger } from '../config/logger';
import { empresaDeLaRuta } from '../utils/empresa-de-la-ruta';
import { parsePagination } from '../utils/pagination';
import { autorizado } from '../services/rbac.service';

/**
 * Campos de la sesion que no salen por la API: errorMessage puede llevar el
 * mensaje interno del fallo (Prisma, pdf-parse, rutas del servidor) y los
 * otros dos son rutas de ficheros del servidor. errorCode si sale: es un
 * codigo cerrado.
 */
const CAMPOS_INTERNOS = ['errorMessage', 'originalFilePath', 'ocrPdfPath'] as const;

function sinDatosInternos<T extends object>(sesion: T): Omit<T, (typeof CAMPOS_INTERNOS)[number]> {
  const copia = { ...sesion } as Record<string, unknown>;
  for (const campo of CAMPOS_INTERNOS) delete copia[campo];
  return copia as Omit<T, (typeof CAMPOS_INTERNOS)[number]>;
}

/**
 * AUTZB-04: tipos de sesion que puede leer quien pregunta. Compras ve las de
 * gasto (expense), Ventas las de ingreso (income) y Contabilidad las dos.
 */
export function tiposVisibles(req: Request, companyId: string): string[] {
  const user = req.user;
  if (!user) return [];
  const tipos: string[] = [];
  if (autorizado(user, companyId, ['compras:read', 'contabilidad:read'])) tipos.push('expense');
  if (autorizado(user, companyId, ['ventas:read', 'contabilidad:read'])) tipos.push('income');
  return tipos;
}

/**
 * AUTZB-04: tipos de sesion que puede tocar (reintentar, enviar al lector):
 * compras:write las de gasto y ventas:write las de ingreso.
 */
export function tiposEscribibles(req: Request, companyId: string): string[] {
  const user = req.user;
  if (!user) return [];
  const tipos: string[] = [];
  if (autorizado(user, companyId, ['compras:write'])) tipos.push('expense');
  if (autorizado(user, companyId, ['ventas:write'])) tipos.push('income');
  return tipos;
}

class OcrSessionsController {
  /**
   * GET /companies/:companyId/ocr/sessions
   * Obtiene el listado de sesiones OCR con filtros
   */
  async getSessions(req: Request, res: Response) {
    try {
      const companyId = empresaDeLaRuta(req);
      // AUTZB-07: limit con tope (200) y filtros solo como texto (status[]=x llegaba como array a Prisma).
      const { limit, offset } = parsePagination(req.query);
      const texto = (v: unknown) => (typeof v === 'string' ? v : undefined);
      const status = texto(req.query.status);
      const invoiceType = texto(req.query.invoiceType);
      const dateRange = texto(req.query.dateRange);

      // Construir where clause con filtros
      const where: any = { companyId };

      if (status && status !== 'all') {
        where.status = status;
      }

      const tipos = tiposVisibles(req, companyId);
      where.invoiceType = { in: invoiceType && invoiceType !== 'all' ? tipos.filter((t) => t === invoiceType) : tipos };

      if (dateRange && dateRange !== 'all') {
        const days = dateRange === '1d' ? 1 : dateRange === '7d' ? 7 : dateRange === '30d' ? 30 : null;
        if (days) {
          const startDate = new Date();
          startDate.setDate(startDate.getDate() - days);
          where.createdAt = { gte: startDate };
        }
      }

      const sessions = await prisma.oCRSession.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take: limit,
        skip: offset,
      });

      const total = await prisma.oCRSession.count({ where });

      return res.status(200).json({
        ok: true,
        data: sessions.map(sinDatosInternos),
        pagination: {
          total,
          limit,
          offset,
        },
      });
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      logger.error(`[OCR Sessions] Error fetching sessions: ${errorMsg}`);
      return res.status(500).json({
        ok: false,
        error: 'Error fetching OCR sessions',
      });
    }
  }

  /**
   * GET /companies/:companyId/ocr/sessions/:sessionId
   * Obtiene el detalle de una sesión OCR
   */
  async getSession(req: Request, res: Response) {
    try {
      const companyId = empresaDeLaRuta(req);
      const { sessionId } = req.params;

      const session = await prisma.oCRSession.findFirst({
        where: { id: sessionId, companyId, invoiceType: { in: tiposVisibles(req, companyId) } },
        include: { documents: true },
      });

      if (!session) {
        return res.status(404).json({
          ok: false,
          error: 'Sesión OCR no encontrada',
        });
      }

      return res.status(200).json({
        ok: true,
        data: sinDatosInternos(session),
      });
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      logger.error(`[OCR Sessions] Error fetching session: ${errorMsg}`);
      return res.status(500).json({
        ok: false,
        error: 'Error fetching OCR session',
      });
    }
  }

  /**
   * GET /companies/:companyId/ocr/stats
   * Obtiene estadísticas de OCR
   */
  async getStats(req: Request, res: Response) {
    try {
      const companyId = empresaDeLaRuta(req);
      const invoiceType = { in: tiposVisibles(req, companyId) };

      const total = await prisma.oCRSession.count({ where: { companyId, invoiceType } });
      const completed = await prisma.oCRSession.count({
        where: { companyId, invoiceType, status: 'COMPLETED' },
      });
      const failed = await prisma.oCRSession.count({
        where: { companyId, invoiceType, status: 'FAILED' },
      });

      const avgTime = await prisma.oCRSession.aggregate({
        where: { companyId, invoiceType, status: 'COMPLETED' },
        _avg: { processingTimeSeconds: true },
      });

      // Contar creadas hoy
      const today = new Date();
      today.setHours(0, 0, 0, 0);
      const processedToday = await prisma.oCRSession.count({
        where: { companyId, invoiceType, createdAt: { gte: today } },
      });

      const errorRate = total > 0 ? ((failed / total) * 100).toFixed(2) : '0';

      return res.status(200).json({
        ok: true,
        data: {
          total,
          completed,
          failed,
          pending: total - completed - failed,
          successRate: total > 0 ? ((completed / total) * 100).toFixed(2) : '0',
          averageProcessingTime: Math.round(avgTime._avg.processingTimeSeconds || 0),
          errorRate: Number(errorRate),
          processedToday,
          contabilizados: 0, // Se actualiza después cuando haya vinculación con facturas
        },
      });
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      logger.error(`[OCR Sessions] Error fetching stats: ${errorMsg}`);
      return res.status(500).json({
        ok: false,
        error: 'Error fetching OCR statistics',
      });
    }
  }

  /**
   * POST /companies/:companyId/ocr/sessions/:sessionId/retry
   * Reintenta el OCR de una sesión fallida
   */
  async retrySesion(req: Request, res: Response) {
    try {
      const companyId = empresaDeLaRuta(req);
      const { sessionId } = req.params;

      const session = await prisma.oCRSession.findFirst({
        where: { id: sessionId, companyId, invoiceType: { in: tiposEscribibles(req, companyId) } },
      });

      if (!session) {
        return res.status(404).json({
          ok: false,
          error: 'Sesión OCR no encontrada',
        });
      }

      if (session.status !== 'FAILED') {
        return res.status(400).json({
          ok: false,
          error: 'Solo se pueden reintentar sesiones con error',
        });
      }

      // Actualizar estado a PENDING para que se reprocese
      const updated = await prisma.oCRSession.update({
        where: { id: sessionId },
        data: {
          status: 'PENDING',
          errorCode: null,
          errorMessage: null,
          processingStartedAt: null,
          processingCompletedAt: null,
        },
      });

      logger.info(`[OCR Sessions] Retry initiated for session ${sessionId}`);

      return res.status(200).json({
        ok: true,
        data: sinDatosInternos(updated),
      });
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      logger.error(`[OCR Sessions] Error retrying session: ${errorMsg}`);
      return res.status(500).json({
        ok: false,
        error: 'Error retrying OCR session',
      });
    }
  }

  /**
   * POST /companies/:companyId/ocr/sessions/:sessionId/send-to-reader
   * Marca una sesión como enviada al lector (gastos/ingresos)
   */
  async sendToReader(req: Request, res: Response) {
    try {
      const companyId = empresaDeLaRuta(req);
      const { sessionId } = req.params;
      const { readerType } = req.body; // 'expense' o 'income'

      const session = await prisma.oCRSession.findFirst({
        where: { id: sessionId, companyId, invoiceType: { in: tiposEscribibles(req, companyId) } },
      });

      if (!session) {
        return res.status(404).json({
          ok: false,
          error: 'Sesión OCR no encontrada',
        });
      }

      if (session.status !== 'COMPLETED') {
        return res.status(400).json({
          ok: false,
          error: 'Solo se pueden enviar sesiones completadas',
        });
      }

      logger.info(`[OCR Sessions] Session ${sessionId} sent to ${readerType} reader`);

      return res.status(200).json({
        ok: true,
        data: {
          sessionId,
          readerType,
          message: `Sesión enviada al lector de ${readerType === 'expense' ? 'gastos' : 'ingresos'}`,
        },
      });
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      logger.error(`[OCR Sessions] Error sending to reader: ${errorMsg}`);
      return res.status(500).json({
        ok: false,
        error: 'Error sending OCR session to reader',
      });
    }
  }
}

export default new OcrSessionsController();
