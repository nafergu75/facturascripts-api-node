import { prisma } from '../config/database';
import { aCentimos } from '../utils/money';
import { hoyEspana } from '../utils/fechas';
import { cobradoPorFactura, totalCobradoEntre } from './cobrosPagos.service';
import { ventasEnPartidas } from './arranque/partidas.service';
import { perfilEmpresa } from './perfilEmpresa.service';

/**
 * Resumen de cobros de clientes para el panel: lo que queda por cobrar (y lo
 * vencido), lo cobrado en el año y las próximas facturas a cobrar.
 *
 * Solo cuentan las facturas de venta emitidas: estadoDocumento FINAL y sin el
 * estado 'DRAFT', porque antes del 06-10-2026 un borrador era estado 'DRAFT' y
 * al crear estadoDocumento quedó como FINAL (igual que en los movimientos y los
 * impuestos). Los borradores y las proformas no son facturas. Lo pendiente de
 * cada factura es su total menos los cobros activos, igual que en la ficha de
 * la factura y en el mayor de clientes (calcularPendiente, cobrosPagos), y una
 * factura marcada como cobrada a mano sin cobros registrados cuenta como
 * cobrada entera. Todo a fecha de hoy (hora peninsular): un cobro con fecha
 * posterior todavía no ha entrado.
 */

/** Factura de venta emitida, con lo justo para el resumen. */
export interface FacturaVentaCobro {
  id: string;
  numeroCompleto: string | null;
  cliente: string;
  customerId?: string;
  fechaEmision: string;
  fechaVencimiento: string;
  totalFactura: number;
  estado: string;
  facturaOriginalId: string | null;
  /** Solo rectificativas: 'S' (por sustitución) o 'I' (por diferencias). */
  tipoRectificativa?: string | null;
  /**
   * Rectificativas con enlaces (IncomeInvoiceRectificada): la parte de cada
   * fila (total con su signo). Las filas sin originalId (factura de fuera o
   * periodo) no restan de ninguna factura de la app.
   */
  partes?: Array<{ originalId: string | null; total: number }>;
}

export interface FacturaPorCobrar {
  id: string;
  numeroCompleto: string | null;
  cliente: string;
  customerId?: string;
  fechaEmision: string;
  fechaVencimiento: string;
  total: number;
  /** Cobrado hasta hoy (más lo cobrado a la factura que sustituye, si es una rectificativa por sustitución). */
  cobrado: number;
  /** Lo que restan sus rectificativas en negativo. total - cobrado - abonado = pendiente. */
  abonado: number;
  pendiente: number;
  vencida: boolean;
  /** Días desde el vencimiento (0 si no ha vencido). */
  diasRetraso: number;
}

export interface Cifra {
  numero: number;
  importe: number;
}

export interface ResumenCobrosClientes {
  anio: number;
  /** Fecha con la que se ha calculado lo pendiente y lo vencido (AAAA-MM-DD, hora peninsular). */
  hoy: string;
  /** Todas las facturas con algo pendiente, de cualquier año. */
  pendientes: Cifra;
  /** Las pendientes cuyo vencimiento ya ha pasado. */
  vencidas: Cifra;
  /** Las pendientes que ya tienen algún cobro parcial. */
  parcialmenteCobradas: Cifra;
  /** Facturas emitidas en el año y cobradas enteras (importe: lo neto tras sus rectificativas). */
  cobradas: Cifra;
  /** Suma de los cobros registrados con fecha en el año, hasta hoy (sean de facturas de ese año o de antes). */
  cobradoEnElAnio: number;
  /** Hasta 8 facturas pendientes, primero las que vencen (o vencieron) antes. */
  proximas: FacturaPorCobrar[];
  criterio: Record<'pendientes' | 'vencidas' | 'cobradas' | 'cobradoEnElAnio' | 'rectificativas', string>;
}

