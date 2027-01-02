/**
 * Reparto de cobros y abonos entre las facturas de venta: que factura
 * sustituye a cual, a cual cuenta cada cobro y cuanto le restan sus abonos.
 * Lo usan la cartera, la ficha del cliente, el mayor de clientes y lo cobrado
 * segun la gestoria. Puro: sin BD ni reloj.
 */
import { aCentimos } from '../utils/money';

function sumarEn(mapa: Map<string, number>, id: string, centimos: number): void {
  mapa.set(id, (mapa.get(id) ?? 0) + centimos);
}

/** Lo que hace falta de una venta para repartir los cobros entre sustituidas y sustitutas. */
export type VentaParaCobros = {
  id: string;
  fechaEmision: string;
  totalFactura: number;
  estado: string;
  /** Sin valor, como null: no es una rectificativa. */
  facturaOriginalId?: string | null;
  tipoRectificativa?: string | null;
  /** Rectificativa de varias: lo que toca a cada original (null: de fuera de la app o de un periodo). */
  partes?: Array<{ originalId: string | null; total: number }>;
};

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
 * Lo que restan a cada factura vigente sus rectificativas en negativo por
 * diferencias, en centimos (negativo): lo que les queda, sin lo ya devuelto al
 * cliente (`cobros`). Con varias originales, a cada una su parte; las filas de
 * fuera de la app o de un periodo no restan de ninguna. `sin`: abonos que no cuentan. `enteras`: lo devuelto
 * no se reparte entre las originales; a cada una, su parte entera mientras quede abono (solo se devuelve lo que a otra le sobra).
 */
export function abonosPorVenta(
  facturas: VentaParaCobros[],
  { sustituta, vigente, propio }: ReturnType<typeof repartoDeCobros>,
  cobros: Map<string, number>,
  sin: Set<string> = new Set(),
  enteras = false,
): Map<string, number> {
  const abonos = new Map<string, number>();
  for (const f of facturas) {
    if (aCentimos(f.totalFactura) >= 0 || f.tipoRectificativa === 'S' || sustituta.has(f.id) || sin.has(f.id)) continue;
    const abono = aCentimos(f.totalFactura) - propio(f, cobros);
    if (abono >= 0) continue;
    if (f.partes?.length) {
      const total = aCentimos(f.totalFactura);
      for (const p of f.partes) {
        if (!p.originalId) continue;
        const parte = enteras ? Math.max(aCentimos(p.total), abono) : Math.round((aCentimos(p.total) * abono) / total);
        if (parte < 0) sumarEn(abonos, vigente(p.originalId), parte);
      }
    } else if (f.facturaOriginalId) sumarEn(abonos, vigente(f.facturaOriginalId), abono);
  }
  return abonos;
}
