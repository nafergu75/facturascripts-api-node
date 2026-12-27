import { prisma, type TransaccionBD } from '../config/database';
import { Prisma } from '@prisma/client';
import { AuditLog } from '../domain/auditoria.model';
import { logger } from '../config/logger';
import { contextoActual, ContextoPeticion, MAX_IP, MAX_USER_AGENT } from '../config/contextoPeticion';

/**
 * B9-5-13: el meta que se guarda. Manda `meta`; con «antes» y «despues» a la vez quedan los
 * dos (antes se perdia el «antes»); con uno solo, ese valor tal cual, como siempre.
 */
function metaDe(log: Pick<AuditLog, 'meta' | 'before' | 'after'>): Prisma.InputJsonValue | undefined {
  const meta = log.meta ?? (log.before != null && log.after != null ? { antes: log.before, despues: log.after } : (log.after ?? log.before));
  return (meta ?? undefined) as Prisma.InputJsonValue | undefined;
}

/**
 * Auditoria PERSISTIDA en Prisma (tabla AuditLog), con la IP y el User-Agent de
 * la peticion en curso (config/contextoPeticion, SEG-14). La escritura NUNCA
 * debe romper la operacion auditada: si falla, logger.error y se continua.
 * Sin reserva en memoria (SEG-14): se perdia con cada instancia y nadie la leia.
 */
export async function registrarAuditoria(log: Omit<AuditLog, 'id' | 'timestamp'>, origen?: ContextoPeticion): Promise<void> {
  logger.info(`AUDIT ${log.action} ${log.resourceType}${log.resourceId ? '#' + log.resourceId : ''} by ${log.userId}`);
  // `origen` (p. ej. la IP que el login ya trae en su contexto) manda sobre el de la peticion.
  const actual = contextoActual();
  const peticion: ContextoPeticion = {
    ip: (origen?.ip ?? actual?.ip)?.slice(0, MAX_IP),
    userAgent: (origen?.userAgent ?? actual?.userAgent)?.slice(0, MAX_USER_AGENT),
  };
  try {
    await prisma.auditLog.create({
      data: {
        userId: log.userId,
        companyId: log.companyId ?? null,
        action: log.action,
        resourceType: log.resourceType,
        resourceId: log.resourceId ?? null,
        meta: metaDe(log),
        ip: peticion.ip ?? null,
        userAgent: peticion.userAgent ?? null,
      },
    });
  } catch (err) {
    // Solo la accion y el tipo de error: ni el usuario, ni el meta, ni el
    // mensaje de Prisma (puede llevar los valores de la fila).
    const e = err as { name?: string; code?: string };
    logger.error(`AUDIT no persistido: ${log.action} ${log.resourceType}`, { error: e?.name ?? 'Error', code: e?.code });
  }
}

/**
 * MC-07: entrada de auditoria DENTRO de la transaccion de quien llama: queda
 * grabada solo si la operacion se confirma y, si no se puede grabar, la
 * operacion se deshace (para cambios de los libros que no pueden quedar sin
 * rastro, como anular un asiento).
 */
export async function registrarAuditoriaEnTransaccion(tx: TransaccionBD, log: Omit<AuditLog, 'id' | 'timestamp'>): Promise<void> {
  logger.info(`AUDIT ${log.action} ${log.resourceType}${log.resourceId ? '#' + log.resourceId : ''} by ${log.userId}`);
  const actual = contextoActual();
  await tx.auditLog.create({
    data: {
      userId: log.userId,
      companyId: log.companyId ?? null,
      action: log.action,
      resourceType: log.resourceType,
      resourceId: log.resourceId ?? null,
      meta: metaDe(log),
      ip: actual?.ip?.slice(0, MAX_IP) ?? null,
      userAgent: actual?.userAgent?.slice(0, MAX_USER_AGENT) ?? null,
    },
  });
}

/**
 * ARI-19: deja constancia de una descarga (informe contable, fichero o documento
 * de un modelo de la AEAT): quien, de que empresa y que. Como toda la
 * auditoria, nunca rompe la descarga.
 */
export async function auditarDescarga(
  req: { user?: { userId: string }; companyId?: string },
  d: { action: string; resourceType: string; resourceId?: string; meta?: Record<string, unknown> },
): Promise<void> {
  await registrarAuditoria({ userId: req.user?.userId ?? 'desconocido', companyId: req.companyId, ...d });
}

/** Fila de la consulta del administrador: sin el meta (puede llevar datos personales). */
export interface FilaAuditoria {
  id: string;
  timestamp: string;
  userId: string;
  action: string;
  resourceType: string;
  resourceId: string | null;
  ip: string | null;
  userAgent: string | null;
}

/** Tope de filas por pagina de GET /companies/:companyId/auditoria. */
export const MAX_FILAS_AUDITORIA = 100;

/**
 * Auditoria de UNA empresa, de la mas reciente a la mas antigua (indice
 * [companyId, timestamp], SEG-14). take 1..MAX_FILAS_AUDITORIA y skip >= 0
 * ya validados por la ruta.
 */
export async function listarAuditoria(
  companyId: string,
  pagina: { take: number; skip: number },
): Promise<{ filas: FilaAuditoria[]; total: number; take: number; skip: number }> {
  const where = { companyId };
  const [rows, total] = await Promise.all([
    prisma.auditLog.findMany({
      where,
      orderBy: [{ timestamp: 'desc' }, { id: 'desc' }],
      take: pagina.take,
      skip: pagina.skip,
      select: { id: true, timestamp: true, userId: true, action: true, resourceType: true, resourceId: true, ip: true, userAgent: true },
    }),
    prisma.auditLog.count({ where }),
  ]);
  return {
    filas: rows.map((r) => ({ ...r, timestamp: r.timestamp.toISOString() })),
    total,
    take: pagina.take,
    skip: pagina.skip,
  };
}
