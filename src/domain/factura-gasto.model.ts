/**
 * Facturas de gasto (ExpenseInvoice): reglas puras que comparten el alta, la
 * edicion y la anulacion, el listado y los modelos fiscales (303, 390, 347,
 * 349, 111, 115 y 190). Sin acceso a la BD.
 *
 * Los importes se suman en centimos (utils/money), como en nominas/fiscal.ts.
 */
import type { Prisma } from '@prisma/client';
import { aCentimos } from '../utils/money';

export const TIPOS_GASTO = ['COMPRA', 'SERVICIO_PROFESIONAL', 'ALQUILER', 'SUMINISTROS'] as const;
export type TipoGasto = (typeof TIPOS_GASTO)[number];

export const esTipoGasto = (v: unknown): v is TipoGasto => typeof v === 'string' && (TIPOS_GASTO as readonly string[]).includes(v);

/** Etiqueta en pantalla, cuenta de gasto por defecto, cuenta del acreedor y retenciones admitidas. */
export const TIPO_GASTO_INFO: Record<TipoGasto, { texto: string; cuenta: string; acreedor: '400' | '410'; retenciones: number[] }> = {
  COMPRA: { texto: 'Compras de mercaderías', cuenta: '600', acreedor: '400', retenciones: [0] },
  SERVICIO_PROFESIONAL: { texto: 'Profesionales independientes', cuenta: '623', acreedor: '410', retenciones: [0, 7, 15, 19] },
  ALQUILER: { texto: 'Alquileres', cuenta: '621', acreedor: '410', retenciones: [0, 19] },
  SUMINISTROS: { texto: 'Suministros y otros servicios', cuenta: '628', acreedor: '410', retenciones: [0] },
};

/** Tipos de IVA que admite una factura de gasto. */
export const TIPOS_IVA_GASTO = [0, 4, 5, 10, 21] as const;

/** Estados de las facturas anteriores al alta con asiento: se pueden contabilizar con el boton. */
export const ESTADOS_SIN_CONTABILIZAR = ['PENDING', 'OVERDUE', 'CONFIRMED'];

/** Texto del estado de la factura (no el de pago). */
export function textoEstadoGasto(estado: string): string {
  if (estado === 'DRAFT') return 'Pendiente de revisar';
  if (estado === 'ACCOUNTED') return 'Contabilizada';
  if (estado === 'ANULADA') return 'Anulada';
  return 'Sin contabilizar';
}

/** Texto del estado de pago. Una factura vencida sin pagar del todo sale como «Vencida». */
export function textoEstadoPago(estadoPago: string, vencida: boolean): string {
  if (estadoPago === 'PAGADA') return 'Pagada';
  if (vencida) return 'Vencida';
  if (estadoPago === 'PARCIAL') return 'Pagada en parte';
  return 'Pendiente de pago';
}

/** Vencida sin pagar del todo. Un abono (total < 0) nunca vence: es dinero a favor de la empresa. */
export const esVencida = (f: { estado: string; estadoPago: string; fechaVencimiento: string; totalFactura?: number | null }, hoy: string): boolean =>
  f.estado !== 'ANULADA' && f.estadoPago !== 'PAGADA' && f.fechaVencimiento < hoy && !(Number(f.totalFactura ?? 0) < 0);

/** Filtro de "vigentes" para resumenes no fiscales: ni borradores del lector ni anuladas. */
export const GASTO_VIGENTE: { estado: { notIn: string[] } } = { estado: { notIn: ['DRAFT', 'ANULADA'] } };

/**
 * Cuenta de inmovilizado: todo el grupo 2 del PGC (20 a 29). Una compra de
 * inmovilizado no es un gasto del año (se amortiza): el panel la deja fuera
 * de los gastos (decision del usuario, 13-10-2026). Su IVA si es soportado.
 * Las casillas de bienes de inversion del 303 y del 390 van con su propio
 * criterio (esLineaBienInversionIva), que no es el mismo.
 */
export const PREFIJO_INMOVILIZADO = '2';
export const esCuentaInmovilizado = (cuenta: string | null | undefined): boolean => String(cuenta ?? '').trim().startsWith(PREFIJO_INMOVILIZADO);

/** Cuentas de inmovilizado que admite una linea de compra (las mismas que la ficha de Inmovilizado): 20, 21, 22 y 23. */
export const RE_CUENTA_INMOVILIZADO_LINEA = /^2[0-3]\d{1,8}$/;

