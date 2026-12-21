/**
 * Tipos de IVA según la fecha de devengo (FIS-10).
 *
 * El 5 % fue un tipo temporal (electricidad y algunos alimentos, 2022-2024):
 * el último tramo, el de aceites de semillas y pastas, acabó el 30-09-2024.
 * Desde el 1-1-2025 los tipos son 0, 4, 10 y 21 %. Se valida solo al dar de
 * alta una factura; las ya guardadas no se tocan, y una rectificativa usa el
 * devengo de la factura que rectifica.
 */

/** Primer día en que el 5 % ya no se aplica a ninguna operación. */
export const FIN_IVA_5 = '2025-01-01';

export const MENSAJE_IVA_5 = 'El 5 % solo se aplicó hasta 2024; para operaciones posteriores los tipos son 0, 4, 10 y 21 %.';

/**
 * true si el tipo vale para una operación con ese devengo (AAAA-MM-DD). Sin
 * fecha conocida (null) no se rechaza.
 */
export function tipoIvaVigente(tipo: number, fechaDevengo: string | null | undefined): boolean {
  if (Number(tipo) !== 5) return true;
  return !fechaDevengo || fechaDevengo < FIN_IVA_5;
}

/**
 * Devengo de una rectificativa a efectos del tipo: el más antiguo de las
 * facturas que rectifica. null si alguna no tiene fecha conocida (no se rechaza).
 */
export function devengoMasAntiguo(fechas: Array<string | null | undefined>): string | null {
  if (fechas.length === 0 || fechas.some((f) => !f)) return null;
  return (fechas as string[]).reduce((a, b) => (b < a ? b : a));
}
