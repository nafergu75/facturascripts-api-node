/**
 * Importes de una factura de venta en su moneda (documento) y en la moneda de
 * cuenta de la empresa. Puro: sin BD.
 *
 * 1. Lado DOCUMENTO: el calculo de siempre (redondeo al centimo por linea; la
 *    cabecera es la suma de las lineas y total = base + IVA - retencion).
 * 2. Lado CUENTA:
 *    - misma moneda (tipo 1): copia literal del documento, sin dividir ni
 *      redondear nada (EUR -> EUR igual bit a bit);
 *    - otra moneda: `convertirLineas` convierte la BASE de cada tipo de IVA y
 *      calcula la cuota sobre la base ya convertida (art. 79.Once LIVA), y
 *      reparte los centimos entre las lineas. Nunca se divide el total.
 * 3. Plantilla A (envases): el IEEPNR de la linea (ya calculado, domain/ieepnr)
 *    va DENTRO de baseLine, que es la base imponible; y con `cuotaPorTipo` la
 *    cuota de IVA se calcula sobre la suma de bases de cada tipo y se reparte
 *    entre sus lineas (sin la opcion, como siempre: redondeo por linea).
 * 4. Plantilla B (ceramica): sus datos de linea (palets, cajas, m2, piezas...)
 *    son informativos y pasan tal cual; el importe es cantidad × precio, como
 *    siempre, y tambien lleva `cuotaPorTipo`.
 */
import { redondear2, redondear4 } from '../utils/money';
import { datosCeramica, negarMedidas, type DatosCeramicaLinea } from './ceramica';

export interface LineaEntrada extends DatosCeramicaLinea {
  descripcion: string;
  cantidad: number;
  /** En la moneda del documento. */
  precioUnitario: number;
  descuentoPorcentaje?: number;
  tipoIva?: number;
  tipoRetencion?: number;
  productoServicioId?: string;
  /** Cuenta de ingresos de la linea (700, 705, 7050001...). Sin ella, la generica. */
  cuentaContable?: string;
  /**
   * Cuota de IVA ya fijada (en la moneda del documento), en vez de base por
   * tipo: solo la pone el servidor (lector, importes de la original de una
   * sustitucion de fuera de la app, que pudo calcular su IVA linea a linea).
   * Sin IVA (tipo 0) no cuenta. En otra moneda, la cuota de cuenta se calcula
   * como siempre sobre la base convertida.
   */
  cuotaFija?: number;
  /** Plantilla A: packs de la linea (cantidad = unidades). Informativo. */
  packs?: number | null;
  /** Plantilla A: kg de plastico no reciclado de la linea. Informativo. */
  kgPlastico?: number | null;
  /**
   * Plantilla A: IEEPNR de la linea en EUR, YA calculado (domain/ieepnr): aqui
   * no se recalcula. Se suma a la base de la linea.
   */
  ieepnrImporte?: number | null;
  /** Plantilla A: texto adicional bajo el concepto. Informativo. */
  textoAdicional?: string | null;
}

/** Datos de envase de una linea (plantilla A), solo los que llegan. */
export interface DatosEnvaseLinea {
  packs?: number | null;
  kgPlastico?: number | null;
  ieepnrImporte?: number | null;
  textoAdicional?: string | null;
}

/** Importes de una linea en una moneda. */
export interface ImportesLinea {
  precioUnitario: number;
  baseLine: number;
  descuentoImporte: number;
  ivaImporte: number;
  retencionImporte: number;
}

export interface Totales {
  baseTotal: number;
  ivaTotal: number;
  retencionTotal: number;
  totalFactura: number;
}

export interface LineaCalculada extends DatosCeramicaLinea {
  descripcion: string;
  cantidad: number;
  descuentoPorcentaje: number;
  tipoIva: number;
  tipoRetencion: number;
  productoServicioId?: string;
  cuentaContable?: string;
  packs?: number | null;
  kgPlastico?: number | null;
  ieepnrImporte?: number | null;
  textoAdicional?: string | null;
  doc: ImportesLinea;
  cuenta: ImportesLinea;
}

