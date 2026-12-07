/**
 * Disparos del envio a la AEAT (plan VERI*FACTU F3, B3): tras emitir una
 * factura con registro y tras «Reintentar». Siempre en segundo plano: nunca
 * retrasan ni rompen la respuesta. Lo que no se pueda enviar ya (control de
 * flujo de la AEAT, reintentos) lo recoge el siguiente disparo o el cron.
 */
import { prisma } from '../../config/database';
import { segundoPlano } from '../../config/segundoPlano';
import { enviarPendientes, MARGEN_PRESUPUESTO_MS, TIMEOUT_MINIMO_MS, type ResumenEnvio } from './envio.service';

/**
 * Presupuesto de un disparo tras emitir o reintentar. El trabajador no empieza
 * un envio con menos de MARGEN_PRESUPUESTO_MS + TIMEOUT_MINIMO_MS (8 s) por
 * delante: con 8 s justos no enviaria nunca. Con 10 s el envio tiene unos 5 s
 * de tiempo de espera (la AEAT suele contestar en uno o dos).
 */
export const PRESUPUESTO_DISPARO_MS = MARGEN_PRESUPUESTO_MS + TIMEOUT_MINIMO_MS + 2_000;
/** Cron de envio (/cron/verifactu-envio): cabe en los 30 s de los planificadores gratuitos. */
export const PRESUPUESTO_CRON_MS = 25_000;
/** Red de seguridad en el cron diario de Carmen (/cron/carmen-purga). */
export const PRESUPUESTO_CRON_DIARIO_MS = 20_000;

/** Envia lo pendiente de la empresa en segundo plano. */
export function dispararEnvio(companyId: string): void {
  segundoPlano('envío VERI*FACTU', () => enviarPendientes({ companyId, presupuestoMs: PRESUPUESTO_DISPARO_MS }));
}

/**
 * Tras emitir: si la factura lleva registro (verifactuEstado no es null), envia
 * lo pendiente de la empresa. La comprobacion tambien va en segundo plano, para
 * no añadir ni una consulta a la respuesta.
 */
export function dispararEnvioTrasEmitir(companyId: string, facturaId: string): void {
  segundoPlano('envío VERI*FACTU tras emitir', async () => {
    const f = await prisma.incomeInvoice.findFirst({ where: { id: facturaId, companyId }, select: { verifactuEstado: true } });
    if (!f?.verifactuEstado) return;
    await enviarPendientes({ companyId, presupuestoMs: PRESUPUESTO_DISPARO_MS });
  });
}

/** El resumen de un envio sin ids de empresa: las omitidas, contadas por motivo. */
export function resumenSinDatos(r: ResumenEnvio) {
  const omitidas: Record<string, number> = {};
  for (const o of r.omitidas) omitidas[o.motivo] = (omitidas[o.motivo] ?? 0) + 1;
  const { cadenas, lotes, registros, aceptados, conErrores, rechazados, temporales, bloqueados } = r;
  return { cadenas, lotes, registros, aceptados, conErrores, rechazados, temporales, bloqueados, omitidas };
}
