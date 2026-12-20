/**
 * Modelo 303 con los diseños de registro OFICIALES de la AEAT, elegidos por el
 * ejercicio del periodo (FIS-01):
 *  - 2026: versión 1.01, DR303e26v101.xlsx (`dr303-2026.json`).
 *  - 2027 y siguientes: versión 1.00, DR303e27.xlsx (`dr303-2027.json`).
 * El fichero conserva su nombre de cuando solo existía el de 2026.
 *
 * Las posiciones, longitudes, tipos y constantes NO se escriben a mano: salen
 * de las tablas JSON, transcritas hoja a hoja del Excel de la AEAT
 * (scripts/aeat/dr303-a-json.js). Aquí solo está el motor que compone cada
 * página a partir de esa tabla, con las reglas generales del diseño:
 *  - An: letras, números y blancos, alineado a la izquierda y relleno con blancos.
 *  - A: letras y blancos.
 *  - Num: solo números, alineado a la derecha y relleno con ceros (sin signo).
 *  - N: como Num, y si es negativo lleva una N en la primera posición.
 *  - Importes con 2 decimales implícitos (céntimos).
 *
 * El fichero es una cadena continua: cabecera <T3030EEEEPP0000><AUX>...</AUX>,
 * las páginas y el cierre </T3030EEEEPP0000>, sin saltos de línea.
 */
import { ErrorImporteAeat, importeAeat } from '../../aeat/common/normalizacion';
import disenoJson from './dr303-2026.json';
import diseno2027Json from './dr303-2027.json';
import { badRequest } from '../../utils/http-errors';
import { elegirDiseno, type EleccionDiseno, type TablaDisenos } from './disenosPorEjercicio';

export type TipoCampoAeat = 'A' | 'An' | 'Num' | 'N';
export type PaginaDr303 = 'cabecera' | '01' | '02' | '03' | '04' | '05' | 'DID';

export interface CampoDr303 {
  /** Nº de campo en la hoja. */
  n: number;
  /** Posición inicial (1 = primera); null en el cierre del fichero (va al final). */
  pos: number | null;
  /** Longitud; null si es variable (el contenido del fichero). */
  lon: number | null;
  tipo: TipoCampoAeat;
  comp?: string;
  descripcion: string;
  validacion: string;
  contenido: string;
  /** Casilla del formulario ([01], [27]...), si el campo es una casilla. */
  casilla?: string;
  /** Literal que el diseño fija para el campo. */
  constante?: string;
  reservado?: boolean;
}

export interface PaginaDiseno303 {
  hoja: string;
  longitud: number | null;
  campos: CampoDr303[];
  notas: string[];
}

export type Diseno303 = {
  modelo: string;
  version: string;
  paginas: Record<PaginaDr303, PaginaDiseno303>;
};

export const DR303_2026 = disenoJson as unknown as Diseno303;
export const DR303_2027 = diseno2027Json as unknown as Diseno303;

/** Diseños del 303 por ejercicio («Ejercicio X y siguientes» en la sede). */
export const DISENOS_303: TablaDisenos<Diseno303> = {
  modelo: '303',
  comprobadoEnSede: '20-12-2026',
  comprobadoHasta: 2027,
  versiones: [
    { desde: 2026, version: '1.01', fuente: 'DR303e26v101.xlsx', diseno: DR303_2026 },
    { desde: 2027, version: '1.00', fuente: 'DR303e27.xlsx', diseno: DR303_2027 },
  ],
};

export const diseno303De = (ejercicio: number): EleccionDiseno<Diseno303> => elegirDiseno(DISENOS_303, ejercicio);

/**
 * Nº de campo de los datos sueltos de la página 3, por diseño (clave: `desde`
 * del diseño elegido). En 2027 el reservado de la 357 los desplaza.
 */
export const CAMPOS_PAGINA3_303: Record<number, { sinActividad: number; rectificativa: number; justificante: number; motivoRectificaciones: number }> = {
  2026: { sinActividad: 30, rectificativa: 31, justificante: 32, motivoRectificaciones: 35 },
  2027: { sinActividad: 31, rectificativa: 33, justificante: 34, motivoRectificaciones: 37 },
};

export function paginaDiseno303(pagina: PaginaDr303, ejercicio: number): PaginaDiseno303 {
  return diseno303De(ejercicio).diseno.paginas[pagina];
}

/** Campo de una casilla ([01], [71]...) en una página. */
export function campoDeCasilla303(pagina: PaginaDr303, casilla: string, ejercicio: number): CampoDr303 {
  const campo = paginaDiseno303(pagina, ejercicio).campos.find((c) => c.casilla === casilla);
  if (!campo) throw new Error(`La casilla [${casilla}] no está en la página ${pagina} del diseño del 303.`);
  return campo;
}

