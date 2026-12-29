import { prisma } from '../config/database';
import { hoyEspana } from '../utils/fechas';
import { notFound } from '../utils/http-errors';
import { aCentimos } from '../utils/money';
import { descontadoEnPartidas } from './arranque/partidas.service';
import { cobrosDeVentasEmitidas, estadoCobroVenta } from './cobrosClientes.service';
import { perfilEmpresa } from './perfilEmpresa.service';
import { restantePorOriginal } from './rectificativasVenta.service';

/** Factura emitida de la ficha del cliente. Importes en la moneda de cuenta. */
export interface FacturaFichaCliente {
  id: string;
  numeroCompleto: string | null;
  fechaEmision: string;
  fechaVencimiento: string;
  base: number;
  total: number;
  /** Cobrado hasta hoy (en un abono, lo devuelto al cliente, en negativo). */
  cobrado: number;
  pendiente: number;
  /** El mismo texto que en el panel: Cobrada, Cobrada en parte, Vencida, Sustituida… */
  estado: string;
}

export interface CobrosDelCliente {
  /** Fecha con la que se ha calculado lo cobrado y lo pendiente. */
  hoy: string;
  monedaCuenta: string;
  /** Las del periodo pedido, de la más reciente a la más antigua. */
  facturas: FacturaFichaCliente[];
  /** Sumas de esas facturas. Una sustituida no suma: cuenta la que la sustituye. */
  totales: { facturado: number; cobrado: number; pendiente: number };
  /** Lo que se le debe al cliente (abonos sin devolver, cobros de más), con todas sus facturas de cualquier fecha. */
  aFavor: number;
}

/**
 * Facturas y totales de la ficha de un cliente, a fecha de `hoy`, con el mismo
 * cálculo que el panel y la cartera (cobrosDeVentas): cobros parciales, abonos,
 * sustituciones y cobradas a mano. Solo lectura.
 */
export async function cobrosDelCliente(
  companyId: string,
  customerId: string,
  periodo: { desde?: string; hasta?: string } = {},
  hoy: string = hoyEspana(),
): Promise<CobrosDelCliente> {
  const cliente = await prisma.customer.findFirst({ where: { id: customerId, companyId }, select: { id: true } });
  if (!cliente) throw notFound('Cliente no encontrado.');

  const [todas, cobros, perfil] = await Promise.all([
    prisma.incomeInvoice.findMany({
      // estado DRAFT: borradores de antes de estadoDocumento, que quedaron como FINAL.
      where: { companyId, customerId, estadoDocumento: 'FINAL', estado: { not: 'DRAFT' } },
      orderBy: [{ fechaEmision: 'desc' }, { numero: 'desc' }, { id: 'desc' }],
      select: {
        id: true,
        numeroCompleto: true,
        fechaEmision: true,
        fechaVencimiento: true,
        estado: true,
        esRectificativa: true,
        baseTotal: true,
        ivaTotal: true,
        totalFactura: true,
      },
    }),
    cobrosDeVentasEmitidas(companyId, hoy, true),
    perfilEmpresa(companyId),
  ]);

  const sumar = (lista: typeof todas) => {
    const s = { facturado: 0, cobrado: 0, pendiente: 0 };
    for (const f of lista) {
      const c = cobros.get(f.id);
      if (!c || c.sustituida) continue;
      s.facturado += aCentimos(Number(f.totalFactura));
      s.cobrado += c.cobrado;
      s.pendiente += c.pendiente;
    }
    return s;
  };

  const delPeriodo = todas.filter((f) => (!periodo.desde || f.fechaEmision >= periodo.desde) && (!periodo.hasta || f.fechaEmision <= periodo.hasta));
  const restantes = await restantePorOriginal(
    prisma,
    companyId,
    delPeriodo
      .filter((f) => !f.esRectificativa && aCentimos(Number(f.totalFactura)) !== 0)
      .map((f) => ({ id: f.id, baseTotal: Number(f.baseTotal), ivaTotal: Number(f.ivaTotal), totalFactura: Number(f.totalFactura) })),
  );
  const t = sumar(delPeriodo);

  // A favor del cliente, con todas sus facturas: lo que ha pagado o le queda por pagar por encima de
  // lo facturado. Sus abonos que rebajan un pendiente de la gestoría (no son una factura de la app) no
  // se le deben.
  const siempre = sumar(todas);
  const enlaces = await prisma.incomeInvoiceRectificada.findMany({
    where: { companyId, originalId: null, partidaPendienteId: { not: null }, rectificativa: { customerId, estadoDocumento: 'FINAL' } },
    select: { partidaPendienteId: true },
  });
  const descontado = await descontadoEnPartidas(companyId, [...new Set(enlaces.map((e) => e.partidaPendienteId!))], hoy);
  const enPartidas = [...descontado.values()].reduce((s, x) => s + aCentimos(x), 0);
  const aFavor = Math.max(0, siempre.cobrado + siempre.pendiente - siempre.facturado - enPartidas);

  return {
    hoy,
    monedaCuenta: perfil.monedaCuenta,
    facturas: delPeriodo.map((f) => {
      const c = cobros.get(f.id);
      return {
        id: f.id,
        numeroCompleto: f.numeroCompleto,
        fechaEmision: f.fechaEmision,
        fechaVencimiento: f.fechaVencimiento,
        base: Number(f.baseTotal),
        total: Number(f.totalFactura),
        cobrado: (c?.cobrado ?? 0) / 100,
        pendiente: (c?.pendiente ?? 0) / 100,
        estado: estadoCobroVenta(f, c, restantes.get(f.id)?.total, hoy),
      };
    }),
    totales: { facturado: t.facturado / 100, cobrado: t.cobrado / 100, pendiente: t.pendiente / 100 },
    aFavor: aFavor / 100,
  };
}