export const CRITERIO_COBROS: ResumenCobrosClientes['criterio'] = {
  pendientes:
    'Facturas de venta emitidas (sin borradores ni proformas) de cualquier año con importe pendiente a fecha de hoy: total menos los cobros activos, descontando sus rectificativas. Un cobro con fecha posterior a hoy no resta hasta que llega esa fecha. Una deuda antigua sigue pendiente aunque se mire otro año.',
  vencidas: 'Pendientes cuyo vencimiento es anterior a hoy (hora peninsular).',
  cobradas:
    'Facturas emitidas en el año elegido (por fecha de emisión) sin nada pendiente a fecha de hoy, incluidas las marcadas como cobradas a mano. El importe es lo neto tras sus rectificativas (total menos abonos). Una factura anulada entera por una rectificativa no cuenta.',
  cobradoEnElAnio:
    'Suma de los cobros registrados con fecha en el año elegido, hasta hoy. No incluye las facturas marcadas como cobradas a mano sin registrar el cobro, porque no tienen fecha de cobro.',
  rectificativas:
    'Una rectificativa en negativo no es un cobro pendiente: resta de lo pendiente de la factura que rectifica mientras esta tenga algo por cobrar (sin bajar de cero); si rectifica varias, a cada una su parte. Si la original ya estaba cobrada, el abono se debe al cliente y no cuenta como pendiente. El abono de un periodo (rappel) o de una factura de fuera de la app no resta de ninguna factura: queda a favor del cliente en su ficha. Una rectificativa por sustitución (tipo S) ocupa el lugar de la original: la original deja de contar y lo que se le cobró se descuenta de la sustituta. Las rectificativas en positivo por diferencias se tratan como una factura más.',
};

const MAX_PROXIMAS = 8;
const DIA_MS = 86_400_000;
const aEuros = (centimos: number): number => centimos / 100;

function diasEntre(desde: string, hasta: string): number {
  return Math.round((Date.parse(`${hasta}T00:00:00Z`) - Date.parse(`${desde}T00:00:00Z`)) / DIA_MS);
}

function sumarEn(mapa: Map<string, number>, id: string, centimos: number): void {
  mapa.set(id, (mapa.get(id) ?? 0) + centimos);
}

/** Cómo está de cobro una venta con total positivo, en céntimos, con las reglas de la cartera. */
export interface CobroDeVenta {
  /** La ha sustituido una rectificativa por sustitución (S): ya no se cobra esta, sino la sustituta. */
  sustituida: boolean;
  /**
   * Cobrado hasta hoy (entera, si se marcó cobrada a mano), más lo que se cobró a la factura que
   * sustituye (si es una S). En un abono, lo devuelto al cliente, en negativo.
   */
  cobrado: number;
  /** Lo que le restan sus rectificativas en negativo (0 o negativo). */
  abono: number;
  /** Total más abono: lo que queda de la factura después de sus abonos. */
  neto: number;
  /** Lo que queda por cobrar a hoy (0 si no queda nada). */
  pendiente: number;
}

/** Lo que hace falta de una venta para repartir los cobros entre sustituidas y sustitutas. */
export type VentaParaCobros = Pick<FacturaVentaCobro, 'id' | 'fechaEmision' | 'totalFactura' | 'estado' | 'facturaOriginalId' | 'tipoRectificativa'>;

/**
 * Qué factura sustituye a cuál y a cuál cuenta cada cobro. La usan la cartera
 * (cobrosDeVentas) y el mayor de clientes (pendientesSegunFacturas). Puro.
 */