/**
 * Umbral del art. 108.Dos.5.º LIVA, en centimos: no son bienes de inversion los
 * de valor de adquisicion INFERIOR a 3.005,06 € (FIS-07, C1: 3.005,06 € justos
 * si lo son). Decision pendiente DP1: se mide por unidad.
 */
export const UMBRAL_BIEN_INVERSION_CENTIMOS = 300506;

/** Cuenta de un bien corporal a efectos del art. 108 LIVA: 21, 22 o 23 (no el intangible 20 ni el financiero 24 a 26). */
export const esCuentaBienCorporal = (cuenta: string | null | undefined): boolean => /^2[1-3]\d/.test(String(cuenta ?? '').trim());

/**
 * Linea que va a las casillas de bienes de inversion del 303 y del 390 (art.
 * 108 LIVA): bien corporal (21 inmovilizado material, 22 inversiones
 * inmobiliarias, 23 en curso; no el intangible 20 ni el financiero 24-26) y
 * valor por unidad, sin IVA, de 3.005,06 € o mas. Va aparte del panel
 * (esCuentaInmovilizado), que deja fuera de los gastos todo el grupo 2. En
 * valor absoluto: un abono de un bien de inversion tambien lleva la marca.
 */
export function esLineaBienInversionIva(l: { accountCode?: string | null; baseLine: number | string | { toString(): string }; cantidad?: number | string | { toString(): string } | null }): boolean {
  if (!esCuentaBienCorporal(l.accountCode)) return false;
  const cantidad = Number(l.cantidad) > 0 ? Number(l.cantidad) : 1;
  return Math.abs(aCentimos(Number(l.baseLine) || 0)) / cantidad >= UMBRAL_BIEN_INVERSION_CENTIMOS;
}

/**
 * Marca de bien de inversion de una linea de un abono o rectificativa de
 * proveedor (FIS-07, C2): la hereda de la original, porque su base suele ser
 * pequeña o cero (una ERROR_IVA que reduce netea en las casillas de su periodo y
 * tiene que restar en las mismas que la original). Es de inversion si alguna
 * linea de inversion de una original de la app va a la misma cuenta. Si
 * rectifica algo que no esta en la app (o un periodo), solo el criterio de la
 * cuenta (21 a 23), sin umbral: decision pendiente.
 */
export function esLineaRectificativaBienInversionIva(
  l: { accountCode?: string | null },
  originales: Array<{ lineas: Array<Parameters<typeof esLineaBienInversionIva>[0]> }>,
  conOriginalFuera: boolean,
): boolean {
  const c = String(l.accountCode ?? '').trim();
  if (!esCuentaBienCorporal(c)) return false;
  if (originales.some((o) => o.lineas.some((x) => String(x.accountCode ?? '').trim() === c && esLineaBienInversionIva(x)))) return true;
  return conOriginalFuera;
}

/** Fecha del asiento, del libro de IVA y de los modelos: la de registro si la hay. */
export const fechaContableGasto = (f: { fechaEmision: string; fechaRegistro?: string | null }): string => f.fechaRegistro || f.fechaEmision;

/** Numero del proveedor normalizado para el indice unico: mayusculas y sin espacios. */
export const normalizarNumeroProveedor = (s: string): string => s.trim().toUpperCase().replace(/\s+/g, '');

/** Tipo de retencion del libro de retenciones segun el tipo de gasto. */
export const tipoRetencionLibro = (tipoGasto: string): 'ARRENDAMIENTO' | 'PROFESIONAL' => (tipoGasto === 'ALQUILER' ? 'ARRENDAMIENTO' : 'PROFESIONAL');

/** Tipo de gasto que corresponde a la cuenta sugerida por el lector. */
export function tipoGastoDeCuenta(cuenta: string | null | undefined): TipoGasto {
  const c = String(cuenta ?? '');
  // Inmovilizado (FIS-07): solo va en facturas de tipo «Compras».
  if (/^2[0-3]/.test(c)) return 'COMPRA';
  if (c.startsWith('621')) return 'ALQUILER';
  if (c.startsWith('623')) return 'SERVICIO_PROFESIONAL';
  if (c.startsWith('600')) return 'COMPRA';
  return 'SUMINISTROS';
}

export interface DatosFiscalesGasto {
  estado: string;
  fechaEmision: string;
  fechaRegistro?: string | null;
  anuladaEn?: string | null;
  anulacionAsientoId?: string | null;
  /** Rectificativa ERROR_IVA que reduce: su IVA va al periodo de la original (solo 303, 390 y libro de IVA). */
  fechaImputacionIva?: string | null;
}

