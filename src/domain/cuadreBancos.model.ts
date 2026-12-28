/** Diferencia entre el saldo contable (57x) y el saldo del extracto de una cuenta. */
export interface DiferenciaCuentaBancaria {
  cuentaBancariaId: string;
  iban: string;
  subcuentaCodigo: string;
  saldoContable: number;
  saldoExtracto: number;
  diferencia: number; // contable - extracto
  cuadra: boolean;
  /** El extracto empieza despues del corte: no hay saldo bancario a esa fecha con el que comparar. */
  sinExtractoAFecha?: boolean;
}

/** Resultado del cuadre de todas las cuentas bancarias de la empresa. */
export interface CuadreBancosEmpresa {
  ejercicio: number;
  /** Fecha de corte del cuadre (AAAA-12-31). */
  fecha: string;
  tolerancia: number;
  cuentas: DiferenciaCuentaBancaria[];
  todasCuadran: boolean;
  totalDiferencia: number;
}

/** Configuracion de cierre por empresa (controla el bloqueo por descuadre). */
export interface CierreConfig {
  exigirCuadreBancos: boolean;
  toleranciaCuadre: number; // EUR
}

/**
 * D14: margen de descuadre (en euros) que se admite al ESCRIBIR el ajuste. Un margen enorme
 * equivale a quitar el control y uno negativo hace que nada cuadre nunca. Lo ya guardado no se
 * revalida al leer.
 */
export const TOLERANCIA_CUADRE_MIN = 0;
export const TOLERANCIA_CUADRE_MAX = 5;
export const MENSAJE_TOLERANCIA_CUADRE = 'El margen de descuadre tiene que ser un número entre 0 y 5 euros.';

/** ¿Vale como margen de descuadre nuevo? Solo un número (no texto, ni nulo) dentro del rango. */
export function toleranciaCuadreValida(valor: unknown): valor is number {
  return typeof valor === 'number' && Number.isFinite(valor) && valor >= TOLERANCIA_CUADRE_MIN && valor <= TOLERANCIA_CUADRE_MAX;
}