export function repartoDeCobros(facturas: VentaParaCobros[], cobradoPorId: Map<string, number>) {
  // Rectificativas por sustitución: la original deja de contar y cuenta la
  // sustituta. Si una original tiene varias, la última emitida.
  const existe = new Set(facturas.map((f) => f.id));
  const sustituta = new Map<string, string>();
  const emisionSustituta = new Map<string, string>();
  for (const f of facturas) {
    const original = f.facturaOriginalId;
    if (f.tipoRectificativa !== 'S' || !original || original === f.id || !existe.has(original)) continue;
    const previa = emisionSustituta.get(original);
    if (previa === undefined || previa <= f.fechaEmision) {
      sustituta.set(original, f.id);
      emisionSustituta.set(original, f.fechaEmision);
    }
  }
  /** La factura que cuenta en lugar de `id`: la última de su cadena de sustituciones. */
  const vigente = (id: string): string => {
    const vistas = new Set<string>();
    let actual = id;
    while (sustituta.has(actual) && !vistas.has(actual)) {
      vistas.add(actual);
      actual = sustituta.get(actual)!;
    }
    return actual;
  };

  /** Las facturas que cada una sustituye directamente. */
  const sustituidasPor = new Map<string, VentaParaCobros[]>();
  for (const f of facturas) {
    const s = sustituta.get(f.id);
    if (s) sustituidasPor.set(s, [...(sustituidasPor.get(s) ?? []), f]);
  }

  // Lo cobrado de cada factura, en céntimos, con los cobros de `cobros` (todos o
  // los de hasta hoy): lo suyo (`propio`) y lo de las que sustituye (`heredado`).
  const heredado = (id: string, cobros: Map<string, number>, vistas: Set<string> = new Set()): number => {
    if (vistas.has(id)) return 0;
    const v = new Set(vistas).add(id);
    return (sustituidasPor.get(id) ?? []).reduce((s, o) => s + propio(o, cobros, v) + heredado(o.id, cobros, v), 0);
  };
  /**
   * PAID sin cobros registrados es «cobrada a mano» (antes de existir los
   * cobros). No lo es una sustituta que nace PAID porque su original ya estaba
   * cobrada (recalcularEstadoCobroVenta), ni un abono: el suyo queda PAID al
   * anular una devolución, sin que se haya devuelto nada.
   */
  const aMano = (f: VentaParaCobros, vistas?: Set<string>): boolean => {
    const total = aCentimos(f.totalFactura);
    return f.estado === 'PAID' && total > 0 && aCentimos(cobradoPorId.get(f.id) ?? 0) === 0 && heredado(f.id, cobradoPorId, vistas) < total;
  };
  const propio = (f: VentaParaCobros, cobros: Map<string, number>, vistas?: Set<string>): number =>
    aMano(f, vistas) ? aCentimos(f.totalFactura) - heredado(f.id, cobros, vistas) : aCentimos(cobros.get(f.id) ?? 0);

  return { sustituta, vigente, propio, heredado };
}

/**
 * Lo cobrado y lo pendiente de cada venta con total positivo (las rectificativas
 * en negativo no salen: ya restan de sus originales). Es el cálculo de la
 * cartera de cobros (resumirCobrosClientes), para que el panel diga lo mismo.
 * Puro: sin BD ni reloj. `hastaHoy`: los cobros con fecha hasta hoy (opciones.cobradoHastaHoy de resumirCobrosClientes).
 * `conAbonos`: salen también las de total negativo o cero, sin nada pendiente (la ficha del cliente las suma).
 * `enPartida`: lo que queda (en euros) de las que la gestoría trajo como pendientes. Es lo más que se
 * debe de ellas: el resto se cobró, dentro o fuera de la app.
 */
export function cobrosDeVentas(
  facturas: FacturaVentaCobro[],
  cobradoPorId: Map<string, number>,
  hastaHoy: Map<string, number> = cobradoPorId,
  opciones: { conAbonos?: boolean; enPartida?: Map<string, number> } = {},
): Map<string, CobroDeVenta> {
  const { sustituta, vigente, propio, heredado } = repartoDeCobros(facturas, cobradoPorId);

  // Rectificativas en negativo por diferencias: lo que les queda (en céntimos,
  // negativo; lo devuelto al cliente ya no) se descuenta de la factura que
  // rectifican. Con varias originales, a cada una su parte; las filas de fuera
  // de la app o de un periodo no restan de ninguna.
  const abonos = new Map<string, number>();
  for (const f of facturas) {
    if (aCentimos(f.totalFactura) >= 0 || f.tipoRectificativa === 'S' || sustituta.has(f.id)) continue;
    const abono = aCentimos(f.totalFactura) - propio(f, hastaHoy);
    if (abono >= 0) continue;
    if (f.partes?.length) {
      const total = aCentimos(f.totalFactura);
      for (const p of f.partes) {
        if (!p.originalId) continue;
        const parte = Math.round((aCentimos(p.total) * abono) / total);
        if (parte < 0) sumarEn(abonos, vigente(p.originalId), parte);
      }
    } else if (f.facturaOriginalId) sumarEn(abonos, vigente(f.facturaOriginalId), abono);
  }

  const out = new Map<string, CobroDeVenta>();
  for (const f of facturas) {
    if (sustituta.has(f.id)) {
      out.set(f.id, { sustituida: true, cobrado: 0, abono: 0, neto: 0, pendiente: 0 });
      continue;
    }
    const total = aCentimos(f.totalFactura);
    const cobrado = propio(f, hastaHoy) + heredado(f.id, hastaHoy);
    // Fuera: rectificativas en negativo (ya aplicadas) y facturas a cero.
    if (total <= 0) {
      if (opciones.conAbonos) out.set(f.id, { sustituida: false, cobrado, abono: 0, neto: total, pendiente: 0 });
      continue;
    }
    const abono = abonos.get(f.id) ?? 0;
    const neto = total + abono;
    const queda = opciones.enPartida?.get(f.id);
    const tope = queda === undefined ? Infinity : Math.max(0, aCentimos(queda));
    const pendiente = Math.max(0, neto - cobrado);
    out.set(f.id, pendiente > tope ? { sustituida: false, cobrado: neto - tope, abono, neto, pendiente: tope } : { sustituida: false, cobrado, abono, neto, pendiente });
  }
  return out;
}

