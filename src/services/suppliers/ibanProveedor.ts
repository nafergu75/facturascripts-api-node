import { enmascararIban, enmascararIbanEnTexto } from '../../utils/iban';

/**
 * IBAN de los proveedores segun quien lee (bloque 7, A2). Entero solo para quien
 * paga y da de alta las cuentas (compras:write); a quien solo lee (Solo lectura,
 * Compras o Contabilidad en lectura) le llega tapado.
 */
export function cuentasParaLector<T extends { iban?: string | null }>(cuentas: T[], ibanCompleto: boolean): T[] {
  return ibanCompleto ? cuentas : cuentas.map((c) => ({ ...c, iban: enmascararIban(c.iban) }));
}

/**
 * Historial del proveedor: las filas de cuenta bancaria se grabaron con el IBAN
 * entero en la descripcion y en el valor; se tapan al leer (lo ya guardado no cambia).
 */
export function historialParaLector<T extends { campo?: string | null; valorAnterior?: string | null; valorNuevo?: string | null; descripcion?: string | null }>(
  filas: T[],
  ibanCompleto: boolean,
): T[] {
  if (ibanCompleto) return filas;
  return filas.map((f) =>
    f.campo === 'cuenta_bancaria'
      ? { ...f, valorAnterior: enmascararIbanEnTexto(f.valorAnterior), valorNuevo: enmascararIbanEnTexto(f.valorNuevo), descripcion: enmascararIbanEnTexto(f.descripcion) }
      : f,
  );
}
