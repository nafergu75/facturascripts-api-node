/**
 * Lectura de ficheros contables de otros programas (A3, Contasol, Sage, Holded,
 * FacturaScripts...) para la puesta en marcha: balance de sumas y saldos y
 * libro diario / mayor. Funciones puras, sin base de datos.
 *
 * Cada programa exporta a su manera, asi que nada es fijo:
 *  - la fila de titulos se busca entre las primeras filas;
 *  - las columnas se reconocen por su titulo (y se pueden fijar a mano con `mapeo`);
 *  - los importes admiten coma o punto decimal, miles, signo delante o detras,
 *    parentesis y sufijo D/H;
 *  - los codigos de cuenta pueden tener de 3 a 10 digitos (con puntos o espacios).
 */
import { leerFilasArchivo } from '../extractoBancario.service';
import { badRequest } from '../../utils/http-errors';
import { aCentimos } from '../../utils/money';

const round2 = (n: number): number => Math.round((n + Number.EPSILON) * 100) / 100;

// ---------------------------------------------------------------------------
// Utilidades de celdas
// ---------------------------------------------------------------------------

/**
 * Dia (AAAA-MM-DD) de una fecha de celda. SheetJS crea las fechas (las de las
 * tablas dBase de ContaPlus, por ejemplo) a las 00:00 de la hora local: se
 * toma el dia local, no el de UTC, que en Espana seria el dia anterior.
 */
