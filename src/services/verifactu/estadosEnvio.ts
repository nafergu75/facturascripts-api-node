/**
 * Estados del envio de los registros de VERI*FACTU a la AEAT (spec verifactu,
 * 2.3 y 6.5; plan F3). Un solo sitio para las constantes, las transiciones, la
 * espera entre reintentos, lo que dice cada linea de la respuesta y el estado
 * que se copia en la factura (IncomeInvoice.verifactuEstado). Funciones puras.
 *
 *   PENDIENTE ──────┐
 *                   ├──> ENVIANDO ──> ACEPTADO | ACEPTADO_CON_ERRORES | RECHAZADO
 *   ERROR_TEMPORAL ─┘       │         ERROR_TEMPORAL | BLOQUEADO
 *                           └──> ENVIANDO (recuperacion: bloqueadoHasta vencido)
 *   BLOQUEADO ──> PENDIENTE («Reintentar», a mano)
 *
 * La subsanacion (SUBSANADO, corregidoPorId) llega en la fase F4.
 */
import type { LineaRespuestaAlta } from './respuestas';

/** VerifactuRegistro.estadoEnvio. */
export const ESTADO_ENVIO = {
  /** Generado, esperando turno. */
  PENDIENTE: 'PENDIENTE',
  /** En un lote en vuelo, hasta bloqueadoHasta. */
  ENVIANDO: 'ENVIANDO',
  /** EstadoRegistro Correcto, o duplicado que la AEAT tiene como Correcta (o Anulada, para revisarlo). */
  ACEPTADO: 'ACEPTADO',
  /** Registrado, pero hay que subsanarlo. */
  ACEPTADO_CON_ERRORES: 'ACEPTADO_CON_ERRORES',
  /** Incorrecto: la AEAT no lo tiene. */
  RECHAZADO: 'RECHAZADO',
  /** Sin respuesta valida: se reenvia solo, con espera creciente. */
  ERROR_TEMPORAL: 'ERROR_TEMPORAL',
  /** Fault del lote entero (esquema, NIF, certificado): parado hasta «Reintentar». */
  BLOQUEADO: 'BLOQUEADO',
} as const;

export type EstadoEnvio = (typeof ESTADO_ENVIO)[keyof typeof ESTADO_ENVIO];

export const ESTADOS_ENVIO: readonly EstadoEnvio[] = Object.values(ESTADO_ENVIO);

export const esEstadoEnvio = (v: unknown): v is EstadoEnvio => typeof v === 'string' && (ESTADOS_ENVIO as readonly string[]).includes(v);

const { PENDIENTE, ENVIANDO, ACEPTADO, ACEPTADO_CON_ERRORES, RECHAZADO, ERROR_TEMPORAL, BLOQUEADO } = ESTADO_ENVIO;

/** Los que el trabajador recoge cuando llega su proximoIntento (ENVIANDO, aparte: solo con bloqueadoHasta vencido). */
export const ESTADOS_POR_ENVIAR: readonly EstadoEnvio[] = [PENDIENTE, ERROR_TEMPORAL];

/** Con respuesta definitiva de la AEAT a ese registro. */
export const ESTADOS_RESPONDIDOS: readonly EstadoEnvio[] = [ACEPTADO, ACEPTADO_CON_ERRORES, RECHAZADO];

/** Sin respuesta definitiva: los «registros sin enviar» del aviso del art. 16.4. */
export const ESTADOS_SIN_RESPUESTA: readonly EstadoEnvio[] = [PENDIENTE, ENVIANDO, ERROR_TEMPORAL, BLOQUEADO];

/** A donde puede pasar cada estado. Los respondidos no cambian en F3. */
export const TRANSICIONES: Readonly<Record<EstadoEnvio, readonly EstadoEnvio[]>> = {
  PENDIENTE: [ENVIANDO],
  ERROR_TEMPORAL: [ENVIANDO],
  ENVIANDO: [ACEPTADO, ACEPTADO_CON_ERRORES, RECHAZADO, ERROR_TEMPORAL, BLOQUEADO, ENVIANDO],
  BLOQUEADO: [PENDIENTE],
  ACEPTADO: [],
  ACEPTADO_CON_ERRORES: [],
  RECHAZADO: [],
};

export function puedePasar(de: string, a: string): boolean {
  return esEstadoEnvio(de) && esEstadoEnvio(a) && TRANSICIONES[de].includes(a);
}

/** Los estados desde los que se llega a `a` (para el where de un updateMany condicional). */
export function estadosOrigen(a: EstadoEnvio): EstadoEnvio[] {
  return ESTADOS_ENVIO.filter((de) => TRANSICIONES[de].includes(a));
}

// ---------- Espera entre reintentos ----------

/**
 * Espera tras un error temporal, en minutos, segun los intentos hechos (ya
 * sumado el ultimo): 1, 2, 5, 10, 30 y 60; despues, siempre 60. Asi se
 * reintenta al menos una vez por hora mientras dure la incidencia (Orden
 * HAC/1177/2024, art. 16.4).
 */
export const ESPERAS_REINTENTO_MIN: readonly number[] = [1, 2, 5, 10, 30, 60];

