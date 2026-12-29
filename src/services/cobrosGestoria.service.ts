/**
 * Lo cobrado de las facturas de venta de la app que la gestoria trajo como
 * pendientes de cobro (partidas enlazadas a una factura): lo que ya estaba
 * cobrado fuera de la app al traer la contabilidad y lo cobrado despues en el
 * pendiente. Ninguno de los dos esta en los cobros de la factura (InvoicePayment
 * INGRESO): se suman a ellos, y asi pasan a su sustituta y a sus abonos.
 */
import { prisma, type TransaccionBD } from '../config/database';
import { aCentimos } from '../utils/money';
import { aperturaPorCarga } from './arranque/partidas.service';
import { monedaDeCuenta } from './perfilEmpresa.service';
import { abonosPorVenta, repartoDeCobros, type VentaParaCobros } from './repartoCobrosVenta';

type Db = TransaccionBD | typeof prisma;
export interface PartidaDeVenta {
  incomeInvoiceId: string;
  /** Centimos que quedaban a la apertura (negativo en un abono). */
  pendiente: number;
}

/**
 * Lo cobrado fuera de la app antes de la apertura, en centimos, por factura: lo
 * que valia con sus abonos, menos lo cobrado en la app y menos lo que la
 * gestoria dejo pendiente. En un abono, lo ya devuelto (negativo); si la factura que rectifica no
 * esta pendiente y aun debia algo, la gestoria la saldo con el abono: eso no se devolvio. En una
 * factura, en negativo lo cobrado en la app que la gestoria no conto o que se devolvio fuera. Solo con las
 * facturas y los cobros (`cobradoAntes`, en euros) anteriores a la apertura. Va a la factura que
 * contaba entonces (la sustituta, si ya la habia). Las demas facturas con pendiente y
 * las que sustituyen salen con 0. Puro.
 */
export function cobradoFuera(
  facturas: VentaParaCobros[],
  cobradoPorId: Map<string, number>,
  cobradoAntes: Map<string, number>,
  partidas: PartidaDeVenta[],
): Map<string, number> {
  const { vigente } = repartoDeCobros(facturas, cobradoPorId);
  const pendiente = new Map<string, number>();
  for (const p of partidas) {
    const id = vigente(p.incomeInvoiceId);
    pendiente.set(id, (pendiente.get(id) ?? 0) + p.pendiente);
  }
  const out = new Map(facturas.filter((f) => pendiente.has(vigente(f.id))).map((f) => [f.id, 0]));
  const ventas = sinCobradasAMano(facturas, out);
  const reparto = repartoDeCobros(ventas, cobradoPorId);
  // Un abono con su propio pendiente no esta descontado de la factura.
  const abonos = abonosPorVenta(ventas, reparto, cobradoAntes, new Set(partidas.map((p) => p.incomeInvoiceId)));
  for (const f of ventas) {
    const queda = pendiente.get(f.id);
    if (queda === undefined) continue;
    const total = aCentimos(f.totalFactura);
    const enLaApp = reparto.propio(f, cobradoAntes) + reparto.heredado(f.id, cobradoAntes);
    const fuera = total + (abonos.get(f.id) ?? 0) - enLaApp - queda;
    // Manda la gestoria: si deja pendiente mas que la app, lo cobrado en la app no lo conto (o se
    // devolvio fuera), y se quita como mucho eso.
    out.set(f.id, total > 0 ? Math.max(fuera, -enLaApp) : Math.min(0, fuera));
  }
  const debia = new Map<string, number>();
  for (const f of ventas) {
    let devuelto = -(out.get(f.id) ?? 0);
    if (aCentimos(f.totalFactura) >= 0 || devuelto <= 0) continue;
    for (const p of f.partes ?? [{ originalId: f.facturaOriginalId ?? null, total: f.totalFactura }]) {
      const o = p.originalId ? ventas.find((x) => x.id === vigente(p.originalId!)) : undefined;
      if (!o || pendiente.has(o.id)) continue;
      const queda = debia.get(o.id) ?? aCentimos(o.totalFactura) + (abonos.get(o.id) ?? 0) - reparto.propio(o, cobradoAntes) - reparto.heredado(o.id, cobradoAntes);
      const aplicado = Math.max(0, Math.min(devuelto, -aCentimos(p.total), queda));
      debia.set(o.id, queda - aplicado);
      devuelto -= aplicado;
    }
    out.set(f.id, devuelto ? -devuelto : 0);
  }
  return out;
}