/**
 * Donde y con que signo cuenta una factura de gasto en los modelos:
 *  - DRAFT (del lector, asiento sin aprobar): no cuenta.
 *  - ANULADA sin contraasiento (se anulo con el periodo abierto): no cuenta.
 *  - ANULADA con contraasiento: suma en su periodo y resta en el de la anulacion.
 *  - El resto (contabilizadas y anteriores sin contabilizar): en su fecha contable.
 */
export function aparicionesFiscales(f: DatosFiscalesGasto): Array<{ fecha: string; signo: 1 | -1 }> {
  if (f.estado === 'DRAFT') return [];
  const contable = fechaContableGasto(f);
  if (f.estado === 'ANULADA') {
    if (!f.anulacionAsientoId || !f.anuladaEn) return [];
    return [
      { fecha: contable, signo: 1 },
      { fecha: f.anuladaEn, signo: -1 },
    ];
  }
  return [{ fecha: contable, signo: 1 }];
}

/** Las apariciones de una factura con fecha entre `desde` y `hasta` (ambas incluidas). */
export const aparicionesEntre = (f: DatosFiscalesGasto, desde: string, hasta: string) =>
  aparicionesFiscales(f).filter((a) => a.fecha >= desde && a.fecha <= hasta);

/**
 * Las apariciones de aparicionesFiscales con la fecha del IVA de cada una
 * (`fechaIva`): la de imputacion en la positiva de una rectificativa ERROR_IVA
 * que reduce (el periodo de su original); en el resto, la misma fecha. Solo la
 * leen el 303, el 390 y el libro de IVA: el 347, el 349 y las retenciones
 * siguen con la fecha contable (`fecha`).
 */
export function aparicionesConIva(f: DatosFiscalesGasto): Array<{ fecha: string; fechaIva: string; signo: 1 | -1 }> {
  return aparicionesFiscales(f).map((a) => ({ ...a, fechaIva: a.signo > 0 && f.fechaImputacionIva ? f.fechaImputacionIva : a.fecha }));
}

/** Las apariciones cuyo IVA cae entre `desde` y `hasta`. */
export const aparicionesIvaEntre = (f: DatosFiscalesGasto, desde: string, hasta: string) =>
  aparicionesConIva(f).filter((a) => a.fechaIva >= desde && a.fechaIva <= hasta);

/**
 * Donde cuenta una factura de gasto en los modelos de RETENCIONES (111, 115 y
 * 190). Estos no admiten casillas negativas ni compensan con otro periodo:
 * una anulada nunca resta. Si su retencion ya se declaro (el 111 o el 115 de
 * su periodo esta presentado) se queda en ese periodo, que habra que
 * rectificar si no se llego a pagar; si no, no cuenta en ninguno.
 */
export function aparicionesRetencionEntre(
  f: DatosFiscalesGasto,
  desde: string,
  hasta: string,
  retencionDeclarada: boolean,
): Array<{ fecha: string; signo: 1 }> {
  if (f.estado === 'ANULADA') {
    const contable = fechaContableGasto(f);
    return retencionDeclarada && f.anulacionAsientoId && contable >= desde && contable <= hasta ? [{ fecha: contable, signo: 1 }] : [];
  }
  return aparicionesEntre(f, desde, hasta).map((a) => ({ fecha: a.fecha, signo: 1 as const }));
}

/** Periodos en que se puede haber presentado el modelo de una fecha: su trimestre y su mes. */
export const periodosDeFecha = (fecha: string): string[] => [`${Math.ceil(Number(fecha.slice(5, 7)) / 3)}T`, fecha.slice(5, 7)];

/**
 * where de Prisma con las facturas que PUEDEN aparecer entre `desde` y `hasta`.
 * Despues se filtra con aparicionesFiscales (o aparicionesEntre).
 */
export function whereGastosFiscales(companyId: string, desde: string, hasta: string): Prisma.ExpenseInvoiceWhereInput {
  const rango = { gte: desde, lte: hasta };
  const porFechaContable: Prisma.ExpenseInvoiceWhereInput[] = [{ fechaRegistro: rango }, { fechaRegistro: null, fechaEmision: rango }];
  return {
    companyId,
    OR: [
      { estado: { notIn: ['DRAFT', 'ANULADA'] }, OR: porFechaContable },
      { estado: 'ANULADA', anulacionAsientoId: { not: null }, OR: [...porFechaContable, { anuladaEn: rango }] },
    ],
  };
}

/**
 * whereGastosFiscales mas las rectificativas cuyo IVA se imputa a un periodo
 * entre `desde` y `hasta` (ERROR_IVA que reduce: el de su original).
 */