/**
 * Estado de cobro de una venta emitida, en texto (panel y ficha del cliente).
 * Las rectificativas en positivo (la de sustitución, que es la que se cobra, y
 * la que sube) tienen el estado de sus cobros, como cualquier venta.
 * `restante`: lo que queda de la original después de sus rectificativas (restantePorOriginal). Puro.
 */
export function estadoCobroVenta(
  f: { totalFactura: unknown; esRectificativa: boolean; estado: string; fechaVencimiento: string },
  c: CobroDeVenta | undefined,
  restante: number | undefined,
  hoy: string,
): string {
  const total = aCentimos(Number(f.totalFactura));
  // Un abono (o una rectificativa a cero) no se cobra: resta de lo que rectifica.
  if (total < 0 || (f.esRectificativa && total === 0)) return 'Rectificativa';
  // La ocupa la rectificativa que la sustituye: ya no se cobra esta.
  if (c?.sustituida) return 'Sustituida';
  // Sus rectificativas la dejan a cero (como «anuladaPorCompleto» en la ficha).
  if ((restante !== undefined && aCentimos(restante) === 0) || (c && c.neto <= 0)) return 'Anulada';
  // Nada pendiente (por sus cobros, a mano o por lo que restan sus abonos), o una venta a cero.
  if (!c || c.pendiente === 0) return 'Cobrada';
  if (f.estado === 'OVERDUE' || f.fechaVencimiento < hoy) return 'Vencida';
  return c.cobrado > 0 ? 'Cobrada en parte' : 'Pendiente de cobro';
}

/**
 * Calcula el resumen a partir de las facturas emitidas y lo cobrado por factura
 * (cobros activos). Puro: sin BD ni reloj.
 *
 * `cobradoPorId` son todos los cobros activos y `opciones.cobradoHastaHoy` los
 * que tienen fecha hasta hoy (por defecto, todos). Lo pendiente se calcula con
 * los de hasta hoy; el resto solo sirve para no tomar por "cobrada a mano" una
 * factura cuyo cobro tiene fecha futura.
 */