/**
 * Una factura marcada como cobrada a mano (PAID sin cobros) que la gestoria trajo como pendiente
 * no esta cobrada entera: manda lo que dice la gestoria (`segunGestoria`, de cobradoSegunGestoria).
 * Lo mismo la que la sustituye, que pudo nacer PAID por los cobros de su original en la app.
 */
export function sinCobradasAMano<T extends Pick<VentaParaCobros, 'id' | 'estado' | 'facturaOriginalId' | 'tipoRectificativa'>>(facturas: T[], segunGestoria: Map<string, number>): T[] {
  const manda = (f: T) => segunGestoria.has(f.id) || (f.tipoRectificativa === 'S' && !!f.facturaOriginalId && segunGestoria.has(f.facturaOriginalId));
  return facturas.map((f) => (f.estado === 'PAID' && manda(f) ? { ...f, estado: 'PENDING' } : f));
}

interface Opciones {
  hasta?: string;
  facturaId?: string;
}

/** Las ventas con pendientes de la gestoria (con las demas de esos clientes), sus cobros en la app y lo cobrado segun la gestoria. Solo lee. */
async function leer(db: Db, companyId: string, q: Opciones): Promise<{ facturas: VentaParaCobros[]; cobrado: Map<string, number>; segunGestoria: Map<string, number> } | null> {
  // Con una BD simulada sin la tabla: como si no hubiera pendientes.
  if (typeof (db as unknown as { partidaPendiente?: { findMany?: unknown } }).partidaPendiente?.findMany !== 'function') return null;
  const cliente = q.facturaId ? await db.incomeInvoice.findFirst({ where: { id: q.facturaId, companyId }, select: { customerId: true } }) : null;
  const delCliente = cliente ? await db.incomeInvoice.findMany({ where: { companyId, customerId: cliente.customerId, estadoDocumento: 'FINAL' }, select: { id: true } }) : null;
  const todas = await db.partidaPendiente.findMany({
    where: { companyId, tipo: 'COBRO', estado: { not: 'ANULADA' }, incomeInvoiceId: delCliente ? { in: delCliente.map((f) => f.id) } : { not: null } },
    select: { id: true, incomeInvoiceId: true, importePendiente: true, moneda: true, cargaId: true },
  });
  if (!todas?.length) return null;
  const moneda = await monedaDeCuenta(companyId, db);
  const partidas = todas.filter((p) => p.moneda === moneda);
  if (!partidas.length) return null;
  const ids = [...new Set(partidas.map((p) => p.incomeInvoiceId!))];
  const clientes = await db.incomeInvoice.findMany({ where: { companyId, id: { in: ids } }, select: { customerId: true } });
  const [filas, pagos, apertura] = await Promise.all([
    db.incomeInvoice.findMany({
      where: { companyId, customerId: { in: [...new Set(clientes.map((f) => f.customerId))] }, estadoDocumento: 'FINAL', estado: { not: 'DRAFT' } },
      select: {
        id: true, fechaEmision: true, totalFactura: true, estado: true, facturaOriginalId: true, tipoRectificativa: true,
        enlacesRectifica: { select: { originalId: true, baseRectificada: true, cuotaRectificada: true, retencionRectificada: true } },
      },
    }),
    db.invoicePayment.groupBy({
      by: ['invoiceId'],
      where: { companyId, invoiceType: 'PARTIDA', estado: 'ACTIVO', invoiceId: { in: partidas.map((p) => p.id) }, ...(q.hasta ? { fecha: { lte: q.hasta } } : {}) },
      _sum: { importe: true },
    }),
    aperturaPorCarga(db, companyId, partidas.map((p) => p.cargaId)),
  ]);
  const facturas: VentaParaCobros[] = filas.map(({ enlacesRectifica, ...f }) => ({ ...f, totalFactura: Number(f.totalFactura), partes: partesDeVenta(enlacesRectifica) }));
  const cobros = await db.invoicePayment.findMany({
    where: { companyId, invoiceType: 'INGRESO', OR: [{ estado: 'ACTIVO' }, { anulacionEntryId: { not: null } }], invoiceId: { in: facturas.map((f) => f.id) } },
    select: { invoiceId: true, importe: true, fecha: true, estado: true, anulacionEntryId: true },
  });
  // Un cobro de antes de la apertura anulado despues (recibo devuelto) si lo conto la gestoria:
  // cuenta hasta el dia de su contraasiento.
  const contras = cobros.filter((c) => c.estado !== 'ACTIVO').map((c) => c.anulacionEntryId!);
  const asientos = contras.length ? await db.journalEntry.findMany({ where: { companyId, id: { in: contras } }, select: { id: true, fecha: true } }) : [];
  const anulado = new Map(asientos.map((a) => [a.id, a.fecha.toISOString().slice(0, 10)]));
  const sumarCobros = (antesDe?: string) => {
    const m = new Map<string, number>();
    const cuenta = (c: (typeof cobros)[number]) =>
      c.estado === 'ACTIVO' ? !antesDe || c.fecha < antesDe : !!antesDe && c.fecha < antesDe && (anulado.get(c.anulacionEntryId!) ?? '') >= antesDe;
    for (const c of cobros) if (cuenta(c)) m.set(c.invoiceId, (m.get(c.invoiceId) ?? 0) + Number(c.importe));
    return m;
  };
  const cobrado = sumarCobros();
  const segunGestoria = new Map(ids.map((id) => [id, 0]));
  const sumar = (id: string, cent: number) => segunGestoria.set(id, (segunGestoria.get(id) ?? 0) + cent);
  for (const dia of new Set(apertura.values())) {
    const suyas = partidas.filter((p) => apertura.get(p.cargaId) === dia).map((p) => ({ incomeInvoiceId: p.incomeInvoiceId!, pendiente: aCentimos(Number(p.importePendiente)) }));
    for (const [id, cent] of cobradoFuera(facturas.filter((f) => f.fechaEmision < dia), cobrado, sumarCobros(dia), suyas)) sumar(id, cent);
  }
  const deQuien = new Map(partidas.map((p) => [p.id, p.incomeInvoiceId!]));
  for (const p of pagos) sumar(deQuien.get(p.invoiceId)!, aCentimos(Number(p._sum.importe ?? 0)));
  return { facturas, cobrado, segunGestoria };
}