export interface ImportesFactura {
  doc: Totales;
  cuenta: Totales;
  lineas: LineaCalculada[];
}

const cent = (n: number): number => Math.round(n * 100);
const sinCeroNegativo = (n: number): number => (n === 0 ? 0 : n);

/**
 * Redondeo al centimo del calculo de facturas de venta: UNA sola regla, la
 * mitad lejos de cero, sobre el valor ya limpio del error binario
 * (toPrecision(15), como redondear2 de utils/money).
 *  - D2: un empate de medio centimo sube. 21,50 al 21 % son 4,515 y dan 4,52
 *    (antes 4,51, porque en coma flotante quedaba en 4,51499...).
 *  - A-1: en negativo, el signo por el redondeo del valor absoluto (-4,515 da
 *    -4,52 y -0,525 da -0,53). Con la mitad hacia arriba (-4,51), una linea y
 *    su descuento en negativo por el mismo importe dejaban un centimo de IVA:
 *    100,00 + 21,50 - 21,50 daba 21,01. Asi una linea y su espejo se anulan
 *    siempre, en facturas normales y en rectificativas (que ya redondeaban asi).
 * La vista previa de la pantalla (web/lib/divisas.ts) lleva la misma formula:
 * si se cambia una, se cambia la otra. Se exporta para la comprobacion previa
 * del lector de ventas (comprobarTotales), que tiene que redondear como el alta (A-2).
 */
export const redondearImporteVenta = (n: number): number => sinCeroNegativo((Math.sign(n) * Math.round(Number((Math.abs(n) * 100).toPrecision(15)))) / 100);

const round2 = redondearImporteVenta;

/**
 * Opciones del calculo.
 * `simetrico`: era el redondeo de las rectificativas. Desde A-1 el redondeo es
 * el mismo en todas las facturas (round2) y esta opcion no cambia nada; se
 * conserva porque quien llama la sigue pasando.
 * `cuotaPorTipo` (plantilla A): la cuota de cada tipo de IVA sobre la suma de
 * sus bases, repartida entre las lineas; no toca las lineas con cuotaFija.
 */
export interface OpcionesCalculo {
  simetrico?: boolean;
  cuotaPorTipo?: boolean;
}

/**
 * Cuota de IVA de una base (cuotaPorTipo) en enteros: centimos de la base por
 * el tipo en centesimas, redondeado al centimo con la mitad lejos de cero (el
 * negativo como su valor absoluto: -1.430,50 al 21 % son -300,41, como en
 * positivo 300,41). En coma flotante, 1.430,50 × 21 / 100 da 300,40499... y se
 * perdia el centimo (300,405 es 300,41). El tercer parametro (`simetrico`) ya
 * no cambia nada (A-1).
 */
export function cuotaDeBase(base: number, tipo: number, _simetrico = true): number {
  const producto = cent(base) * Math.round(tipo * 100); // centimos × centesimas de tipo = millonesimas de euro
  const r = Math.sign(producto) * Math.floor((Math.abs(producto) + 5000) / 10000);
  return sinCeroNegativo(r / 100);
}

/** Los datos de envase de una linea que vienen definidos (sin claves undefined). */
function datosEnvase(l: DatosEnvaseLinea): DatosEnvaseLinea {
  const out: DatosEnvaseLinea = {};
  if (l.packs !== undefined) out.packs = l.packs;
  if (l.kgPlastico !== undefined) out.kgPlastico = l.kgPlastico;
  if (l.ieepnrImporte !== undefined) out.ieepnrImporte = l.ieepnrImporte;
  if (l.textoAdicional !== undefined) out.textoAdicional = l.textoAdicional;
  return out;
}

/**
 * Lado documento: el calculo de siempre (antes calcularTotales de
 * income-invoices.service.ts), con el redondeo de round2 en todos los pasos
 * (base de linea, descuento, IEEPNR, cuota, retencion y cabecera): los empates
 * de medio centimo van lejos de cero, en positivo y en negativo.
 */