/** Casillas de una página, en el orden del diseño. */
export function casillasDePagina303(pagina: PaginaDr303, ejercicio: number): string[] {
  return paginaDiseno303(pagina, ejercicio)
    .campos.filter((c) => c.casilla)
    .map((c) => c.casilla as string);
}

// ---------------------------------------------------------------------------
// Formato de un campo
// ---------------------------------------------------------------------------

/** Valor de un campo: número (importe en euros; en Num/N va en céntimos), texto, o null = en blanco. */
export type ValorCampo303 = number | string | null;

const etiqueta = (pagina: PaginaDr303, c: CampoDr303) => (c.casilla ? `la casilla [${c.casilla}]` : `el campo ${c.n} de la página ${pagina}`);

function formatearCampo(pagina: PaginaDr303, c: CampoDr303, valor: ValorCampo303): string {
  const lon = c.lon as number;
  if (valor === null) return ' '.repeat(lon);
  if (typeof valor === 'number') {
    if (c.tipo !== 'Num' && c.tipo !== 'N') throw new Error(`${etiqueta(pagina, c)} es de texto y se le ha pasado un número.`);
    try {
      return importeAeat(valor, lon, { signo: c.tipo === 'N', etiqueta: etiqueta(pagina, c) });
    } catch (e) {
      if (!(e instanceof ErrorImporteAeat)) throw e;
      if (e.motivo === 'negativo') {
        throw badRequest(`El 303 no admite un importe negativo en ${etiqueta(pagina, c)} (${valor.toFixed(2)} €): revisa las facturas del periodo.`);
      }
      throw badRequest(`El importe de ${etiqueta(pagina, c)} (${valor.toFixed(2)} €) no cabe en el fichero del 303.`);
    }
  }
  if (valor.length > lon) throw new Error(`"${valor}" no cabe en ${etiqueta(pagina, c)} (${lon} posiciones).`);
  return c.tipo === 'Num' || c.tipo === 'N' ? valor.padStart(lon, '0') : valor.padEnd(lon, ' ');
}

/**
 * Contenido por defecto: blancos en los campos de texto (A y An, reservados
 * incluidos) y ceros en los numéricos (Num y N, reservados incluidos: la
 * Nota 1.3 del diseño dice que un campo Num solo admite números). Las páginas
 * que compone la app con el diseño de 2026 (01, 03 y DID) no tienen reservados
 * numéricos, así que su fichero no cambia; los de 2027 (01: 1036; 03: 357,
 * 443 y 595) van a ceros. Sin probar todavía en la sede.
 */
function porDefecto(c: CampoDr303): string {
  const lon = c.lon as number;
  if (c.tipo === 'A' || c.tipo === 'An') return ' '.repeat(lon);
  return '0'.repeat(lon);
}

export interface ValoresPagina303 {
  /** Importes por casilla (euros): '01' -> 1000. */
  casillas?: Record<string, number>;
  /** Valores por Nº de campo del diseño (identificación, indicadores, IBAN...). */
  campos?: Record<number, ValorCampo303>;
}

/**
 * Compone una página del 303 siguiendo el diseño: cada campo, en su posición y
 * con su longitud, toma (por este orden) el valor explícito de `campos`, la
 * constante del diseño, el importe de su casilla o el contenido por defecto.
 */
export function componerPagina303(pagina: Exclude<PaginaDr303, 'cabecera'>, valores: ValoresPagina303, ejercicio: number): string {
  const diseno = paginaDiseno303(pagina, ejercicio);
  const casillas = valores.casillas ?? {};
  const campos = valores.campos ?? {};
  let out = '';
  for (const c of diseno.campos) {
    let texto: string;
    if (campos[c.n] !== undefined) texto = formatearCampo(pagina, c, campos[c.n]);
    else if (c.constante !== undefined) texto = c.constante;
    else if (c.casilla && casillas[c.casilla] !== undefined) texto = formatearCampo(pagina, c, casillas[c.casilla]);
    else texto = porDefecto(c);
    if (texto.length !== c.lon) throw new Error(`El campo ${c.n} de la página ${pagina} sale con ${texto.length} posiciones y el diseño pide ${c.lon}.`);
    out += texto;
  }
  if (out.length !== diseno.longitud) throw new Error(`La página ${pagina} del 303 sale con ${out.length} posiciones y el diseño pide ${diseno.longitud}.`);
  return out;
}