export function whereGastosIva(companyId: string, desde: string, hasta: string): Prisma.ExpenseInvoiceWhereInput {
  return {
    OR: [whereGastosFiscales(companyId, desde, hasta), { companyId, estado: { notIn: ['DRAFT', 'ANULADA'] }, fechaImputacionIva: { gte: desde, lte: hasta } }],
  };
}

const euros = (centimos: number) => Math.round(centimos) / 100;

/**
 * Importe con IVA de una factura de gasto que va al 347: sin las lineas con
 * retencion de IRPF (profesionales y alquileres), que ya se declaran en el 190
 * y en el 180 (art. 33.2 del RD 1065/2007). Sin lineas, toda la factura o nada.
 */
export function importe347Gasto(f: {
  baseTotal: number;
  ivaTotal: number;
  retencionTotal: number;
  lineas?: Array<{ tipoRetencion: number; baseLine: number; ivaImporte: number }>;
}): number {
  const lineas = f.lineas ?? [];
  if (!lineas.length) return aCentimos(Number(f.retencionTotal) || 0) !== 0 ? 0 : euros(aCentimos(Number(f.baseTotal) || 0) + aCentimos(Number(f.ivaTotal) || 0));
  return euros(
    lineas.filter((l) => !(Number(l.tipoRetencion) > 0)).reduce((a, l) => a + aCentimos(Number(l.baseLine) || 0) + aCentimos(Number(l.ivaImporte) || 0), 0),
  );
}

/**
 * Base sujeta a retencion y cuota por porcentaje, a partir de las lineas. Sin
 * lineas, o si las lineas no cuadran con la cabecera (facturas antiguas), la
 * cabecera: el porcentaje guardado o, si es 0, el que resulta de la cuota.
 */
export function desgloseRetencionGasto(f: {
  baseTotal: number;
  retencionTotal: number;
  tipoRetencion?: number | null;
  lineas?: Array<{ tipoRetencion: number; baseLine: number; retencionImporte: number }>;
}): Array<{ porcentaje: number; base: number; cuota: number }> {
  const total = aCentimos(Number(f.retencionTotal) || 0);
  if (total === 0) return [];
  const lineas = (f.lineas ?? []).filter((l) => Number(l.tipoRetencion) > 0);
  const deLineas = lineas.reduce((a, l) => a + aCentimos(Number(l.retencionImporte) || 0), 0);
  if (lineas.length && deLineas === total) {
    const grupos = new Map<number, { base: number; cuota: number }>();
    for (const l of lineas) {
      const g = grupos.get(Number(l.tipoRetencion)) ?? { base: 0, cuota: 0 };
      g.base += aCentimos(Number(l.baseLine) || 0);
      g.cuota += aCentimos(Number(l.retencionImporte) || 0);
      grupos.set(Number(l.tipoRetencion), g);
    }
    return [...grupos]
      .sort((a, b) => b[0] - a[0])
      .map(([porcentaje, g]) => ({ porcentaje, base: euros(g.base), cuota: euros(g.cuota) }));
  }
  const base = Number(f.baseTotal) || 0;
  const porcentaje = Number(f.tipoRetencion) > 0 ? Number(f.tipoRetencion) : base ? Math.round((euros(total) / base) * 100) : 0;
  return [{ porcentaje, base: euros(aCentimos(base)), cuota: euros(total) }];
}

/**
 * Tipos de cabecera de la factura: el IVA de la mayor base y la retencion de
 * la mayor base con retencion (0 si no hay). Antes se quedaban en 21 y 0 por
 * defecto y el 111 salia como «Profesionales (0 %)».
 */
export function cabeceraTipos(lineas: Array<{ tipoIva: number; tipoRetencion: number; baseLine: number }>): { tipoIva: number; tipoRetencion: number } {
  const mayor = (filtro: (l: { tipoRetencion: number }) => boolean, campo: 'tipoIva' | 'tipoRetencion') => {
    const bases = new Map<number, number>();
    for (const l of lineas.filter(filtro)) bases.set(l[campo], (bases.get(l[campo]) ?? 0) + aCentimos(Math.abs(l.baseLine)));
    let mejor: number | null = null;
    let mejorBase = -1;
    for (const [tipo, base] of bases) {
      if (base > mejorBase) {
        mejor = tipo;
        mejorBase = base;
      }
    }
    return mejor;
  };
  return {
    tipoIva: mayor(() => true, 'tipoIva') ?? 21,
    tipoRetencion: mayor((l) => l.tipoRetencion > 0, 'tipoRetencion') ?? 0,
  };
}