export function calcularLineasDoc(lineas: LineaEntrada[], { cuotaPorTipo = false }: OpcionesCalculo = {}): {
  totales: Totales;
  lineas: Array<Omit<LineaCalculada, 'doc' | 'cuenta'> & { importes: ImportesLinea }>;
} {
  const r2 = round2;
  let baseTotal = 0;
  let ivaTotal = 0;
  let retencionTotal = 0;

  const out = lineas.map((l) => {
    const tipoIva = l.tipoIva ?? 21;
    const tipoRetencion = l.tipoRetencion ?? 0;
    const descuentoPorcentaje = l.descuentoPorcentaje ?? 0;

    const pvpSinDescuento = r2(l.cantidad * l.precioUnitario);
    const descuentoImporte = r2((pvpSinDescuento * descuentoPorcentaje) / 100);
    const baseArticulo = r2(pvpSinDescuento - descuentoImporte);
    // Plantilla A: el IEEPNR (ya calculado) forma parte de la base imponible.
    const ieepnr = Number(l.ieepnrImporte ?? 0);
    const baseLine = ieepnr ? r2(baseArticulo + r2(ieepnr)) : baseArticulo;
    const ivaImporte = l.cuotaFija !== undefined && tipoIva !== 0 ? r2(l.cuotaFija) : r2((baseLine * tipoIva) / 100);
    const retencionImporte = r2((baseLine * tipoRetencion) / 100);

    baseTotal = r2(baseTotal + baseLine);
    ivaTotal = r2(ivaTotal + ivaImporte);
    retencionTotal = r2(retencionTotal + retencionImporte);

    return {
      descripcion: l.descripcion,
      cantidad: l.cantidad,
      descuentoPorcentaje,
      tipoIva,
      tipoRetencion,
      productoServicioId: l.productoServicioId,
      ...(l.cuentaContable ? { cuentaContable: l.cuentaContable } : {}),
      ...datosEnvase(l),
      ...datosCeramica(l),
      importes: { precioUnitario: l.precioUnitario, baseLine, descuentoImporte, ivaImporte, retencionImporte },
    };
  });

  if (cuotaPorTipo) {
    // Plantilla A: por cada tipo t, cuota = r(Σ base × t / 100), repartida entre
    // sus lineas en proporcion a base_i × t / 100. Las de cuota fija, aparte.
    const conCalculo = out.map((l, i) => ({ l, i })).filter(({ i }) => !(lineas[i].cuotaFija !== undefined && out[i].tipoIva !== 0));
    for (const [t, idx] of agrupar(conCalculo, (x) => x.l.tipoIva)) {
      const grupo = idx.map((k) => conCalculo[k].l);
      const objetivo = cuotaDeBase(sumar(grupo.map((l) => l.importes.baseLine)), t);
      const cuotas = repartirCentimos(objetivo, grupo.map((l) => (l.importes.baseLine * t) / 100));
      grupo.forEach((l, k) => (l.importes.ivaImporte = cuotas[k]));
    }
    ivaTotal = sumar(out.map((l) => l.importes.ivaImporte));
  }

  return {
    totales: { baseTotal, ivaTotal, retencionTotal, totalFactura: r2(baseTotal + ivaTotal - retencionTotal) },
    lineas: out,
  };
}

/**
 * Reparte `objetivo` (al centimo) entre las lineas en proporcion a sus
 * importes `brutos` (sin redondear): redondea cada uno y ajusta la diferencia
 * centimo a centimo. Si sobran centimos, se quitan a las lineas mas redondeadas
 * hacia arriba; si faltan, se dan a las mas redondeadas hacia abajo. En empate,
 * la de menor indice. Determinista y valido con signos mezclados.
 */
export function repartirCentimos(objetivo: number, brutos: number[]): number[] {
  if (brutos.length === 0) return [];
  const centimos = brutos.map((b) => cent(redondear2(b)));
  let d = cent(redondear2(objetivo)) - centimos.reduce((a, c) => a + c, 0);
  if (d !== 0) {
    // Cuanto se ha redondeado cada linea hacia arriba (si sobra) o hacia abajo (si falta).
    const clave = brutos.map((b, i) => (d < 0 ? centimos[i] / 100 - b : b - centimos[i] / 100));
    const orden = brutos.map((_, i) => i).sort((a, b) => clave[b] - clave[a] || a - b);
    const paso = d < 0 ? -1 : 1;
    for (let k = 0; d !== 0; k++) {
      centimos[orden[k % orden.length]] += paso;
      d -= paso;
    }
  }
  return centimos.map((c) => sinCeroNegativo(c / 100));
}