export function diaDeFecha(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** Texto de una celda, sin espacios sobrantes. */
export function texto(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? '' : diaDeFecha(v);
  return String(v).replace(/ /g, ' ').trim();
}

/** Titulo normalizado: minusculas, sin acentos ni signos. "Nº Asiento" -> "n asiento". */
export function normalizarTitulo(v: unknown): string {
  return texto(v)
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/º|ª/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** Letra de columna de Excel: 0 -> A, 27 -> AB. */
export function letraColumna(i: number): string {
  let s = '';
  let n = i + 1;
  while (n > 0) {
    const r = (n - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

export type SeparadorDecimal = ',' | '.';

/**
 * Decide el separador decimal mirando todos los importes en texto de una
 * columna: "1.234,56" vota coma y "1,234.56" vota punto. Si no hay pistas,
 * coma (lo normal en Espana).
 */
export function detectarSeparadorDecimal(valores: unknown[]): SeparadorDecimal {
  let coma = 0;
  let punto = 0;
  for (const v of valores) {
    if (typeof v !== 'string') continue;
    const s = v.replace(/[^\d.,]/g, '');
    if (!s) continue;
    const ultComa = s.lastIndexOf(',');
    const ultPunto = s.lastIndexOf('.');
    if (ultComa >= 0 && ultPunto >= 0) {
      if (ultComa > ultPunto) coma++;
      else punto++;
    } else if (ultComa >= 0) {
      // "1,5" o "1234,56" -> coma decimal; "1,234,567" -> miles
      if ((s.match(/,/g) ?? []).length === 1 && !/,\d{3}$/.test(s)) coma++;
      else if ((s.match(/,/g) ?? []).length === 1) coma += 0.5; // "1,234": ambiguo, se inclina a coma
      else punto++;
    } else if (ultPunto >= 0) {
      if ((s.match(/\./g) ?? []).length === 1 && !/\.\d{3}$/.test(s)) punto++;
      else coma++; // "1.234" o "1.234.567": miles con punto
    }
  }
  return punto > coma ? '.' : ',';
}

/**
 * Importe de una celda. Admite numeros de Excel y textos como "1.234,56",
 * "-1.234,56", "1.234,56-", "(1.234,56)", "1.234,56 €", "1.234,56 D" o "H".
 * Vacio -> 0. Si no es un importe -> NaN.
 */
export function parsearImporte(v: unknown, decimal: SeparadorDecimal = ','): number {
  const n = leerNumero(v, decimal);
  return Math.abs(n) > IMPORTE_MAXIMO ? NaN : n;
}

/**
 * B7-E3-06: el mayor importe que se lee de un fichero. Las columnas de importe
 * son DECIMAL(14,2): algo mayor daba un 500 de la base de datos al confirmar.
 * Se deja una cifra de margen; por encima no es un importe (NaN) y quien lee
 * lo da como error en la vista previa.
 */
export const IMPORTE_MAXIMO = 99_999_999_999.99;
export const TEXTO_IMPORTE_MAXIMO = '99.999.999.999,99 €';

/** parsearImporte sin el tope. */
function leerNumero(v: unknown, decimal: SeparadorDecimal): number {
  if (typeof v === 'number') return Number.isFinite(v) ? round2(v) : NaN;
  let s = texto(v);
  if (!s) return 0;
  let signo = 1;
  s = s.replace(/€|eur(os)?/gi, '').replace(/\s+/g, ' ').trim();
  // Sufijo deudor/acreedor: "1.234,56 D" / "1.234,56 H" (tambien DR/CR).
  const sufijo = /^(.*?)\s*\b(D|H|DR|CR|Db|Cr)$/i.exec(s);
  if (sufijo && /\d/.test(sufijo[1])) {
    const k = sufijo[2].toUpperCase();
    if (k === 'H' || k === 'CR') signo = -signo;
    s = sufijo[1].trim();
  }
  if (/^\(.*\)$/.test(s)) {
    signo = -signo;
    s = s.slice(1, -1).trim();
  }
  if (s.endsWith('-')) {
    signo = -signo;
    s = s.slice(0, -1).trim();
  }
  if (s.startsWith('-')) {
    signo = -signo;
    s = s.slice(1).trim();
  } else if (s.startsWith('+')) s = s.slice(1).trim();
  s = s.replace(/\s/g, '');
  if (!/^[\d.,]+$/.test(s) || !/\d/.test(s)) return NaN;
  // B7-E3-01: el otro separador solo vale como separador de miles, y entonces
  // va en grupos de tres cifras en la parte entera ("1.234,56"). "1200.00" con
  // coma decimal no es 120.000: no es un importe de este fichero (NaN), y quien
  // lee lo da como error en vez de guardarlo multiplicado por 100.
  const miles = decimal === ',' ? '.' : ',';
  const partes = s.split(decimal);
  if (partes.length > 2) return NaN;
  const [entera, fraccion = ''] = partes;
  if (fraccion.includes(miles)) return NaN;
  if (entera.includes(miles) && !/^\d{1,3}(?:[.,]\d{3})+$/.test(entera)) return NaN;
  const n = Number(`${entera.split(miles).join('') || '0'}.${fraccion || '0'}`);
  return Number.isFinite(n) ? round2(signo * n) : NaN;
}

const NOMBRE_SEPARADOR: Record<SeparadorDecimal, string> = { ',': 'la coma', '.': 'el punto' };

/**
 * Por que una celda no vale como importe con el separador decimal del fichero
 * (null si vale). 'ambiguo': se entiende con el otro separador, o sea que el
 * fichero mezcla importes con coma decimal y con punto decimal. 'grande': pasa
 * del tope (B7-E3-06). Quien lee da los dos como error, nunca los convierte ni
 * los salta. 'ilegible': no es un importe.
 */
export function falloDeImporte(v: unknown, decimal: SeparadorDecimal): { tipo: 'ambiguo' | 'grande' | 'ilegible'; texto: string } | null {
  if (!Number.isNaN(parsearImporte(v, decimal))) return null;
  const celda = texto(v).slice(0, 20);
  if (!Number.isNaN(leerNumero(v, decimal))) {
    return { tipo: 'grande', texto: `el importe «${celda}» es demasiado grande (el máximo es ${TEXTO_IMPORTE_MAXIMO})` };
  }
  const otro: SeparadorDecimal = decimal === ',' ? '.' : ',';
  if (!Number.isNaN(parsearImporte(v, otro))) {
    return {
      tipo: 'ambiguo',
      texto: `importe ambiguo: «${celda}» lleva ${NOMBRE_SEPARADOR[otro]} como separador decimal y el resto del fichero usa ${NOMBRE_SEPARADOR[decimal]}`,
    };
  }
  return { tipo: 'ilegible', texto: `«${celda}» no es un importe` };
}

/**
 * Codigo de cuenta de una celda: solo digitos, de 3 a 10. Quita puntos,
 * espacios y guiones ("430.0001" -> "4300001"). Si no lo es, null.
 */
export function normalizarCuenta(v: unknown): string | null {
  if (typeof v === 'number') {
    if (!Number.isInteger(v) || v < 0) return null;
    v = String(v);
  }
  const s = texto(v);
  if (!/^\d[\d.\s-]*$/.test(s)) return null;
  const codigo = s.replace(/[.\s-]/g, '');
  return /^\d{3,10}$/.test(codigo) ? codigo : null;
}

/** "4300000001 Cliente S.L." -> { codigo, nombre }, o null si no empieza por una cuenta. */
export function cuentaYNombre(v: unknown): { codigo: string; nombre: string } | null {
  const s = texto(v);
  const m = /^(?:(?:sub)?cuenta|cta\.?)?\s*:?\s*(\d[\d.]{2,14})(?:\s*[-–:]\s*|\s+|$)(.*)$/i.exec(s);
  if (!m) return null;
  const codigo = normalizarCuenta(m[1]);
  return codigo ? { codigo, nombre: m[2].trim() } : null;
}

/**
 * Fecha de una celda en formato yyyy-mm-dd. Admite el numero de serie de
 * Excel, Date, "dd/mm/aaaa", "dd-mm-aa", "dd.mm.aaaa" y "aaaa-mm-dd".
 */
export function parsearFecha(v: unknown): string | null {
  const valida = (y: number, m: number, d: number): string | null => {
    if (y < 100) y += y < 70 ? 2000 : 1900;
    const f = new Date(Date.UTC(y, m - 1, d));
    if (f.getUTCFullYear() !== y || f.getUTCMonth() !== m - 1 || f.getUTCDate() !== d) return null;
    return f.toISOString().slice(0, 10);
  };
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : diaDeFecha(v);
  if (typeof v === 'number') {
    if (v < 20000 || v > 80000) return null; // 1954..2119
    const f = new Date(Math.round((v - 25569) * 86400000));
    return f.toISOString().slice(0, 10);
  }
  const s = texto(v);
  let m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[ T].*)?$/.exec(s);
  if (m) return valida(Number(m[1]), Number(m[2]), Number(m[3]));
  m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2}|\d{4})(?:\s.*)?$/.exec(s);
  if (m) return valida(Number(m[3]), Number(m[2]), Number(m[1]));
  return null;
}

// ---------------------------------------------------------------------------
// Columnas
// ---------------------------------------------------------------------------

export type CampoBalance = 'cuenta' | 'nombre' | 'debe' | 'haber' | 'saldoDeudor' | 'saldoAcreedor' | 'saldo';
export type CampoDiario = 'fecha' | 'asiento' | 'cuenta' | 'nombre' | 'concepto' | 'debe' | 'haber' | 'importe' | 'signo';
export type Mapeo<C extends string> = Partial<Record<C, number>>;

/** Patrones por campo, en orden de prioridad (los mas concretos primero). */
const PATRONES_BALANCE: Array<[CampoBalance, RegExp]> = [
  ['saldoDeudor', /^(saldos? )?deudor(es)?$|^saldo deudor/],
  ['saldoAcreedor', /^(saldos? )?acreedor(es)?$|^saldo acreedor/],
  ['debe', /^(sumas? |total |acumulado |movimientos? )?(debe|cargos?|debit)( acumulado| periodo| ejercicio)?$/],
  ['haber', /^(sumas? |total |acumulado |movimientos? )?(haber|abonos?|credit)( acumulado| periodo| ejercicio)?$/],
  ['saldo', /^(saldo|saldo final|saldo actual|saldo cierre|saldo al cierre|saldo a fecha.*|saldo periodo|saldo ejercicio|importe|importe saldo|balance|saldo total|total)$/],
  ['cuenta', /^(cuenta|subcuenta|cod|codigo|cta|n cuenta|num cuenta|numero cuenta|codigo cuenta|cod cuenta|codigo subcuenta|cod subcuenta|codsubcuenta|account|code)$/],
  ['nombre', /^(descripcion|nombre|titulo|denominacion|concepto|nombre cuenta|descripcion cuenta|nombre subcuenta|descripcion subcuenta|titulo cuenta|description|name)$/],
];

const PATRONES_DIARIO: Array<[CampoDiario, RegExp]> = [
  ['fecha', /^(fecha|f asiento|fecha asiento|fecha apunte|fecha contable|date)$/],
  ['asiento', /^(asiento|n asiento|num asiento|numero asiento|n asto|asto|n de asiento|numero|n|entry|id asiento|asiento n)$/],
  ['cuenta', /^(cuenta|subcuenta|cod|codigo|cta|n cuenta|codigo cuenta|cod cuenta|codigo subcuenta|cod subcuenta|codsubcuenta|account)$/],
  ['nombre', /^(nombre|titulo|nombre cuenta|descripcion cuenta|nombre subcuenta|descripcion subcuenta|titulo cuenta|denominacion)$/],
  ['concepto', /^(concepto|descripcion|detalle|texto|glosa|comentario|concepto apunte|description)$/],
  ['debe', /^(debe|cargo|cargos|debit|importe debe)$/],
  ['haber', /^(haber|abono|abonos|credit|importe haber)$/],
  ['importe', /^(importe|importe apunte|amount|valor)$/],
  ['signo', /^(d h|dh|signo|debe haber|lado)$/],
];

/** Asigna columnas a campos por su titulo. Cada columna, a un solo campo. */
function mapearTitulos<C extends string>(titulos: string[], patrones: Array<[C, RegExp]>): Mapeo<C> {
  const mapeo: Mapeo<C> = {};
  const usadas = new Set<number>();
  for (const [campo, re] of patrones) {
    const idx = titulos.findIndex((t, i) => !usadas.has(i) && t !== '' && re.test(t));
    if (idx >= 0) {
      mapeo[campo] = idx;
      usadas.add(idx);
    }
  }
  return mapeo;
}

/**
 * Balance de sumas y saldos con dos pares Debe/Haber (sumas y saldos con el
 * mismo titulo): el segundo par son los saldos.
 */
function ajustarDoblePar(titulos: string[], mapeo: Mapeo<CampoBalance>): void {
  if (mapeo.saldoDeudor !== undefined || mapeo.saldoAcreedor !== undefined || mapeo.saldo !== undefined) return;
  const debes = titulos.map((t, i) => (/^(debe|deudor)$/.test(t) ? i : -1)).filter((i) => i >= 0);
  const haberes = titulos.map((t, i) => (/^(haber|acreedor)$/.test(t) ? i : -1)).filter((i) => i >= 0);
  if (debes.length >= 2 && haberes.length >= 2) {
    mapeo.debe = debes[0];
    mapeo.haber = haberes[0];
    mapeo.saldoDeudor = debes[debes.length - 1];
    mapeo.saldoAcreedor = haberes[haberes.length - 1];
  }
}

const esMapeoBalanceUtil = (m: Mapeo<CampoBalance>) =>
  m.cuenta !== undefined &&
  (m.saldo !== undefined || (m.saldoDeudor !== undefined && m.saldoAcreedor !== undefined) || (m.debe !== undefined && m.haber !== undefined));

const esMapeoDiarioUtil = (m: Mapeo<CampoDiario>) =>
  m.fecha !== undefined && ((m.debe !== undefined && m.haber !== undefined) || m.importe !== undefined);

interface Cabecera<C extends string> {
  fila: number; // indice 0-based en el fichero; -1 si no hay titulos
  titulos: string[];
  mapeo: Mapeo<C>;
}

function buscarCabecera<C extends string>(
  filas: unknown[][],
  patrones: Array<[C, RegExp]>,
  util: (m: Mapeo<C>) => boolean,
  ajuste?: (titulos: string[], m: Mapeo<C>) => void,
): Cabecera<C> | null {
  let mejor: (Cabecera<C> & { puntos: number }) | null = null;
  for (let i = 0; i < Math.min(filas.length, 40); i++) {
    const titulos = (filas[i] ?? []).map(normalizarTitulo);
    const mapeo = mapearTitulos(titulos, patrones);
    ajuste?.(titulos, mapeo);
    if (!util(mapeo)) continue;
    const puntos = Object.keys(mapeo).length;
    if (!mejor || puntos > mejor.puntos) mejor = { fila: i, titulos, mapeo, puntos };
  }
  return mejor;
}

/** Descripcion de las columnas del fichero para que el usuario pueda corregir el mapeo. */
export interface ColumnaFichero {
  indice: number;
  letra: string;
  titulo: string;
  ejemplo: string;
}

function describirColumnas(filas: unknown[][], filaCabecera: number): ColumnaFichero[] {
  const ancho = Math.max(0, ...filas.slice(0, 200).map((f) => (f ?? []).length));
  const cab = filaCabecera >= 0 ? filas[filaCabecera] ?? [] : [];
  const out: ColumnaFichero[] = [];
  for (let i = 0; i < ancho; i++) {
    let ejemplo = '';
    for (let r = filaCabecera + 1; r < filas.length && r < filaCabecera + 50; r++) {
      const v = texto(filas[r]?.[i]);
      if (v) {
        ejemplo = v.slice(0, 40);
        break;
      }
    }
    out.push({ indice: i, letra: letraColumna(i), titulo: texto(cab[i]) || `Columna ${letraColumna(i)}`, ejemplo });
  }
  return out;
}

/** Valida un mapeo que llega del cliente: indices enteros dentro del ancho. */
function limpiarMapeo<C extends string>(mapeo: unknown, campos: readonly C[]): Mapeo<C> | null {
  if (!mapeo || typeof mapeo !== 'object') return null;
  const out: Mapeo<C> = {};
  for (const c of campos) {
    const v = (mapeo as Record<string, unknown>)[c];
    if (v === undefined || v === null || v === '') continue;
    const n = Number(v);
    if (Number.isInteger(n) && n >= 0 && n < 200) out[c] = n;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Naturaleza de las cuentas (para balances que dan los saldos en positivo)
// ---------------------------------------------------------------------------

/**
 * true si la cuenta tiene saldo acreedor por naturaleza en el PGC (patrimonio
 * neto, pasivo, ingresos y correcciones de valor del activo). Solo se usa
 * cuando el fichero da todos los saldos en positivo.
 */
export function esAcreedoraPorNaturaleza(codigo: string): boolean {
  const g = codigo[0];
  if (g === '1' || g === '7') return true;
  const acreedoras = [
    '28', '29', '39', '40', '41', '437', '438', '465', '466', '475', '476', '477', '479',
    '485', '49', '50', '51', '52', '560', '561', '569', '59',
  ];
  return acreedoras.some((p) => codigo.startsWith(p));
}

// ---------------------------------------------------------------------------
// Balance de sumas y saldos
// ---------------------------------------------------------------------------

export type ConvencionSigno = 'auto' | 'deudor' | 'naturaleza';

export interface CuentaSaldo {
  codigo: string;
  nombre: string;
  /** Saldo deudor (debe - haber): positivo deudor, negativo acreedor. */
  saldo: number;
}

export interface FilaDescartada {
  fila: number; // 1-based, como en Excel
  motivo: string;
}

/**
 * Un guion suelto en una celda de importe es «nada», como la celda vacia (B8-IMP-11).
 * Tambien con el simbolo de moneda: el cero del formato Contabilidad de Excel sale en
 * el CSV como « -   € » (B8-IMP-11-R1). Se quita igual que al leer el importe.
 */
const esGuion = (v: unknown): boolean => /^[-–—]+$/.test(texto(v).replace(/€|eur(os)?/gi, '').trim());

/** Importe de una celda del diario o del balance: parsearImporte, con el guion suelto como 0. */
function importeDeCelda(v: unknown, decimal: SeparadorDecimal): number {
  return esGuion(v) ? 0 : parsearImporte(v, decimal);
}

/** Primer importe de la fila que no vale con ese separador, entre esas columnas. */
function falloDeImporteEnFila(f: unknown[], columnas: number[], decimal: SeparadorDecimal): ReturnType<typeof falloDeImporte> {
  for (const c of columnas) {
    if (esGuion(f[c])) continue;
    const fallo = falloDeImporte(f[c], decimal);
    if (fallo) return fallo;
  }
  return null;
}

/** Error del fichero por las filas con el importe en el otro separador decimal (B7-E3-01). */
function errorImportesAmbiguos(ambiguas: FilaDescartada[]): string[] {
  if (ambiguas.length === 0) return [];
  return [
    `${ambiguas.length === 1 ? 'Hay 1 fila' : `Hay ${ambiguas.length} filas`} con el importe escrito con otro separador decimal que el resto del fichero ` +
      `(${ambiguas.length === 1 ? '' : 'la primera, '}fila ${ambiguas[0].fila}: ${ambiguas[0].motivo}). ` +
      'Escribe todos los importes igual (por ejemplo 1.234,56) y vuelve a subir el fichero.',
  ];
}

/**
 * El motivo «Fecha ilegible: «12/20/2026»» lleva una fecha nn/nn/aaaa con el mes delante
 * (segundo numero de 13 a 31) y esa fecha existe leida como mes/dia: «02/30/2026» no
 * existe de ninguna de las dos formas (B8-IMP-16-R1).
 */
function pareceMesDia(motivo: string): boolean {
  const m = /«(\d{1,2})[-/.](\d{1,2})[-/.](\d{2}|\d{4})»/.exec(motivo);
  if (!m) return false;
  const mes = Number(m[1]);
  const dia = Number(m[2]);
  if (!(mes >= 1 && mes <= 12 && dia > 12 && dia <= 31)) return false;
  let anio = Number(m[3]);
  if (anio < 100) anio += anio < 70 ? 2000 : 1900;
  const f = new Date(Date.UTC(anio, mes - 1, dia));
  return f.getUTCFullYear() === anio && f.getUTCMonth() === mes - 1 && f.getUTCDate() === dia;
}

/**
 * Error del fichero por los apuntes cuya fecha no se entiende (B7-E3-02).
 * `hayDiaMayorQue12`: algun apunte leido bien tiene el dia mayor que 12, asi que el fichero
 * viene en dia/mes y la fecha ilegible es un error suelto, no el formato del fichero.
 */
function errorFechasIlegibles(sinFecha: FilaDescartada[], hayDiaMayorQue12: boolean): string[] {
  if (sinFecha.length === 0) return [];
  return [
    `${sinFecha.length === 1 ? 'Hay 1 apunte' : `Hay ${sinFecha.length} apuntes`} con una fecha que no se entiende ` +
      `(${sinFecha.length === 1 ? '' : 'el primero, '}fila ${sinFecha[0].fila}: ${sinFecha[0].motivo.replace('Fecha ilegible: ', '')}). ` +
      'Escribe las fechas como día/mes/año (20/12/2026) y vuelve a subir el fichero: sin ellos faltarían asientos.' +
      // B8-IMP-16: «12/20/2026» no vale como día/mes pero sí como mes/día: se dice, al final del texto.
      // B8-IMP-16-R1: solo si ningun apunte leido desmiente que el fichero venga en mes/día.
      (!hayDiaMayorQue12 && sinFecha.some((d) => pareceMesDia(d.motivo)) ? ' El fichero parece venir en mes/día: cámbialo a día/mes.' : ''),
  ];
}

/**
 * Error del fichero por las filas con un importe que no es un numero (B8-IMP-11):
 * antes solo iban a «filas descartadas» y un asiento entero o una cuenta podian
 * desaparecer sin que nada impidiera confirmar.
 */
function errorImportesIlegibles(ilegibles: FilaDescartada[]): string[] {
  if (ilegibles.length === 0) return [];
  return [
    `${ilegibles.length === 1 ? 'Hay 1 fila' : `Hay ${ilegibles.length} filas`} con un importe que no se entiende ` +
      `(${ilegibles.length === 1 ? '' : 'la primera, '}fila ${ilegibles[0].fila}: ${ilegibles[0].motivo}). Corrige el fichero y vuelve a subirlo.`,
  ];
}

/** Error del fichero por las filas con un importe que pasa del tope (B7-E3-06). */
function errorImportesGrandes(grandes: FilaDescartada[]): string[] {
  if (grandes.length === 0) return [];
  return [
    `${grandes.length === 1 ? 'Hay 1 fila' : `Hay ${grandes.length} filas`} con un importe que no se puede guardar ` +
      `(${grandes.length === 1 ? '' : 'la primera, '}fila ${grandes[0].fila}: ${grandes[0].motivo}). Corrige el fichero y vuelve a subirlo.`,
  ];
}

export interface LecturaBalance {
  formato: string;
  filaCabecera: number; // 1-based; 0 si no hay titulos
  columnas: ColumnaFichero[];
  mapeo: Mapeo<CampoBalance>;
  separadorDecimal: SeparadorDecimal;
  convencionSigno: 'deudor' | 'naturaleza';
  cuentas: CuentaSaldo[];
  /** Cuentas de nivel superior (grupo, cuenta de 3 digitos...) que el fichero trae ademas de sus subcuentas. */
  agregadasOmitidas: string[];
  filasDescartadas: FilaDescartada[];
  avisos: string[];
  /**
   * Lo que impide importar el fichero (B7-E3): filas que no se pueden leer bien
   * y que no se pueden saltar sin que falte o cambie algo. Quien confirma tiene
   * que rechazar el fichero si hay alguno.
   */
  errores?: string[];
}

export interface OpcionesLectura<C extends string> {
  mapeo?: unknown;
  filaCabecera?: number; // 1-based
  convencionSigno?: ConvencionSigno;
  separadorDecimal?: SeparadorDecimal;
  /**
   * Conserva las cuentas con saldo cero (Traer la contabilidad de 2026: el plan
   * de la gestoria se trae entero, tambien sus subcuentas a cero). Por defecto
   * se quitan, como hasta ahora.
   */
  conservarCeros?: boolean;
  /** Solo para tipar el mapeo por campos. */
  _campos?: C;
}

const CAMPOS_BALANCE: readonly CampoBalance[] = ['cuenta', 'nombre', 'debe', 'haber', 'saldoDeudor', 'saldoAcreedor', 'saldo'];
const CAMPOS_DIARIO: readonly CampoDiario[] = ['fecha', 'asiento', 'cuenta', 'nombre', 'concepto', 'debe', 'haber', 'importe', 'signo'];

/** Suma de saldos deudores y acreedores. */
export function totalesSaldos(cuentas: CuentaSaldo[]): { deudor: number; acreedor: number; diferencia: number } {
  let deudor = 0;
  let acreedor = 0;
  for (const c of cuentas) {
    if (c.saldo > 0) deudor += c.saldo;
    else acreedor -= c.saldo;
  }
  deudor = round2(deudor);
  acreedor = round2(acreedor);
  return { deudor, acreedor, diferencia: round2(deudor - acreedor) };
}

/** «de el diario» -> «del diario» (B7-E3-12). */
const de = (queEs: string): string => (queEs.startsWith('el ') ? `del ${queEs.slice(3)}` : `de ${queEs}`);

function resolverCabecera<C extends string>(
  filas: unknown[][],
  opciones: OpcionesLectura<C>,
  campos: readonly C[],
  patrones: Array<[C, RegExp]>,
  util: (m: Mapeo<C>) => boolean,
  ajuste?: (titulos: string[], m: Mapeo<C>) => void,
  queEs = 'el fichero',
): { fila: number; mapeo: Mapeo<C> } {
  const manual = limpiarMapeo(opciones.mapeo, campos);
  if (manual && Object.keys(manual).length > 0) {
    let fila = opciones.filaCabecera !== undefined ? Number(opciones.filaCabecera) - 1 : -1;
    if (!(Number.isInteger(fila) && fila >= -1 && fila < filas.length)) fila = -1;
    if (fila === -1 && opciones.filaCabecera === undefined) {
      // Sin fila indicada: la que se detecte, o ninguna.
      fila = buscarCabecera(filas, patrones, (m) => Object.keys(m).length >= 2)?.fila ?? -1;
    }
    if (!util(manual)) {
      throw badRequest(`Faltan columnas en el mapeo ${de(queEs)}: indica al menos ${queEs === 'el diario' ? 'la fecha' : 'la cuenta'} y los importes (Debe y Haber, o el saldo o importe).`, {
        columnas: describirColumnas(filas, fila),
        mapeo: manual,
        necesitaMapeo: true,
      });
    }
    return { fila, mapeo: manual };
  }
  const cab = buscarCabecera(filas, patrones, util, ajuste);
  if (!cab) {
    throw badRequest(
      `No encuentro la fila de títulos ${de(queEs)} (por ejemplo "Cuenta", "Debe", "Haber", "Saldo"). Indica a mano qué columna es cada dato.`,
      { columnas: describirColumnas(filas, -1), necesitaMapeo: true },
    );
  }
  return { fila: cab.fila, mapeo: cab.mapeo };
}

/** Lee un balance de sumas y saldos (o un balance por subcuentas) ya convertido en filas. */
export function leerBalanceDeFilas(filas: unknown[][], opciones: OpcionesLectura<CampoBalance> = {}, formato = 'xlsx'): LecturaBalance {
  const { fila, mapeo } = resolverCabecera(filas, opciones, CAMPOS_BALANCE, PATRONES_BALANCE, esMapeoBalanceUtil, ajustarDoblePar, 'el balance');
  const avisos: string[] = [];
  const descartadas: FilaDescartada[] = [];

  const colsImporte = (['debe', 'haber', 'saldoDeudor', 'saldoAcreedor', 'saldo'] as const)
    .map((c) => mapeo[c])
    .filter((c): c is number => c !== undefined);
  const datos = filas.slice(fila + 1);
  const decimal = opciones.separadorDecimal ?? detectarSeparadorDecimal(datos.flatMap((f) => colsImporte.map((c) => f?.[c])));

  const ambiguas: FilaDescartada[] = [];
  const grandes: FilaDescartada[] = [];
  const ilegibles: FilaDescartada[] = [];
  const porCodigo = new Map<string, CuentaSaldo>();
  let duplicadas = 0;
  let saldoUnico = false;
  datos.forEach((f, k) => {
    const nFila = fila + 2 + k;
    if (!f || f.every((c) => texto(c) === '')) return;
    let codigo = normalizarCuenta(f[mapeo.cuenta!]);
    let nombre = mapeo.nombre !== undefined ? texto(f[mapeo.nombre]) : '';
    if (!codigo) {
      const cn = cuentaYNombre(f[mapeo.cuenta!]);
      if (cn) {
        codigo = cn.codigo;
        nombre = nombre || cn.nombre;
      }
    }
    if (!codigo) {
      const t = texto(f[mapeo.cuenta!]);
      // Titulos de grupo, totales y lineas en blanco: se ignoran sin avisar.
      if (t && !/^(total|suma|grupo|subgrupo|\d{1,2}$)/i.test(normalizarTitulo(t))) {
        descartadas.push({ fila: nFila, motivo: `"${t.slice(0, 30)}" no es un código de cuenta` });
      }
      return;
    }
    const imp = (c?: number) => (c === undefined ? 0 : importeDeCelda(f[c], decimal));
    let saldo: number;
    if (mapeo.saldoDeudor !== undefined || mapeo.saldoAcreedor !== undefined) {
      const sd = imp(mapeo.saldoDeudor);
      const sa = imp(mapeo.saldoAcreedor);
      saldo = round2(sd - sa);
    } else if (mapeo.saldo !== undefined) {
      saldo = imp(mapeo.saldo);
      saldoUnico = true;
    } else {
      saldo = round2(imp(mapeo.debe) - imp(mapeo.haber));
    }
    if (Number.isNaN(saldo)) {
      const fallo = falloDeImporteEnFila(f, colsImporte, decimal);
      if (fallo?.tipo === 'ambiguo' || fallo?.tipo === 'grande') {
        (fallo.tipo === 'ambiguo' ? ambiguas : grandes).push({ fila: nFila, motivo: fallo.texto });
        descartadas.push({ fila: nFila, motivo: `Cuenta ${codigo}: ${fallo.texto}` });
      } else {
        ilegibles.push({ fila: nFila, motivo: fallo?.texto ?? 'importe ilegible' });
        descartadas.push({ fila: nFila, motivo: `Importe ilegible en la cuenta ${codigo}` });
      }
      return;
    }
    const previa = porCodigo.get(codigo);
    if (previa) {
      duplicadas++;
      previa.saldo = round2(previa.saldo + saldo);
      if (!previa.nombre && nombre) previa.nombre = nombre;
    } else {
      porCodigo.set(codigo, { codigo, nombre, saldo });
    }
  });

  if (duplicadas) avisos.push(`${duplicadas} cuenta(s) aparecían repetidas: se han sumado sus saldos.`);

  // Si el fichero trae a la vez la cuenta 430 y sus subcuentas 4300000001...,
  // la de nivel superior es un total: se quita para no contar dos veces.
  // Ordenados, las subcuentas de una cuenta van justo detras de ella: basta con
  // mirar la siguiente (antes se comparaba cada una con todas, y un balance de
  // decenas de miles de subcuentas tardaba decenas de segundos).
  const codigos = [...porCodigo.keys()].sort();
  const agregadas = codigos.filter((c, i) => {
    const sig = codigos[i + 1];
    return sig !== undefined && sig.length > c.length && sig.startsWith(c);
  });
  for (const c of agregadas) porCodigo.delete(c);
  if (agregadas.length) {
    avisos.push(`Se han ignorado ${agregadas.length} cuenta(s) de nivel superior (${agregadas.slice(0, 5).join(', ')}${agregadas.length > 5 ? '...' : ''}) porque el fichero trae también sus subcuentas.`);
  }

  let cuentas = [...porCodigo.values()].filter((c) => opciones.conservarCeros || aCentimos(c.saldo) !== 0);
  cuentas.sort((a, b) => a.codigo.localeCompare(b.codigo));

  // Convencion de signo: solo importa cuando hay una unica columna de saldo.
  let convencion: 'deudor' | 'naturaleza' = 'deudor';
  const pedida = opciones.convencionSigno ?? 'auto';
  if (saldoUnico) {
    if (pedida === 'naturaleza') convencion = 'naturaleza';
    else if (pedida === 'auto') {
      const hayNegativos = cuentas.some((c) => c.saldo < 0);
      const hayPositivos = cuentas.some((c) => c.saldo > 0);
      const conNaturaleza = cuentas.map((c) => ({ ...c, saldo: esAcreedoraPorNaturaleza(c.codigo) ? -Math.abs(c.saldo) : Math.abs(c.saldo) }));
      if (!hayNegativos && hayPositivos) {
        convencion = 'naturaleza';
      } else if (aCentimos(totalesSaldos(cuentas).diferencia) !== 0 && aCentimos(totalesSaldos(conNaturaleza).diferencia) === 0) {
        convencion = 'naturaleza';
      }
    }
    if (convencion === 'naturaleza') {
      cuentas = cuentas.map((c) => ({ ...c, saldo: esAcreedoraPorNaturaleza(c.codigo) ? round2(-c.saldo) : c.saldo }));
      avisos.push('Los saldos vienen en positivo: se han interpretado según la naturaleza de cada cuenta (activo y gastos deudoras; patrimonio, pasivo e ingresos acreedoras). Revisa el cuadre.');
    }
  }

  if (cuentas.length === 0) {
    throw badRequest('No he encontrado ninguna cuenta con saldo en el fichero. Revisa que sea un balance por cuentas o subcuentas.', {
      columnas: describirColumnas(filas, fila),
      mapeo,
      necesitaMapeo: true,
    });
  }

  return {
    formato,
    filaCabecera: fila + 1,
    columnas: describirColumnas(filas, fila),
    mapeo,
    separadorDecimal: decimal,
    convencionSigno: convencion,
    cuentas,
    agregadasOmitidas: agregadas,
    filasDescartadas: descartadas.slice(0, 50),
    avisos,
    errores: [...errorImportesAmbiguos(ambiguas), ...errorImportesGrandes(grandes), ...errorImportesIlegibles(ilegibles)],
  };
}

// ---------------------------------------------------------------------------
// Libro diario / mayor
// ---------------------------------------------------------------------------

export interface ApunteLeido {
  fila: number;
  fecha: string;
  asiento: string;
  cuenta: string;
  nombre: string;
  concepto: string;
  debe: number;
  haber: number;
}

export interface LecturaDiario {
  formato: string;
  filaCabecera: number;
  columnas: ColumnaFichero[];
  mapeo: Mapeo<CampoDiario>;
  separadorDecimal: SeparadorDecimal;
  /** true si la cuenta sale de lineas de encabezado ("Cuenta 4300001 Cliente") y no de una columna. */
  mayorPorCuenta: boolean;
  apuntes: ApunteLeido[];
  filasDescartadas: FilaDescartada[];
  avisos: string[];
  /**
   * Lo que impide importar el fichero (B7-E3): filas que no se pueden leer bien
   * y que no se pueden saltar sin que falte o cambie algo. Quien confirma tiene
   * que rechazar el fichero si hay alguno.
   */
  errores?: string[];
}

function esDebe(v: unknown): boolean | null {
  const t = normalizarTitulo(v);
  if (!t) return null;
  if (/^(d|debe|cargo|c|debit|dr)$/.test(t)) return true;
  if (/^(h|haber|abono|a|credit|cr)$/.test(t)) return false;
  return null;
}

/** Lee un libro diario o un mayor ya convertido en filas. */
export function leerDiarioDeFilas(filas: unknown[][], opciones: OpcionesLectura<CampoDiario> = {}, formato = 'xlsx'): LecturaDiario {
  const { fila, mapeo } = resolverCabecera(filas, opciones, CAMPOS_DIARIO, PATRONES_DIARIO, esMapeoDiarioUtil, undefined, 'el diario');
  const avisos: string[] = [];
  const descartadas: FilaDescartada[] = [];
  const colsImporte = (['debe', 'haber', 'importe'] as const).map((c) => mapeo[c]).filter((c): c is number => c !== undefined);
  const datos = filas.slice(fila + 1);
  const decimal = opciones.separadorDecimal ?? detectarSeparadorDecimal(datos.flatMap((f) => colsImporte.map((c) => f?.[c])));
  const mayorPorCuenta = mapeo.cuenta === undefined;

  const ambiguas: FilaDescartada[] = [];
  const grandes: FilaDescartada[] = [];
  const ilegibles: FilaDescartada[] = [];
  const sinFecha: FilaDescartada[] = [];
  const apuntes: ApunteLeido[] = [];
  let cuentaActual: { codigo: string; nombre: string } | null = null;

  const ES_TOTAL = /^(saldo anterior|saldo inicial|suma y sigue|sumas? y saldos?|sumas?|total|totales|saldo)\b/;
  /**
   * La fila es un apunte (trae cuenta e importe) y su celda de fecha tiene algo
   * que no se entiende como fecha. No lo son los titulos ni los totales. En un
   * listado de mayor (sin columna de cuenta) solo cuenta lo que parece un
   * intento de fecha, porque ahi la primera columna lleva tambien otros textos.
   */
  const esApunteConFechaIlegible = (f: unknown[]): boolean => {
    const celdaFecha = texto(f[mapeo.fecha!]);
    if (!celdaFecha || ES_TOTAL.test(normalizarTitulo(celdaFecha))) return false;
    if (mapeo.concepto !== undefined && ES_TOTAL.test(normalizarTitulo(f[mapeo.concepto]))) return false;
    if (mapeo.cuenta !== undefined) {
      if (!normalizarCuenta(f[mapeo.cuenta]) && !cuentaYNombre(f[mapeo.cuenta])) return false;
    } else {
      if (!cuentaActual) return false;
      const pareceFecha = /^\d{1,4}[-/.]\d{1,2}[-/.]\d{1,4}\b/.test(celdaFecha) || /^\d{1,2} (de )?[a-z]{3,} (de )?\d{2,4}$/.test(normalizarTitulo(celdaFecha));
      if (!pareceFecha) return false;
    }
    return colsImporte.some((c) => importeDeCelda(f[c], decimal) !== 0);
  };
  /** Rotulo que precede al codigo en un encabezado de cuenta de un mayor (sobre normalizarTitulo). */
  const ROTULO_DE_CUENTA = /^((sub)?(cuenta|cta)|cod(igo)?|n(um(ero)?)? (sub)?cuenta|account|mayor)\b/;
  /**
   * Columna sin mapear que lleva importes: la que se titula como un saldo o un importe
   * y cualquiera a la derecha de la ultima columna de importe (el saldo del mayor).
   */
  const columnasMapeadas = new Set(Object.values(mapeo));
  const ultimaDeImporte = Math.max(...colsImporte);
  const esColumnaDeSaldo = (i: number): boolean =>
    !columnasMapeadas.has(i) &&
    (i > ultimaDeImporte || /^(saldo|importe|total|acumulado|debe|haber|cargo|abono)/.test(normalizarTitulo(filas[fila]?.[i])));
  let asientoAnterior = '';
  let fechaAnterior = '';

  datos.forEach((f, k) => {
    const nFila = fila + 2 + k;
    if (!f || f.every((c) => texto(c) === '')) return;
    const fecha = parsearFecha(f[mapeo.fecha!]);

    if (!fecha) {
      // Encabezado de cuenta en un mayor: "Cuenta: 4300000001 Cliente S.L."
      // B8-IMP-01: no lo son las filas de saldo o de total ("Saldo anterior | 100",
      // "Total 43000001 | 1310 | 1210"), ni las celdas de importe, ni un numero
      // suelto que no abre la fila (un saldo): antes pasaban a ser la cuenta de
      // los apuntes siguientes.
      if (mayorPorCuenta) {
        const primera = f.findIndex((c) => texto(c) !== '');
        if (!ES_TOTAL.test(normalizarTitulo(f[primera]))) {
          // B8-IMP-01-R1: vuelven a valer los rotulos que el lector ya da por titulo de cuenta
          // ("Codigo", "Cod. cuenta", "N. cuenta", "Subcta.", "Mayor de la cuenta") y el codigo
          // suelto de 6 cifras o mas aunque no abra la fila ("Cliente SL | 43000001"). Este
          // ultimo, solo si la fila no trae importes ni es de saldo o de total, y nunca en una
          // columna de importe o de saldo: un saldo "100000" no es una cuenta.
          const sueltoLargoVale = !f.some((c) => ES_TOTAL.test(normalizarTitulo(c))) &&
            !colsImporte.some((c) => {
              const n = importeDeCelda(f[c], decimal);
              return !Number.isNaN(n) && n !== 0;
            });
          let soloRotulos = true; // hasta aqui la fila solo trae "Cuenta", "Subcuenta:", "Cta.", "Codigo"...
          for (let i = primera; i < f.length; i++) {
            const c = f[i];
            if (texto(c) === '') continue;
            const cn = colsImporte.includes(i) ? null : cuentaYNombre(c);
            const suelto = cn !== null && cn.nombre === '' && /^\d/.test(texto(c));
            const sueltoLargo = suelto && sueltoLargoVale && /^\d{6,}$/.test(texto(c)) && !esColumnaDeSaldo(i);
            if (cn && texto(c).length >= cn.codigo.length && (!suelto || soloRotulos || sueltoLargo)) {
              cuentaActual = cn;
              break;
            }
            if (!ROTULO_DE_CUENTA.test(normalizarTitulo(c))) soloRotulos = false;
          }
        }
      }
      // B7-E3-02: un apunte (cuenta e importe) con una fecha escrita que no se
      // entiende ("12/20/2026", "31/02/2026", "20 de diciembre de 2026") no se
      // salta en silencio: se apunta y el fichero no se puede importar.
      if (esApunteConFechaIlegible(f)) {
        sinFecha.push({ fila: nFila, motivo: `Fecha ilegible: «${texto(f[mapeo.fecha!]).slice(0, 30)}»` });
      }
      return; // titulos, "Saldo anterior", "Suma y sigue", totales...
    }

    let cuenta: string | null = null;
    let nombre = mapeo.nombre !== undefined ? texto(f[mapeo.nombre]) : '';
    if (mapeo.cuenta !== undefined) {
      cuenta = normalizarCuenta(f[mapeo.cuenta]);
      if (!cuenta) {
        const cn = cuentaYNombre(f[mapeo.cuenta]);
        if (cn) {
          cuenta = cn.codigo;
          nombre = nombre || cn.nombre;
        }
      }
    } else if (cuentaActual) {
      cuenta = (cuentaActual as { codigo: string }).codigo;
      nombre = nombre || (cuentaActual as { nombre: string }).nombre;
    }
    const concepto = mapeo.concepto !== undefined ? texto(f[mapeo.concepto]) : '';
    if (/^(saldo anterior|saldo inicial|suma y sigue|sumas? y saldos?|total)/i.test(normalizarTitulo(concepto))) return;
    if (!cuenta) {
      descartadas.push({ fila: nFila, motivo: 'Sin código de cuenta' });
      return;
    }

    let debe = 0;
    let haber = 0;
    if (mapeo.debe !== undefined && mapeo.haber !== undefined) {
      debe = importeDeCelda(f[mapeo.debe], decimal);
      haber = importeDeCelda(f[mapeo.haber], decimal);
    } else {
      const importe = importeDeCelda(f[mapeo.importe!], decimal);
      const lado = mapeo.signo !== undefined ? esDebe(f[mapeo.signo]) : null;
      if (lado === true) debe = importe;
      else if (lado === false) haber = importe;
      else if (importe >= 0) debe = importe;
      else haber = -importe;
    }
    if (Number.isNaN(debe) || Number.isNaN(haber)) {
      const fallo = falloDeImporteEnFila(f, colsImporte, decimal);
      if (fallo?.tipo === 'ambiguo' || fallo?.tipo === 'grande') {
        (fallo.tipo === 'ambiguo' ? ambiguas : grandes).push({ fila: nFila, motivo: fallo.texto });
        descartadas.push({ fila: nFila, motivo: `Cuenta ${cuenta}: ${fallo.texto}` });
      } else {
        ilegibles.push({ fila: nFila, motivo: fallo?.texto ?? 'importe ilegible' });
        descartadas.push({ fila: nFila, motivo: `Importe ilegible en la cuenta ${cuenta}` });
      }
      return;
    }
    // Importes negativos o con debe y haber a la vez: se deja el neto en su lado.
    const neto = round2(debe - haber);
    if (aCentimos(neto) === 0) return;

    let asiento = mapeo.asiento !== undefined ? texto(f[mapeo.asiento]) : '';
    // Algunos programas solo ponen el numero en la primera linea del asiento.
    if (mapeo.asiento !== undefined && !asiento && fecha === fechaAnterior) asiento = asientoAnterior;
    asientoAnterior = asiento;
    fechaAnterior = fecha;

    apuntes.push({
      fila: nFila,
      fecha,
      asiento,
      cuenta,
      nombre,
      concepto,
      debe: neto > 0 ? neto : 0,
      haber: neto < 0 ? -neto : 0,
    });
  });

  if (apuntes.length === 0) {
    throw badRequest('No he encontrado ningún apunte (fecha, cuenta e importe) en el fichero.', {
      columnas: describirColumnas(filas, fila),
      mapeo,
      necesitaMapeo: true,
    });
  }
  if (mayorPorCuenta) avisos.push('El fichero no tiene columna de cuenta: se ha tomado de las líneas de encabezado de cada cuenta (formato de listado de mayor).');

  return {
    formato,
    filaCabecera: fila + 1,
    columnas: describirColumnas(filas, fila),
    mapeo,
    separadorDecimal: decimal,
    mayorPorCuenta,
    apuntes,
    filasDescartadas: [...sinFecha, ...descartadas].sort((a, b) => a.fila - b.fila).slice(0, 50),
    avisos,
    errores: [
      ...errorFechasIlegibles(sinFecha, apuntes.some((a) => Number(a.fecha.slice(8, 10)) > 12)),
      ...errorImportesAmbiguos(ambiguas),
      ...errorImportesGrandes(grandes),
      ...errorImportesIlegibles(ilegibles),
    ],
  };
}

export type Agrupacion = 'auto' | 'asiento' | 'fecha' | 'mes';

export interface AsientoAgrupado {
  clave: string;
  fecha: string;
  numeroOriginal: string;
  concepto: string;
  lineas: Array<{ cuenta: string; nombre: string; concepto: string; debe: number; haber: number }>;
  debe: number;
  haber: number;
  cuadra: boolean;
  /**
   * APERTURA / REGULARIZACION / CIERRE por lo que contiene el asiento (el
   * concepto solo desempata): no se importan por defecto. Ver especialDe.
   */
  especial: TipoEspecial | null;
}

export type TipoEspecial = 'APERTURA' | 'REGULARIZACION' | 'CIERRE';

/**
 * Asiento especial por su contenido, no por el texto del concepto (una
 * «Regularización de existencias» o una «Comisión apertura póliza» son asientos
 * normales):
 *  - Regularizacion: lleva los gastos e ingresos de 6 y 7 a la 129 (solo
 *    esas cuentas, y si acaso tambien 8/9 contra el 13), o los de 8 y 9 a su
 *    cuenta del subgrupo 13 (solo 8/9 y 13 o 115).
 *  - Apertura: solo cuentas de balance (1 a 5), el 1 de enero o el primer
 *    asiento del año, y el concepto lo dice (o sin concepto: el 1 de enero, el
 *    primero y con 3 lineas o mas).
 *  - Cierre: solo cuentas de balance, el 31 de diciembre o el ultimo asiento
 *    del año, y el concepto lo dice (o sin concepto: el 31-12, el ultimo y con
 *    3 lineas o mas).
 */
export function especialDe(
  a: { fecha: string; lineas: Array<{ cuenta: string }>; texto: string },
  posicion: { primero: boolean; ultimo: boolean },
): TipoEspecial | null {
  const cuentas = a.lineas.map((l) => l.cuenta);
  if (!cuentas.length) return null;
  const con129 = cuentas.some((c) => c.startsWith('129'));
  const deResultado = cuentas.some((c) => /^[6-9]/.test(c));
  if (con129 && deResultado && cuentas.every((c) => /^([6-9]|129|13|115)/.test(c))) return 'REGULARIZACION';
  if (deResultado && cuentas.some((c) => /^(13|115)/.test(c)) && cuentas.every((c) => /^([89]|13|115)/.test(c))) return 'REGULARIZACION';
  if (!cuentas.every((c) => /^[1-5]/.test(c))) return null;
  const mmdd = a.fecha.slice(5);
  const varias = cuentas.length >= 3;
  const sinTexto = !a.texto.trim();
  if ((mmdd === '01-01' || posicion.primero) && (/\bapertura\b/.test(a.texto) || (sinTexto && mmdd === '01-01' && posicion.primero && varias))) return 'APERTURA';
  if (
    (mmdd === '12-31' || posicion.ultimo) &&
    ((/\bcierre\b/.test(a.texto) && /\b(asiento|ejercicio|contable|contabilidad)\b/.test(a.texto)) || (sinTexto && mmdd === '12-31' && posicion.ultimo && varias))
  ) {
    return 'CIERRE';
  }
  return null;
}

/**
 * Agrupa los apuntes en asientos: por numero de asiento si el fichero lo trae;
 * si no (mayor sin contrapartida), por fecha. 'mes' junta todo el mes en un
 * asiento resumen (util si el fichero es un mayor parcial que solo cuadra por meses).
 */
export function agruparAsientos(apuntes: ApunteLeido[], agrupacion: Agrupacion = 'auto'): { asientos: AsientoAgrupado[]; agrupacion: Exclude<Agrupacion, 'auto'> } {
  const hayNumero = apuntes.some((a) => a.asiento !== '');
  const modo: Exclude<Agrupacion, 'auto'> = agrupacion === 'auto' ? (hayNumero ? 'asiento' : 'fecha') : agrupacion;
  const grupos = new Map<string, ApunteLeido[]>();
  for (const a of apuntes) {
    const clave = modo === 'asiento' ? `${a.asiento || `sin-numero-${a.fecha}`}` : modo === 'fecha' ? a.fecha : a.fecha.slice(0, 7);
    const g = grupos.get(clave) ?? [];
    g.push(a);
    grupos.set(clave, g);
  }
  const asientos: AsientoAgrupado[] = [];
  const textos = new Map<string, string>();
  for (const [clave, g] of grupos) {
    const fecha = modo === 'mes' ? g.reduce((m, a) => (a.fecha > m ? a.fecha : m), '') : g.reduce((m, a) => (a.fecha < m ? a.fecha : m), g[0].fecha);
    const debe = round2(g.reduce((s, a) => s + a.debe, 0));
    const haber = round2(g.reduce((s, a) => s + a.haber, 0));
    const conceptos = g.map((a) => a.concepto).filter(Boolean);
    const conceptoBase = conceptos[0] ?? '';
    const todo = normalizarTitulo(conceptos.join(' '));
    textos.set(clave, todo);
    const numeroOriginal = modo === 'asiento' ? g[0].asiento : '';
    asientos.push({
      clave,
      fecha,
      numeroOriginal,
      concepto:
        modo === 'mes'
          ? `Movimientos de ${clave} (importados)`
          : modo === 'fecha'
            ? `Movimientos del ${fecha.split('-').reverse().join('/')} (importados)`
            : conceptoBase || `Asiento ${numeroOriginal} (importado)`,
      lineas: g.map((a) => ({ cuenta: a.cuenta, nombre: a.nombre, concepto: a.concepto, debe: a.debe, haber: a.haber })),
      debe,
      haber,
      cuadra: aCentimos(debe) === aCentimos(haber),
      especial: null,
    });
  }
  asientos.sort((a, b) => (a.fecha === b.fecha ? a.clave.localeCompare(b.clave, 'es', { numeric: true }) : a.fecha.localeCompare(b.fecha)));
  // Los especiales, ya ordenados: el primero y el ultimo asiento de cada año cuentan.
  if (modo !== 'mes') {
    const anios = new Map<string, { primero: AsientoAgrupado; ultimo: AsientoAgrupado }>();
    for (const a of asientos) {
      const e = anios.get(a.fecha.slice(0, 4));
      if (!e) anios.set(a.fecha.slice(0, 4), { primero: a, ultimo: a });
      else e.ultimo = a;
    }
    for (const a of asientos) {
      const e = anios.get(a.fecha.slice(0, 4))!;
      a.especial = especialDe({ fecha: a.fecha, lineas: a.lineas, texto: textos.get(a.clave) ?? '' }, { primero: e.primero === a, ultimo: e.ultimo === a });
    }
  }
  return { asientos, agrupacion: modo };
}

// ---------------------------------------------------------------------------
// Entrada desde fichero
// ---------------------------------------------------------------------------

export function leerBalance(contenido: Buffer, nombreArchivo: string, opciones: OpcionesLectura<CampoBalance> = {}): LecturaBalance {
  const { formato, filas, avisos } = leerFilasArchivo(contenido, nombreArchivo);
  const lectura = leerBalanceDeFilas(filas, opciones, formato);
  return avisos.length ? { ...lectura, avisos: [...avisos, ...lectura.avisos] } : lectura;
}

export function leerDiario(contenido: Buffer, nombreArchivo: string, opciones: OpcionesLectura<CampoDiario> = {}): LecturaDiario {
  const { formato, filas, avisos } = leerFilasArchivo(contenido, nombreArchivo);
  const lectura = leerDiarioDeFilas(filas, opciones, formato);
  return avisos.length ? { ...lectura, avisos: [...avisos, ...lectura.avisos] } : lectura;
}
