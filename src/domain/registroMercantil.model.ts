/**
 * Dominio del Registro Mercantil: tipos de libros, máquinas de estado y cálculo
 * de plazos legales (formulación +3 meses, legalización +4, aprobación por la
 * junta +6, depósito de cuentas = aprobación + 1 mes o, sin ella, +7 meses).
 */

export type TipoSociedad = 'SA' | 'SL' | 'SLU' | 'SCP' | 'OTRA';

export type TipoLibro = 'DIARIO' | 'INVENTARIOS_CUENTAS_ANUALES' | 'ACTAS' | 'SOCIOS' | 'CONTRATOS';
export const TIPOS_LIBRO: TipoLibro[] = ['DIARIO', 'INVENTARIOS_CUENTAS_ANUALES', 'ACTAS', 'SOCIOS', 'CONTRATOS'];

/**
 * SIN_DATOS: la aplicacion no lleva ese libro (Actas, Socios, Contratos); ERROR:
 * fallo al cargar sus datos. Ninguno de los dos tiene PDF ni entra en el ZIP.
 * OBSOLETO: generado antes de deshacer el cierre; hay que regenerarlo.
 */
export type EstadoLibro = 'PENDING' | 'GENERATED' | 'PACKAGE_READY' | 'FILED' | 'ACCEPTED' | 'REJECTED' | 'SIN_DATOS' | 'ERROR' | 'OBSOLETO';
/** Libros que la aplicacion genera con sus datos contables. */
export const LIBROS_CON_DATOS: TipoLibro[] = ['DIARIO', 'INVENTARIOS_CUENTAS_ANUALES'];
export type EstadoPaquete = 'CREATED' | 'FILED' | 'ACCEPTED' | 'REJECTED';
export type EstadoCuentas = 'DRAFT' | 'READY' | 'FILED' | 'APROBADO' | 'DEFECTOS' | 'RECHAZADO';
export type ModeloCuentas = 'NORMAL' | 'ABREVIADO' | 'PYME';

/**
 * Suma meses a una fecha YYYY-MM-DD con recorte de fin de mes (regla del plazo):
 * 31/12 + 4 meses = 30/04 (abril no tiene 31), no 01/05.
 */
export function addMonths(isoDate: string, months: number): string {
  const [y, m, d] = isoDate.split('-').map(Number);
  const total = m - 1 + months;
  const ny = y + Math.floor(total / 12);
  const nm = ((total % 12) + 12) % 12; // 0-indexado
  const ultimoDia = new Date(Date.UTC(ny, nm + 1, 0)).getUTCDate();
  const nd = Math.min(d, ultimoDia);
  return `${ny}-${String(nm + 1).padStart(2, '0')}-${String(nd).padStart(2, '0')}`;
}

export interface Plazos {
  closingDate: string;
  /** Formulación de las cuentas anuales por los administradores: cierre + 3 meses. */
  formulationDeadline: string;
  /** Aprobación de las cuentas por la junta general: cierre + 6 meses. */
  approvalDeadline: string;
  /** Legalización de libros: cierre + 4 meses. */
  legalizationDeadline: string;
  /**
   * Depósito de cuentas anuales: un mes desde la aprobación por la junta. Sin
   * fecha de aprobación, el plazo máximo de la norma general (cierre + 7 meses).
   */
  accountsDepositDeadline: string;
}

/** ARI-08: plazos del ejercicio; con la fecha de aprobación, el depósito es aprobación + 1 mes. */
export function calcularPlazos(closingDate: string, fechaAprobacionJunta?: string | null): Plazos {
  return {
    closingDate,
    formulationDeadline: addMonths(closingDate, 3),
    approvalDeadline: addMonths(closingDate, 6),
    legalizationDeadline: addMonths(closingDate, 4),
    accountsDepositDeadline: fechaAprobacionJunta ? addMonths(fechaAprobacionJunta, 1) : addMonths(closingDate, 7),
  };
}

/**
 * ARI-08: el ejercicio con sus plazos derivados del cierre: formulación (+3
 * meses), aprobación por la junta (+6) y depósito (aprobación + 1 mes o, sin
 * ella, cierre + 7). Sin fecha de cierre no hay plazos (se calculan al cerrar).
 * legalizationDeadline se queda como se guardó al cerrar.
 */
export function conPlazos<T extends { closingDate: string | null; fechaAprobacionJunta: string | null; accountsDepositDeadline: string | null }>(fy: T) {
  const p = fy.closingDate ? calcularPlazos(fy.closingDate, fy.fechaAprobacionJunta) : null;
  return {
    ...fy,
    formulationDeadline: p?.formulationDeadline ?? null,
    approvalDeadline: p?.approvalDeadline ?? null,
    accountsDepositDeadline: p?.accountsDepositDeadline ?? fy.accountsDepositDeadline,
  };
}

const fechaEs = (iso: string) => iso.split('-').reverse().join('/');

/**
 * ARI-08: avisos (no bloquean) de las fechas de formulación y aprobación frente
 * a los plazos de 3 y 6 meses desde el cierre.
 */
export function avisosFechasCuentas(
  closingDate: string,
  fechas: { fechaFormulacion: string | null; fechaAprobacionJunta: string | null },
): string[] {
  const p = calcularPlazos(closingDate);
  const avisos: string[] = [];
  const { fechaFormulacion: f, fechaAprobacionJunta: a } = fechas;
  if (f && f < closingDate) avisos.push(`La fecha de formulación (${fechaEs(f)}) es anterior al cierre del ejercicio (${fechaEs(closingDate)}). Revísala.`);
  if (f && f > p.formulationDeadline) {
    avisos.push(`La fecha de formulación (${fechaEs(f)}) pasa del plazo de 3 meses desde el cierre (${fechaEs(p.formulationDeadline)}). Se guarda igualmente.`);
  }
  if (a && a < closingDate) avisos.push(`La fecha de aprobación por la junta (${fechaEs(a)}) es anterior al cierre del ejercicio (${fechaEs(closingDate)}). Revísala.`);
  if (a && a > p.approvalDeadline) {
    avisos.push(`La fecha de aprobación por la junta (${fechaEs(a)}) pasa del plazo de 6 meses desde el cierre (${fechaEs(p.approvalDeadline)}). Se guarda igualmente; el depósito vence un mes después de la aprobación.`);
  }
  return avisos;
}

// --- Máquinas de estado (transiciones válidas) ---

const TRANSICIONES_PAQUETE: Record<EstadoPaquete, EstadoPaquete[]> = {
  CREATED: ['FILED'],
  FILED: ['ACCEPTED', 'REJECTED'],
  ACCEPTED: [],
  REJECTED: [],
};
export function puedeTransicionarPaquete(desde: EstadoPaquete, hasta: EstadoPaquete): boolean {
  return TRANSICIONES_PAQUETE[desde]?.includes(hasta) ?? false;
}

const TRANSICIONES_CUENTAS: Record<EstadoCuentas, EstadoCuentas[]> = {
  DRAFT: ['READY'],
  READY: ['FILED'],
  FILED: ['APROBADO', 'DEFECTOS', 'RECHAZADO'],
  APROBADO: [],
  DEFECTOS: ['FILED'], // subsanación: se vuelve a presentar
  RECHAZADO: [],
};
export function puedeTransicionarCuentas(desde: EstadoCuentas, hasta: EstadoCuentas): boolean {
  return TRANSICIONES_CUENTAS[desde]?.includes(hasta) ?? false;
}

export const RESOLUCIONES_CUENTAS: EstadoCuentas[] = ['APROBADO', 'DEFECTOS', 'RECHAZADO'];
