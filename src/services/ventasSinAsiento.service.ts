/**
 * Ventas emitidas sin asiento (CAL-02). La emision no espera al asiento: si la
 * contabilidad falla (sin plan, sin tipo de cambio, mes bloqueado...), la
 * factura queda emitida y cuenta en el 303, pero no en el diario. Este control
 * las lista para el panel, avisa en el 303 sin presentar y bloquea el cierre
 * del ejercicio (despues del cierre ya no se podrian contabilizar).
 *
 * Mismo criterio que la contabilizacion (accounting-engine.controller,
 * «ya contabilizada»): una venta tiene asiento si tiene alguno no anulado
 * (POSTED, DRAFT o PENDING_REVIEW) de origen distinto de TESORERIA (los cobros
 * tambien llevan invoiceId). Asi la lista nunca enseña una factura que el boton
 * «Contabilizar» rechazaria. Las del asiento en borrador no salen: las cubre el
 * control de borradores del cierre (MC-03).
 *
 * Solo lee. Un fallo de la BD se propaga (no se traga: CAL-05).
 */
import { prisma, type ClienteBD, type TransaccionBD } from '../config/database';
import { aCentimos } from '../utils/money';

/** Vale el cliente compartido o el de una transaccion. */
type Db = Pick<ClienteBD | TransaccionBD, 'incomeInvoice' | 'journalEntry' | 'fiscalYear'>;

export interface VentaSinAsiento {
  id: string;
  numeroCompleto: string | null;
  fechaEmision: string;
  /** En la moneda de cuenta. */
  totalFactura: number;
  moneda: string;
  /** Ficha de la factura, donde esta el boton de contabilizarla. */
  enlace: string;
}

export interface ResumenVentasSinAsiento {
  total: number;
  /** Suma de totalFactura (moneda de cuenta). */
  importe: number;
  /** Las `limite` primeras por fecha de emision. */
  facturas: VentaSinAsiento[];
}

const LOTE = 500;
const ESTADOS_CON_ASIENTO = ['POSTED', 'DRAFT', 'PENDING_REVIEW'];

/**
 * Ventas emitidas (FINAL, no borrador ni proforma) con fecha de emision en el
 * rango y sin asiento. Fuera las que no tienen nada que asentar (base, cuota y
 * retencion a cero) y las de los ejercicios que llevo la gestoria. Con
 * `limite` 0 solo cuenta (lo usa el cierre dentro de su transaccion).
 */
export async function ventasEmitidasSinAsiento(
  companyId: string,
  rango: { desde: string; hasta: string },
  db: Db = prisma,
  limite = 50,
): Promise<ResumenVentasSinAsiento> {
  const [ventas, externos] = await Promise.all([
    db.incomeInvoice.findMany({
      where: { companyId, estadoDocumento: 'FINAL', estado: { not: 'DRAFT' }, fechaEmision: { gte: rango.desde, lte: rango.hasta } },
      select: { id: true, numeroCompleto: true, fechaEmision: true, totalFactura: true, baseTotal: true, ivaTotal: true, retencionTotal: true, moneda: true },
      orderBy: [{ fechaEmision: 'asc' }, { numero: 'asc' }],
    }),
    db.fiscalYear.findMany({ where: { companyId, llevanza: 'EXTERNA' }, select: { fechaInicio: true, fechaFin: true } }),
  ]);
  const deLaGestoria = (fecha: string) => externos.some((fy) => fy.fechaInicio.slice(0, 10) <= fecha && fecha <= fy.fechaFin.slice(0, 10));
  const candidatas = ventas.filter(
    (v) =>
      !(aCentimos(Number(v.baseTotal)) === 0 && aCentimos(Number(v.ivaTotal)) === 0 && aCentimos(Number(v.retencionTotal)) === 0) &&
      !deLaGestoria(v.fechaEmision.slice(0, 10)),
  );

  const conAsiento = new Set<string>();
  for (let i = 0; i < candidatas.length; i += LOTE) {
    const lote = candidatas.slice(i, i + LOTE).map((v) => v.id);
    const asientos = await db.journalEntry.findMany({
      where: { companyId, invoiceId: { in: lote }, origen: { not: 'TESORERIA' }, estado: { in: ESTADOS_CON_ASIENTO } },
      select: { invoiceId: true },
    });
    for (const a of asientos) if (a.invoiceId) conAsiento.add(a.invoiceId);
  }

  const sin = candidatas.filter((v) => !conAsiento.has(v.id));
  const centimos = sin.reduce((s, v) => s + aCentimos(Number(v.totalFactura)), 0);
  return {
    total: sin.length,
    importe: centimos / 100,
    facturas: sin.slice(0, Math.max(0, limite)).map((v) => ({
      id: v.id,
      numeroCompleto: v.numeroCompleto,
      fechaEmision: v.fechaEmision,
      totalFactura: Number(v.totalFactura),
      moneda: v.moneda,
      enlace: `/dashboard/facturas/${v.id}`,
    })),
  };
}

/** «A-1, A-2 y 3 más»: las 10 primeras y cuantas faltan (mismo recorte que los borradores del cierre). */
export function listaNumeros(r: ResumenVentasSinAsiento): string {
  const nums = r.facturas.map((f) => f.numeroCompleto ?? 'sin número').slice(0, 10);
  return r.total > nums.length ? `${nums.join(', ')} y ${r.total - nums.length} más` : nums.join(', ');
}
