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