/** Espera en ms tras `intentos` fallidos (1 o mas; lo que no sea un numero valido cuenta como 1). */
export function esperaReintentoMs(intentos: number): number {
  const n = Number.isFinite(intentos) ? Math.trunc(intentos) : 1;
  const i = Math.min(Math.max(n, 1), ESPERAS_REINTENTO_MIN.length) - 1;
  return ESPERAS_REINTENTO_MIN[i] * 60_000;
}

/** proximoIntento de un registro que acaba de fallar por `intentos`.ª vez. */
export function proximoIntentoTrasError(intentos: number, ahora: Date): Date {
  return new Date(ahora.getTime() + esperaReintentoMs(intentos));
}

// ---------- Lo que dice cada linea de la respuesta ----------

/** CodigoErrorRegistro del rechazo por duplicado. */
export const CODIGO_DUPLICADO = 3000;

/** descripcionError de un duplicado que en la AEAT consta anulado (se da por aceptado y se revisa a mano). */
export const TEXTO_ANULADO_EN_AEAT = 'Este registro ya estaba en la AEAT y allí consta como anulado. Hay que revisarlo.';

/** descripcionError de un duplicado aceptado con errores cuando la AEAT no dice cuales. */
export const TEXTO_DUPLICADO_CON_ERRORES = 'Este registro ya estaba en la AEAT, aceptado con errores.';

export interface ResultadoLinea {
  estadoEnvio: typeof ACEPTADO | typeof ACEPTADO_CON_ERRORES | typeof RECHAZADO;
  /** Para VerifactuRegistro.codigoError. */
  codigoError: string | null;
  /** Para VerifactuRegistro.descripcionError. */
  descripcionError: string | null;
  /** La AEAT ya lo tenia (duplicado 3000). */
  duplicado: boolean;
  /** Duplicado que en la AEAT consta anulado: bitacora para revisarlo. */
  anuladoEnAeat: boolean;
}

const codigoTexto = (n: number | null): string | null => (n === null ? null : String(n));

/**
 * Estado del registro segun su linea de la respuesta (spec 6.5):
 *  - Correcto → ACEPTADO; AceptadoConErrores → ACEPTADO_CON_ERRORES; Incorrecto → RECHAZADO,
 *    con el codigo y la descripcion de la AEAT.
 *  - Duplicado 3000, segun EstadoRegistroDuplicado: Correcta → ACEPTADO; AceptadaConErrores →
 *    ACEPTADO_CON_ERRORES con el error que tiene alli; Anulada → ACEPTADO con TEXTO_ANULADO_EN_AEAT.
 *  - Un 3000 sin RegistroDuplicado legible → null: no se sabe que tiene la AEAT, y el registro se
 *    trata como si no tuviera linea (se reenvia).
 */
export function resultadoDeLinea(l: LineaRespuestaAlta): ResultadoLinea | null {
  const base = { duplicado: false, anuladoEnAeat: false };
  if (l.estado === 'Incorrecto' && (l.codigo === CODIGO_DUPLICADO || l.duplicado)) {
    const d = l.duplicado;
    if (!d) return null;
    const dup = { ...base, duplicado: true };
    if (d.estado === 'Correcta') return { ...dup, estadoEnvio: ACEPTADO, codigoError: null, descripcionError: null };
    if (d.estado === 'AceptadaConErrores') {
      return { ...dup, estadoEnvio: ACEPTADO_CON_ERRORES, codigoError: codigoTexto(d.codigo), descripcionError: d.descripcion ?? TEXTO_DUPLICADO_CON_ERRORES };
    }
    return { ...dup, anuladoEnAeat: true, estadoEnvio: ACEPTADO, codigoError: String(CODIGO_DUPLICADO), descripcionError: TEXTO_ANULADO_EN_AEAT };
  }
  if (l.estado === 'Correcto') return { ...base, estadoEnvio: ACEPTADO, codigoError: null, descripcionError: null };
  const estadoEnvio = l.estado === 'AceptadoConErrores' ? ACEPTADO_CON_ERRORES : RECHAZADO;
  return { ...base, estadoEnvio, codigoError: codigoTexto(l.codigo), descripcionError: l.descripcion };
}

// ---------- Reflejo en la factura ----------

/** IncomeInvoice.verifactuEstado (null: la factura no tiene registro). */
export const ESTADO_FACTURA = { PENDIENTE, ACEPTADO, ACEPTADO_CON_ERRORES, RECHAZADO } as const;

export type EstadoFactura = (typeof ESTADO_FACTURA)[keyof typeof ESTADO_FACTURA];

/**
 * Lo que se copia en la factura segun el estado de su registro de alta mas
 * reciente: PENDIENTE mientras no haya respuesta definitiva (tambien si esta
 * ENVIANDO, en ERROR_TEMPORAL o BLOQUEADO); despues, ACEPTADO,
 * ACEPTADO_CON_ERRORES o RECHAZADO. Un estado desconocido cuenta como
 * PENDIENTE: nunca se da por aceptado lo que no consta.
 */
export function estadoFactura(estadoEnvio: string): EstadoFactura {
  if (estadoEnvio === ACEPTADO || estadoEnvio === ACEPTADO_CON_ERRORES || estadoEnvio === RECHAZADO) return estadoEnvio;
  return PENDIENTE;
}
