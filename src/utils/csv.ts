/**
 * SEG-08: una celda de texto de un CSV, la misma en todos los exportadores.
 *
 *  - Neutraliza las fórmulas: a un texto que empieza por =, +, -, @, tabulador
 *    o retorno se le antepone un apóstrofo, para que Excel o LibreOffice no lo
 *    ejecuten al abrir el fichero (inyección de fórmulas en CSV).
 *  - Entrecomilla si lleva el separador, comillas o saltos de línea, y duplica
 *    las comillas internas.
 *
 * Los números (typeof number) se escriben tal cual: un importe negativo tiene
 * que seguir siendo un número en la hoja. Los importes ya formateados como
 * texto (con coma decimal) no deben pasar por aquí.
 */
export function celdaCsv(v: unknown, sep: ';' | ',' = ';'): string {
  if (v === null || v === undefined) return '';
  let s = String(v);
  if (typeof v !== 'number' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return s.includes(sep) || /["\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