export function resumirCobrosClientes(
  facturas: FacturaVentaCobro[],
  cobradoPorId: Map<string, number>,
  opciones: { anio: number; hoy: string; cobradoEnElAnio: number; cobradoHastaHoy?: Map<string, number>; enPartida?: Map<string, number>; maxProximas?: number },
): ResumenCobrosClientes {
  const cobros = cobrosDeVentas(facturas, cobradoPorId, opciones.cobradoHastaHoy ?? cobradoPorId, { enPartida: opciones.enPartida });
  const prefijoAnio = `${opciones.anio}-`;
  const pendientes: FacturaPorCobrar[] = [];
  const cobradas = { numero: 0, centimos: 0 };

  for (const f of facturas) {
    const c = cobros.get(f.id);
    // Fuera: rectificativas en negativo (ya aplicadas), facturas a cero y facturas sustituidas.
    if (!c || c.sustituida) continue;
    const { abono, neto, pendiente } = c;

    if (pendiente > 0) {
      pendientes.push({
        id: f.id,
        numeroCompleto: f.numeroCompleto,
        cliente: f.cliente,
        ...(f.customerId ? { customerId: f.customerId } : {}),
        fechaEmision: f.fechaEmision,
        fechaVencimiento: f.fechaVencimiento,
        total: aEuros(aCentimos(f.totalFactura)),
        cobrado: aEuros(c.cobrado),
        abonado: abono === 0 ? 0 : aEuros(-abono),
        pendiente: aEuros(pendiente),
        vencida: f.fechaVencimiento < opciones.hoy,
        diasRetraso: Math.max(0, diasEntre(f.fechaVencimiento, opciones.hoy)),
      });
    } else if (neto > 0 && f.fechaEmision.startsWith(prefijoAnio)) {
      // Cobrada del todo: por sus cobros, a mano, o lo que quedaba tras una rectificativa.
      cobradas.numero++;
      cobradas.centimos += neto;
    }
  }

  const suma = (lista: FacturaPorCobrar[]): Cifra => ({
    numero: lista.length,
    importe: aEuros(lista.reduce((s, f) => s + aCentimos(f.pendiente), 0)),
  });

  const proximas = [...pendientes]
    .sort(
      (a, b) =>
        a.fechaVencimiento.localeCompare(b.fechaVencimiento) ||
        a.fechaEmision.localeCompare(b.fechaEmision) ||
        (a.numeroCompleto ?? '').localeCompare(b.numeroCompleto ?? '', 'es', { numeric: true }),
    )
    .slice(0, opciones.maxProximas ?? MAX_PROXIMAS);

  return {
    anio: opciones.anio,
    hoy: opciones.hoy,
    pendientes: suma(pendientes),
    vencidas: suma(pendientes.filter((f) => f.vencida)),
    parcialmenteCobradas: suma(pendientes.filter((f) => aCentimos(f.cobrado) > 0)),
    cobradas: { numero: cobradas.numero, importe: aEuros(cobradas.centimos) },
    cobradoEnElAnio: aEuros(aCentimos(opciones.cobradoEnElAnio)),
    proximas,
    criterio: CRITERIO_COBROS,
  };
}

/** Facturas de venta emitidas de la empresa (sin borradores ni proformas), con su cliente. */
async function facturasEmitidas(companyId: string): Promise<FacturaVentaCobro[]> {
  const filas = await prisma.incomeInvoice.findMany({
    // estado DRAFT: borradores de antes de estadoDocumento, que quedaron como FINAL.
    where: { companyId, estadoDocumento: 'FINAL', estado: { not: 'DRAFT' } },
    select: {
      id: true,
      numeroCompleto: true,
      fechaEmision: true,
      fechaVencimiento: true,
      totalFactura: true,
      estado: true,
      facturaOriginalId: true,
      tipoRectificativa: true,
      customerId: true,
      customer: { select: { nombreFiscal: true } },
      enlacesRectifica: { select: { originalId: true, baseRectificada: true, cuotaRectificada: true, retencionRectificada: true } },
    },
  });
  return filas.map(({ customer, enlacesRectifica, ...f }) => ({
    ...f,
    totalFactura: Number(f.totalFactura),
    cliente: customer.nombreFiscal,
    ...(enlacesRectifica.length
      ? {
          partes: enlacesRectifica.map((e) => ({
            originalId: e.originalId,
            total: (aCentimos(Number(e.baseRectificada ?? 0)) + aCentimos(Number(e.cuotaRectificada ?? 0)) - aCentimos(Number(e.retencionRectificada ?? 0))) / 100,
          })),
        }
      : {}),
  }));
}

