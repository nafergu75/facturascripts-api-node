/**
 * Asiento manual (MC-01): el que hace la persona en el Motor contable, sin
 * documento detras (liquidacion del IVA, ajustes, reclasificaciones...).
 *
 * Se reconoce por origen AJUSTE_MANUAL + invoiceType 'MANUAL' (los AJUSTE_MANUAL
 * de antes, como el traspaso a la 4709 o los cierres antiguos, no lo llevan).
 * Anulado con contraasiento: el original pasa a 'MANUAL_ANULADO' (sigue POSTED)
 * y el contraasiento nace con 'MANUAL_ANULACION' e invoiceId = id del original.
 *
 * Aqui solo la forma, sin base de datos: fecha, concepto, lineas, importes y
 * cuadre en centimos. Las cuentas, el periodo y la numeracion los mira el
 * servicio (services/asientosManuales.service.ts).
 */
import { badRequest } from '../utils/http-errors';
import { aCentimos } from '../utils/money';
import { CONCEPTO_APERTURA, CONCEPTOS_CIERRE } from './asientosCierre';

export const TIPO_MANUAL = 'MANUAL';
export const TIPO_MANUAL_ANULADO = 'MANUAL_ANULADO';
export const TIPO_MANUAL_ANULACION = 'MANUAL_ANULACION';

export const esAsientoManual = (a: { origen: string; invoiceType: string | null }): boolean => a.origen === 'AJUSTE_MANUAL' && a.invoiceType === TIPO_MANUAL;

export interface LineaManual {
  cuenta: string;
  debe: number;
  haber: number;
  concepto: string | null;
}

export interface AsientoManualValidado {
  fecha: string;
  descripcion: string;
  lineas: LineaManual[];
}

/** Importe maximo por linea: con 200 lineas la suma en centimos sigue siendo un entero seguro. */
export const MAXIMO_LINEA = 999_999_999.99;
const MAX_LINEAS = 200;
const MAX_TEXTO = 190;

const sinTildes = (s: string): string =>
  s
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .trim()
    .replace(/\s+/g, ' ');

const RESERVADOS = [...CONCEPTOS_CIERRE, CONCEPTO_APERTURA].map(sinTildes);

/**
 * true si el concepto empieza como los asientos de apertura, regularizacion o
 * cierre. Sin mayusculas ni tildes, como compara MySQL (cotejo
 * utf8mb4_unicode_ci): «Cíerre ejercicio 2027» tambien.
 */
export function conceptoReservado(descripcion: string): boolean {
  const d = sinTildes(descripcion);
  return RESERVADOS.some((r) => d.startsWith(r));
}

const error = (mensaje: string, campo: string, extra: Record<string, unknown> = {}) => badRequest(mensaje, { campo, ...extra });
const eur = (centimos: number): string => (centimos / 100).toLocaleString('es-ES', { minimumFractionDigits: 2, maximumFractionDigits: 2, useGrouping: true });

function fechaValida(v: unknown): string {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) throw error('Indica la fecha del asiento (AAAA-MM-DD).', 'fecha');
  const d = new Date(`${v}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== v) throw error(`La fecha ${v} no existe.`, 'fecha');
  const anio = Number(v.slice(0, 4));
  if (anio < 2000 || anio > 2100) throw error('La fecha del asiento tiene que estar entre los años 2000 y 2100.', 'fecha');
  return v;
}

function importe(v: unknown, campo: string): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) throw error('El importe tiene que ser un número.', campo);
  if (v < 0) throw error('Los importes no pueden ser negativos: pon la cantidad en la otra columna.', campo);
  if (Number(v.toFixed(2)) !== v) throw error('Los importes llevan dos decimales como mucho.', campo);
  if (v > MAXIMO_LINEA) throw error('El importe de una línea no puede pasar de 999.999.999,99 €.', campo);
  return v;
}

/** Pura: forma, importes y cuadre. Lanza 400 con details.campo (y details.motivo 'descuadre'). */
export function validarAsientoManual(datos: unknown): AsientoManualValidado {
  if (!datos || typeof datos !== 'object' || Array.isArray(datos)) throw error('Faltan los datos del asiento.', 'fecha');
  const d = datos as Record<string, unknown>;
  const fecha = fechaValida(d.fecha);

  const descripcion = typeof d.descripcion === 'string' ? d.descripcion.trim() : '';
  if (!descripcion) throw error('Escribe el concepto del asiento.', 'descripcion');
  if (descripcion.length > MAX_TEXTO) throw error(`El concepto es demasiado largo (${MAX_TEXTO} caracteres como mucho).`, 'descripcion');
  if (conceptoReservado(descripcion)) {
    throw error(
      'El concepto no puede empezar por «Apertura ejercicio», «Regularización ejercicio», «Cierre ejercicio» ni «Cierre contable»: así se reconocen los asientos del cierre.',
      'descripcion',
    );
  }

  if (!Array.isArray(d.lineas) || d.lineas.length < 2) throw error('El asiento necesita al menos dos líneas.', 'lineas');
  if (d.lineas.length > MAX_LINEAS) throw error(`Un asiento admite como mucho ${MAX_LINEAS} líneas.`, 'lineas');

  const lineas: LineaManual[] = d.lineas.map((bruta: unknown, i: number) => {
    const l = (bruta && typeof bruta === 'object' ? bruta : {}) as Record<string, unknown>;
    const cuenta = typeof l.cuenta === 'string' ? l.cuenta.trim() : '';
    if (/^\d{1,2}$/.test(cuenta)) {
      throw error(`La ${cuenta} es un grupo o subgrupo del plan y no lleva apuntes: elige una cuenta de 3 o más dígitos.`, `lineas.${i}.cuenta`);
    }
    if (!/^\d{3,12}$/.test(cuenta)) throw error('Elige la cuenta del plan contable (de 3 a 12 cifras).', `lineas.${i}.cuenta`);
    const debe = importe(l.debe, `lineas.${i}.debe`);
    const haber = importe(l.haber, `lineas.${i}.haber`);
    if ((debe > 0) === (haber > 0)) {
      throw error('Cada línea lleva un importe en el Debe o en el Haber, no en los dos ni en ninguno.', `lineas.${i}.${debe > 0 ? 'haber' : 'debe'}`);
    }
    let concepto: string | null = null;
    if (l.concepto !== undefined && l.concepto !== null && l.concepto !== '') {
      if (typeof l.concepto !== 'string') throw error('El concepto de la línea tiene que ser un texto.', `lineas.${i}.concepto`);
      concepto = l.concepto.trim() || null;
      if (concepto && concepto.length > MAX_TEXTO) throw error(`El concepto de la línea es demasiado largo (${MAX_TEXTO} caracteres como mucho).`, `lineas.${i}.concepto`);
    }
    return { cuenta, debe, haber, concepto };
  });

  const debe = lineas.reduce((a, l) => a + aCentimos(l.debe), 0);
  const haber = lineas.reduce((a, l) => a + aCentimos(l.haber), 0);
  if (debe !== haber || debe === 0) {
    throw badRequest(`El asiento no cuadra: Debe ${eur(debe)} y Haber ${eur(haber)} (diferencia ${eur(Math.abs(debe - haber))}).`, {
      campo: 'lineas',
      motivo: 'descuadre',
      debe: debe / 100,
      haber: haber / 100,
    });
  }
  return { fecha, descripcion, lineas };
}
