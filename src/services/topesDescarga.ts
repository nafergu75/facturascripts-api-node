/**
 * Topes de filas de las descargas y de la pantalla de los informes contables
 * (ARI-14). Sin prisma: lo importan apuntesContables.service (Movimientos) y
 * las rutas de los informes sin crear un ciclo de imports con
 * informesContables.documentos.
 */
import { badRequest } from '../utils/http-errors';
import type { TablaInforme } from './informesContables.documentos';

/**
 * Filas (o apuntes, en Movimientos) que caben en una descarga; con mas, se
 * pide acotar. El PDF tiene un tope menor: el exportador comun tarda unos
 * 3,5 ms por fila fuera de Jest (1.000 filas en 3,8 s y 5.000 en 17,6 s,
 * medido el 14-10-2026), y en Vercel, con una CPU mas lenta, mas. Con 2.000,
 * unos 7 s en local. El Excel, 20.000 en menos de medio segundo.
 */
export const MAX_DESCARGA = { pdf: 2000, xlsx: 20000 } as const;
export type FormatoDescarga = keyof typeof MAX_DESCARGA;

/** Filas que se pintan como mucho en la pantalla de un informe (respuesta JSON). */
export const MAX_FILAS_PANTALLA = 20000;

/** 12345 -> «12.345» (Intl en es-ES no agrupa los de 4 cifras en todas las versiones de Node). */
export const miles = (n: number) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, '.');

/**
 * 400 DEMASIADAS_FILAS si la tabla del informe pasa del tope de su formato
 * (pdf, xlsx/excel o, si no, la pantalla). Para el libro diario y el mayor;
 * Movimientos tiene su propio tope por apuntes.
 */
export function comprobarTopeFilas(t: TablaInforme, formato: unknown, que: string): void {
  const f = formato === 'pdf' ? 'pdf' : formato === 'xlsx' || formato === 'excel' ? 'xlsx' : 'json';
  const max = f === 'json' ? MAX_FILAS_PANTALLA : MAX_DESCARGA[f];
  const filas = t.filas.length;
  if (filas <= max) return;
  throw badRequest(
    f === 'json'
      ? `${que} de este periodo tiene ${miles(filas)} filas y la pantalla admite ${miles(max)}. Acota el periodo (un trimestre o un mes).`
      : `${que} de este periodo tiene ${miles(filas)} filas y ${f === 'pdf' ? 'el PDF' : 'el Excel'} admite ${miles(max)} como mucho. Acota el periodo (un trimestre o un mes)${f === 'pdf' ? `, o descarga el Excel, que admite hasta ${miles(MAX_DESCARGA.xlsx)}` : ''}.`,
    { codigo: 'DEMASIADAS_FILAS', filas, maximo: max },
  );
}