/** Suma al centimo (en enteros, sin arrastrar error de coma flotante). */
const sumar = (valores: number[]): number => sinCeroNegativo(valores.reduce((a, v) => a + cent(v), 0) / 100);

/** Indices de las lineas agrupados por una clave (tipo de IVA o de retencion). */
function agrupar<T>(lineas: T[], clave: (l: T) => number): Map<number, number[]> {
  const grupos = new Map<number, number[]>();
  lineas.forEach((l, i) => {
    const k = clave(l);
    grupos.set(k, [...(grupos.get(k) ?? []), i]);
  });
  return grupos;
}

/**
 * Convierte a la moneda de cuenta las lineas ya calculadas en la del
 * documento. `tipoCambio` = unidades del documento por 1 de cuenta (≠ 1).
 *
 *  a) Por tipo de IVA t: B_t = redondear2(Σ base_doc / tc), repartida entre las
 *     lineas del grupo en proporcion a base_doc / tc.
 *  b) C_t = redondear2(B_t × t / 100), la cuota sobre la base ya convertida,
 *     repartida en proporcion a base_i × t / 100.
 *  c) Por tipo de retencion rt: R_rt = redondear2(Σ base_i × rt / 100), igual.
 *  d) Descuento y precio unitario: solo informativos.
 */
export function convertirLineas(
  lineasDoc: Array<{ tipoIva: number; tipoRetencion: number; importes: ImportesLinea }>,
  tipoCambio: number,
): ImportesLinea[] {
  if (!(tipoCambio > 0)) throw new Error(`Tipo de cambio no válido: ${tipoCambio}`);
  const n = lineasDoc.length;
  const base = new Array<number>(n).fill(0);
  const iva = new Array<number>(n).fill(0);
  const ret = new Array<number>(n).fill(0);

  for (const [t, idx] of agrupar(lineasDoc, (l) => l.tipoIva)) {
    const sumaDoc = sumar(idx.map((i) => lineasDoc[i].importes.baseLine));
    const bases = repartirCentimos(
      redondear2(sumaDoc / tipoCambio),
      idx.map((i) => lineasDoc[i].importes.baseLine / tipoCambio),
    );
    idx.forEach((i, k) => (base[i] = bases[k]));
    const bT = sumar(bases);
    const cuotas = repartirCentimos(
      redondear2((bT * t) / 100),
      idx.map((i) => (base[i] * t) / 100),
    );
    idx.forEach((i, k) => (iva[i] = cuotas[k]));
  }

  for (const [rt, idx] of agrupar(lineasDoc, (l) => l.tipoRetencion)) {
    const brutos = idx.map((i) => (base[i] * rt) / 100);
    const objetivo = redondear2((sumar(idx.map((i) => base[i])) * rt) / 100);
    const retenciones = repartirCentimos(objetivo, brutos);
    idx.forEach((i, k) => (ret[i] = retenciones[k]));
  }

  return lineasDoc.map((l, i) => ({
    precioUnitario: redondear4(l.importes.precioUnitario / tipoCambio),
    baseLine: base[i],
    descuentoImporte: redondear2(l.importes.descuentoImporte / tipoCambio),
    ivaImporte: iva[i],
    retencionImporte: ret[i],
  }));
}

/** Cabecera = suma de las lineas; total = base + IVA - retencion. */
export function totalesDeLineas(lineas: ImportesLinea[]): Totales {
  const baseTotal = sumar(lineas.map((l) => l.baseLine));
  const ivaTotal = sumar(lineas.map((l) => l.ivaImporte));
  const retencionTotal = sumar(lineas.map((l) => l.retencionImporte));
  return { baseTotal, ivaTotal, retencionTotal, totalFactura: sumar([baseTotal, ivaTotal, -retencionTotal]) };
}