/** Las ventas emitidas con todo lo cobrado, lo cobrado hasta `hoy` y lo que queda en su partida, para cobrosDeVentas. */
async function ventasYCobros(companyId: string, hoy: string) {
  const [facturas, cobrado, cobradoHastaHoy, partidas] = await Promise.all([
    facturasEmitidas(companyId),
    cobradoPorFactura(companyId, 'INGRESO'),
    cobradoPorFactura(companyId, 'INGRESO', hoy),
    ventasEnPartidas(companyId, hoy),
  ]);
  const enPartida = new Map<string, number>();
  if (partidas.length) {
    // Facturas que la gestoría trajo como pendientes: su cobro se apunta en la partida, no en la factura.
    const { monedaCuenta } = await perfilEmpresa(companyId);
    for (const p of partidas) {
      cobrado.set(p.incomeInvoiceId, (cobrado.get(p.incomeInvoiceId) ?? 0) + p.cobrado);
      cobradoHastaHoy.set(p.incomeInvoiceId, (cobradoHastaHoy.get(p.incomeInvoiceId) ?? 0) + p.cobradoHastaHoy);
      // Una factura puede venir en dos partidas (dos subcuentas): queda la suma.
      enPartida.set(p.incomeInvoiceId, (enPartida.get(p.incomeInvoiceId) ?? 0) + p.pendiente);
    }
    // Lo que queda en otra moneda no se compara con un total en la de cuenta, salvo que no quede nada.
    for (const p of partidas) if (p.moneda !== monedaCuenta && p.pendiente > 0) enPartida.delete(p.incomeInvoiceId);
  }
  return { facturas, cobrado, cobradoHastaHoy, enPartida };
}

/** El resumen del panel, con la moneda en que van sus importes. */
export interface ResumenCobrosPanel extends ResumenCobrosClientes {
  /** Moneda de cuenta de la empresa: la de todos los importes (EUR, o USD en una de EE. UU.). */
  monedaCuenta: string;
}

/** Resumen de cobros de clientes de la empresa para el año indicado, a fecha de `hoy`. */
export async function resumenCobrosClientes(companyId: string, anio: number, hoy: string = hoyEspana()): Promise<ResumenCobrosPanel> {
  const finAnio = `${anio}-12-31`;
  const [{ facturas, cobrado, cobradoHastaHoy, enPartida }, cobradoEnElAnio, perfil] = await Promise.all([
    ventasYCobros(companyId, hoy),
    totalCobradoEntre(companyId, 'INGRESO', `${anio}-01-01`, finAnio < hoy ? finAnio : hoy),
    perfilEmpresa(companyId),
  ]);
  // El resumen del panel no lleva el id del cliente (su respuesta no cambia).
  const sinCliente = facturas.map(({ customerId: _customerId, ...f }) => f);
  return { ...resumirCobrosClientes(sinCliente, cobrado, { anio, hoy, cobradoEnElAnio, cobradoHastaHoy, enPartida }), monedaCuenta: perfil.monedaCuenta };
}

export interface FacturasPorCobrar {
  hoy: string;
  /** Todas las facturas con algo pendiente, de cualquier año, primero las que vencen (o vencieron) antes. */
  facturas: FacturaPorCobrar[];
  pendientes: Cifra;
  vencidas: Cifra;
}

/**
 * Lista completa de facturas de venta pendientes de cobro a fecha de `hoy`, con
 * las mismas reglas que el resumen del panel (rectificativas, cobros con fecha
 * futura, cobradas a mano). Solo lectura. La usa Carmen.
 */
export async function facturasPorCobrar(companyId: string, hoy: string = hoyEspana()): Promise<FacturasPorCobrar> {
  const { facturas, cobrado, cobradoHastaHoy, enPartida } = await ventasYCobros(companyId, hoy);
  const r = resumirCobrosClientes(facturas, cobrado, {
    anio: Number(hoy.slice(0, 4)),
    hoy,
    cobradoEnElAnio: 0,
    cobradoHastaHoy,
    enPartida,
    maxProximas: Number.POSITIVE_INFINITY,
  });
  return { hoy, facturas: r.proximas, pendientes: r.pendientes, vencidas: r.vencidas };
}

/**
 * Cómo está de cobro cada venta emitida de la empresa a fecha de `hoy`, con las
 * mismas reglas que la cartera (rectificativas, sustituciones, cobros con fecha
 * futura y cobradas a mano). Solo lectura. La usan el panel («Últimas facturas») y la ficha del cliente.
 */
export async function cobrosDeVentasEmitidas(companyId: string, hoy: string = hoyEspana(), conAbonos = false): Promise<Map<string, CobroDeVenta>> {
  const { facturas, cobrado, cobradoHastaHoy, enPartida } = await ventasYCobros(companyId, hoy);
  return cobrosDeVentas(facturas, cobrado, cobradoHastaHoy, { conAbonos, enPartida });
}