/**
 * Por factura, en centimos de la moneda de cuenta: lo cobrado fuera de la app
 * mas lo cobrado en su pendiente (hasta `hasta`, si se indica). `facturaId`:
 * solo hacen falta las de su cliente. Un pendiente en otra moneda no se compara
 * con un total en la de cuenta: no cuenta. Todas las que la gestoria trajo como pendientes (y sus
 * sustituidas de entonces) salen, aunque sea con 0. Solo lee.
 */
export async function cobradoSegunGestoria(db: Db, companyId: string, q: Opciones = {}): Promise<Map<string, number>> {
  return (await leer(db, companyId, q))?.segunGestoria ?? new Map();
}

/**
 * De una sustituta cuya deuda trajo la gestoria como pendiente: lo cobrado segun la gestoria a
 * ella y a su original, y lo que se debe de ella con todos sus cobros y abonos (negativo si se
 * cobro de mas), en centimos. Solo lee.
 */
export async function sustitutaSegunGestoria(db: Db, companyId: string, id: string, originalId: string): Promise<{ cobrado: number; debe: number }> {
  const d = await leer(db, companyId, { facturaId: id });
  const f = d?.facturas.find((x) => x.id === id);
  if (!d || !f) return { cobrado: 0, debe: 0 };
  const cobrado = new Map(d.cobrado);
  for (const [x, cent] of d.segunGestoria) cobrado.set(x, (cobrado.get(x) ?? 0) + cent / 100);
  const ventas = sinCobradasAMano(d.facturas, d.segunGestoria);
  const reparto = repartoDeCobros(ventas, cobrado);
  return {
    cobrado: (d.segunGestoria.get(id) ?? 0) + (d.segunGestoria.get(originalId) ?? 0),
    debe: aCentimos(f.totalFactura) + (abonosPorVenta(ventas, reparto, cobrado).get(id) ?? 0) - reparto.propio(ventas.find((x) => x.id === id)!, cobrado) - reparto.heredado(id, cobrado),
  };
}

/** Lo que toca a cada original de una rectificativa, a partir de sus filas (undefined si no tiene). */
export function partesDeVenta(
  enlaces: Array<{ originalId: string | null; baseRectificada: unknown; cuotaRectificada: unknown; retencionRectificada: unknown }>,
): VentaParaCobros['partes'] {
  if (!enlaces.length) return undefined;
  return enlaces.map((e) => ({
    originalId: e.originalId,
    total: (aCentimos(Number(e.baseRectificada ?? 0)) + aCentimos(Number(e.cuotaRectificada ?? 0)) - aCentimos(Number(e.retencionRectificada ?? 0))) / 100,
  }));
}