const CEROS: ImportesLinea = { precioUnitario: 0, baseLine: 0, descuentoImporte: 0, ivaImporte: 0, retencionImporte: 0 };

/**
 * Importes completos de una factura.
 *  - `mismaMoneda`: la cuenta es copia literal del documento.
 *  - `tipoCambio` null (tipo PENDIENTE, solo en borradores y proformas): la
 *    moneda de cuenta queda a 0 hasta que haya tipo; nada lee esos importes
 *    como si fueran de cuenta mientras no se emita.
 *  - `simetrico`: ya no cambia nada (A-1: el redondeo es el mismo en todas).
 *  - `cuotaPorTipo`: plantilla A (calcularLineasDoc). En otra moneda la cuota
 *    de cuenta ya se calcula por tipo (convertirLineas).
 */
export function calcularImportesFactura(
  lineas: LineaEntrada[],
  { tipoCambio, mismaMoneda, simetrico = false, cuotaPorTipo = false }: { tipoCambio: number | null; mismaMoneda: boolean } & OpcionesCalculo,
): ImportesFactura {
  const { totales: doc, lineas: lineasDoc } = calcularLineasDoc(lineas, { simetrico, cuotaPorTipo });
  let cuentaLineas: ImportesLinea[];
  if (mismaMoneda) cuentaLineas = lineasDoc.map((l) => ({ ...l.importes }));
  else if (tipoCambio === null) cuentaLineas = lineasDoc.map(() => ({ ...CEROS }));
  else cuentaLineas = convertirLineas(lineasDoc, tipoCambio);

  return {
    doc,
    cuenta: mismaMoneda ? { ...doc } : totalesDeLineas(cuentaLineas),
    lineas: lineasDoc.map((l, i) => {
      const { importes, ...resto } = l;
      return { ...resto, doc: importes, cuenta: cuentaLineas[i] };
    }),
  };
}

const negar = (n: number): number => sinCeroNegativo(-n);
const negarOpcional = (n: number | null | undefined): number | null | undefined => (n === null || n === undefined ? n : negar(Number(n)));
const negarImportes = (i: ImportesLinea): ImportesLinea => ({
  precioUnitario: i.precioUnitario,
  baseLine: negar(i.baseLine),
  descuentoImporte: negar(i.descuentoImporte),
  ivaImporte: negar(i.ivaImporte),
  retencionImporte: negar(i.retencionImporte),
});
const negarTotales = (t: Totales): Totales => ({
  baseTotal: negar(t.baseTotal),
  ivaTotal: negar(t.ivaTotal),
  retencionTotal: negar(t.retencionTotal),
  totalFactura: negar(t.totalFactura),
});

/**
 * Rectificativa TOTAL: copia de la original con el signo cambiado en TODOS los
 * importes (documento y cuenta) y en la cabecera, sin recalcular. Asi original
 * + rectificativa = 0 exacto en 430, 700, 477, libro de IVA y 303, en las dos
 * monedas. El precio unitario se conserva y la cantidad cambia de signo, como
 * los packs, los kg de plastico y el IEEPNR (plantilla A), y los palets, las
 * cajas, los m2, las piezas y el peso (plantilla B).
 */
export function lineasEspejo(original: { doc: Totales; cuenta: Totales; lineas: LineaCalculada[] }): ImportesFactura {
  return {
    doc: negarTotales(original.doc),
    cuenta: negarTotales(original.cuenta),
    lineas: original.lineas.map((l) => ({
      ...l,
      cantidad: negar(l.cantidad),
      ...(l.packs !== undefined ? { packs: negarOpcional(l.packs) } : {}),
      ...(l.kgPlastico !== undefined ? { kgPlastico: negarOpcional(l.kgPlastico) } : {}),
      ...(l.ieepnrImporte !== undefined ? { ieepnrImporte: negarOpcional(l.ieepnrImporte) } : {}),
      ...negarMedidas(l),
      doc: negarImportes(l.doc),
      cuenta: negarImportes(l.cuenta),
    })),
  };
}
