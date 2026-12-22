/**
 * Borrador del modelo 303 con el diseño de registro oficial del ejercicio del
 * periodo (2026: v1.01; 2027 y siguientes: v1.00; ver diseno303De): de los
 * datos calculados (agregar303) a las páginas del fichero que se importa en el
 * formulario de la sede y a las casillas que enseña la pantalla. Las dos cosas
 * salen del mismo borrador, así que la pantalla y el fichero coinciden.
 *
 * Todo es puro (sin BD): la empresa (NIF, ajustes fiscales, IBAN) llega en el
 * contexto. Lo lee calcularBorrador303 en impuestosModulo.service.
 */
import { conResultadoPagina3_303, DatosModelo303, filasRegimenGeneral303, PeriodoFiscal } from '../domain/impuestos.model';
import {
  CAMPOS_PAGINA3_303,
  componerPagina303,
  diseno303De,
  paginaDiseno303,
  type CampoDr303,
  type ValorCampo303,
} from '../domain/aeat/modelo303-2026';
import { cabeceraAux, cierreAux, programaAeat, type ProgramaAeat } from '../aeat/common/cabeceraAux';
import { errorNifDeclarante, ibanAeat, nifAeat, textoAeat } from '../aeat/common/normalizacion';
import { AVISO_PRORRATA_NO_APLICADA } from '../aeat/oficial/modelo390';
import { badRequest } from '../utils/http-errors';
import { porcentajeEnteroSuperior } from '../utils/money';

/**
 * Tipos de declaración que ofrece la app (Nota 1 de la página 1). La cuenta
 * corriente tributaria (G, V) y la devolución por transferencia al extranjero
 * (X) no se ofrecen.
 */
export type TipoDeclaracion303 = 'I' | 'U' | 'C' | 'D' | 'N';

export const NOMBRE_TIPO_DECLARACION_303: Readonly<Record<TipoDeclaracion303, string>> = {
  I: 'Ingreso',
  U: 'Domiciliación del ingreso',
  C: 'A compensar en los siguientes periodos',
  D: 'Devolución',
  N: 'Sin actividad o resultado cero',
};

/** Datos de la empresa que necesita el borrador. */
export interface ContextoEmpresa303 {
  nif: string;
  razonSocial: string;
  /** Inscrita en el registro de devolución mensual. */
  redeme: boolean;
  /** Lleva los libros por el SII (y por eso está exonerada del 390). */
  sii: boolean;
  /** Acogida al criterio de caja. */
  criterioCaja: boolean;
  /**
   * Gran empresa (más de 6.010.121,04 € de volumen): con REDEME, el SII es
   * obligatorio y no voluntario (campo 22 de la página 1).
   */
  granEmpresa?: boolean;
  /**
   * Volumen anual de operaciones del ejercicio (art. 121 LIVA). Solo hace falta
   * en el último periodo de quien está exonerado del 390 (campo 24, Nota 3).
   */
  volumenAnual?: number | null;
  /** IBAN para domiciliar o para la devolución. */
  iban?: string | null;
}

export interface CasillaPantalla303 {
  pagina: '01' | '03';
  numero: string;
  /** Bloque del formulario: "IVA devengado", "IVA deducible", "Información adicional", "Resultado"... */
  seccion: string;
  /** Concepto de la fila: "Régimen general", "Adquisiciones intracomunitarias de bienes y servicios"... */
  concepto: string;
  /** Columna: "Base imponible", "Tipo %", "Cuota"... ('' si la casilla es la fila entera). */
  columna: string;
  /** Fórmula oficial de la casilla, si la tiene ("[27] - [45]"). */
  formula?: string;
  /** Descripción completa del diseño de la AEAT. */
  descripcion: string;
  valor: number;
  unidad: 'eur' | 'porcentaje';
}

export interface Borrador303 {
  periodo: PeriodoFiscal;
  nif: string;
  razonSocial: string;
  datos: DatosModelo303;
  /** Casillas oficiales en euros ('01' -> 1000), las del fichero. */
  casillas: Record<string, number>;
  tipoDeclaracion: TipoDeclaracion303;
  tiposDeclaracion: TipoDeclaracion303[];
  /** Indicadores de identificación de la página 1, por Nº de campo del diseño. */
  indicadores: Record<number, string | null>;
  sinActividad: boolean;
  iban: string | null;
  /** Autoliquidación rectificativa (B4): justificante de la anterior; null si es la normal. */
  rectificativa: { justificanteAnterior: string } | null;
  /**
   * Diseño de registro con el que se monta (FIS-01): `ejercicio` es el primero
   * de su «Ejercicio X y siguientes»; `exacto` = false si no está comprobado
   * para el ejercicio del periodo (va con una advertencia).
   */
  diseno: { ejercicio: number; version: string; exacto: boolean };
  /** Lo que impide generar el fichero (falta el NIF...). La pantalla lo enseña. */
  errores: string[];
  advertencias: string[];
}

export const esUltimoPeriodo303 = (periodo: string): boolean => periodo === '4T' || periodo === '12';

/** Se puede pedir la devolución: en el último periodo (4T o 12) o, con REDEME, en cualquiera. */
export const puedePedirDevolucion303 = (periodo: string, redeme: boolean): boolean => esUltimoPeriodo303(periodo) || redeme;

/**
 * Tipos de declaración posibles (Nota 1) según el resultado [71] compensando
 * y el [71] pidiendo la devolución (con todo [110] aplicado en [78]; sin él,
 * el mismo): a ingresar, ingreso o domiciliación; a devolver, compensar; a
 * cero, N; y la devolución (D) en el último periodo o con REDEME si el saldo a
 * su favor, con [110], sale negativo.
 */
export function tiposDeclaracion303(
  resultado71: number,
  periodo: string,
  redeme: boolean,
  resultado71Devolucion: number = resultado71,
): TipoDeclaracion303[] {
  const centimos = Math.round(resultado71 * 100);
  const tipos: TipoDeclaracion303[] = centimos > 0 ? ['I', 'U'] : centimos < 0 ? ['C'] : ['N'];
  if (puedePedirDevolucion303(periodo, redeme) && Math.round(resultado71Devolucion * 100) < 0) tipos.push('D');
  return tipos;
}

/**
 * Indicadores de identificación de la página 1 (campos 11 a 25, posiciones
 * 109 a 130), para una sociedad de territorio común en régimen general:
 * foral, conjunta y concurso, "2"; régimen simplificado, "3" (solo RG);
 * REDEME y criterio de caja según los ajustes; prorrata especial, en blanco
 * salvo en el último periodo ("2", Nota 6); carburantes, "0" en los trimestres
 * y "2" en los meses, salvo el mes 01 con el diseño de 2026, que va "0" (Notas
 * 8 y 9 de 2026; el de 2027 quita la Nota 9 y el mes 01 de la Nota 8).
 *  - Campo 22, SII VOLUNTARIO: "1" solo si lleva el SII sin estar obligada. Con
 *    REDEME o siendo gran empresa el SII es obligatorio (art. 62.6 RIVA), así
 *    que va "2".
 *  - Campo 23, exonerado del 390 (Nota 4): "0" salvo en el último periodo.
 *  - Campo 24, volumen anual distinto de cero (Nota 3): "0" salvo en el último
 *    periodo de quien está exonerado; entonces "1" si el volumen del año no es
 *    cero y "2" si lo es.
 */
export function indicadoresPagina1_303(
  periodo: PeriodoFiscal,
  ctx: Pick<ContextoEmpresa303, 'redeme' | 'sii' | 'criterioCaja' | 'granEmpresa' | 'volumenAnual'>,
): Record<number, string | null> {
  const ultimo = esUltimoPeriodo303(periodo.periodo);
  const exonerado390 = ctx.sii; // Quien lleva los libros por el SII no presenta el 390 (art. 71.7 RIVA).
  const siiVoluntario = ctx.sii && !ctx.redeme && !ctx.granEmpresa;
  const conVolumen = Math.round((ctx.volumenAnual ?? 0) * 100) !== 0;
  const conIndicadorCarburantes = periodo.tipo === 'mensual' && (diseno303De(periodo.ejercicio).desde >= 2027 || periodo.periodo >= '02');
  return {
    11: '2', // tributación exclusivamente foral
    12: ctx.redeme ? '1' : '2', // REDEME
    13: '3', // solo régimen general
    14: '2', // autoliquidación conjunta
    15: ctx.criterioCaja ? '1' : '2', // criterio de caja
    16: '2', // destinatario de operaciones con criterio de caja
    17: ultimo ? '2' : null, // opción por la prorrata especial
    18: ultimo ? '2' : null, // revocación de la prorrata especial
    19: '2', // concurso de acreedores
    22: siiVoluntario ? '1' : '2', // SII voluntario
    23: ultimo ? (exonerado390 ? '1' : '2') : '0', // exonerado del 390
    24: ultimo && exonerado390 ? (conVolumen ? '1' : '2') : '0', // volumen anual distinto de cero
    25: conIndicadorCarburantes ? '2' : '0', // pago a cuenta de carburantes
  };
}

/**
 * Casillas oficiales de unos datos guardados antes del diseño 2026 (sin
 * `casillasOficiales`): se reconstruyen con los importes de siempre.
 */
export function casillasOficiales303De(d: DatosModelo303): Record<string, number> {
  if (d.casillasOficiales) return d.casillasOficiales;
  const c: Record<string, number> = {};
  const { filas } = filasRegimenGeneral303(d.ivaDevengado ?? []);
  const FILAS: Array<[string, string]> = [
    ['01', '03'],
    ['04', '06'],
    ['07', '09'],
  ];
  filas.forEach((f, i) => {
    if (!f) return;
    c[FILAS[i][0]] = f.base;
    c[FILAS[i][1]] = f.cuota;
  });
  const resultado = d.resultado ?? 0;
  Object.assign(c, {
    '27': d.totalCuotaDevengada ?? 0,
    '28': d.totalBaseDeducible ?? 0,
    '29': d.totalCuotaDeducible ?? 0,
    '45': d.totalCuotaDeducible ?? 0,
    '46': resultado,
    '59': d.entregasIntracomunitarias ?? 0,
    '60': d.exportaciones ?? 0,
    '120': d.noSujetasLocalizacion ?? 0,
    '122': d.inversionSujetoPasivo ?? 0,
    '64': resultado,
    '65': 100,
    '66': resultado,
    '110': d.cuotasACompensarAnteriores ?? 0,
    '78': d.cuotasAplicadas ?? 0,
    '87': d.cuotasPendientesPosteriores ?? 0,
    '69': d.resultadoFinal ?? resultado,
    '71': d.resultadoFinal ?? resultado,
  });
  return c;
}

const IBAN_ES = /^ES\d{22}$/;

/** Longitud del campo "Apellidos y nombre o Razón social" de la página 1 (campo 8, An 80). */
export const LONGITUD_RAZON_SOCIAL_303 = 80;

export interface OpcionesMontar303 {
  /**
   * Modelo presentado: las casillas son las guardadas tal cual (no se
   * recalcula la página 3) y el tipo de declaración es el que se presentó.
   */
  comoSePresento?: boolean;
  /** Indicadores de la página 1 guardados al presentar (congelados); sin ellos, se calculan. */
  indicadores?: Record<number, string | null> | null;
  /**
   * Autoliquidación rectificativa de la presentada (B4). Sede de la AEAT,
   * «Modelo 303. Autoliquidación rectificativa» (manual práctico de IVA 2025):
   * [70] es el [69] de la autoliquidación rectificada si es positivo; [109],
   * la devolución acordada de la anterior; [71] = [69] - [70] + [109]; y
   * [111], la parte del resultado negativo que corresponde a lo ingresado
   * antes ([70]). El tipo de declaración va con [71] sin esa parte.
   */
  rectificativa?: { justificanteAnterior: string; resultadoAnterior: number; devolucionAcordada?: number } | null;
}

/** Casillas [70], [109], [71] y [111] de una rectificativa a partir de las de la página 3 calculadas. */
export function aplicarRectificativa303(
  oficiales: Readonly<Record<string, number>>,
  r: { resultadoAnterior: number; devolucionAcordada?: number },
): Record<string, number> {
  const c = (n: number | undefined) => Math.round((Number(n) || 0) * 100);
  const c70 = Math.max(0, c(r.resultadoAnterior));
  const c109 = Math.max(0, c(r.devolucionAcordada));
  const c71 = c(oficiales['69']) - c70 + c109;
  const c111 = c71 < 0 ? Math.min(-c71, c70) : 0;
  return { ...oficiales, '70': c70 / 100, '109': c109 / 100, '71': c71 / 100, '111': c111 / 100 };
}

/** Importe que decide el tipo de declaración: [71] sin la parte de [111] (nota del diseño, página 1). */
const resultadoParaTipo = (c: Readonly<Record<string, number>> | undefined) => ((Math.round((c?.['71'] ?? 0) * 100) + Math.round((c?.['111'] ?? 0) * 100)) / 100);

/**
 * Prorrata del periodo (FIS-12), en % entero: operaciones con derecho a
 * deducción sobre el total, como el 390 [118] ([108] - [105] sobre [108],
 * redondeado al entero superior). 100 si no hay exentas sin derecho a deducción.
 */
export function prorrataDelPeriodo303(datos: DatosModelo303): number {
  const cent = (n: number | undefined) => Math.round((n ?? 0) * 100);
  const sinDerecho = cent(datos.exentasSinDeduccion);
  if (sinDerecho === 0) return 100;
  const total =
    cent(datos.totalBaseDevengada) +
    cent(datos.entregasIntracomunitarias) +
    cent(datos.exportaciones) +
    sinDerecho +
    cent(datos.noSujetasLocalizacion) +
    cent(datos.inversionSujetoPasivo);
  return porcentajeEnteroSuperior(total - sinDerecho, total);
}

/**
 * Monta el borrador: casillas, tipo de declaración (el pedido, si vale para el
 * resultado; si no, 400), indicadores y lo que falta para poder generar el
 * fichero (que la pantalla enseña sin bloquear el cálculo).
 *
 * La página 3 depende del tipo: compensando o ingresando, [78] aplica [110]
 * como mucho hasta dejar el resultado a cero; pidiendo la devolución (D), el
 * saldo a devolver incluye todo [110] ([78] = [110], [87] = 0). Por eso se
 * calculan las dos y se queda la del tipo elegido.
 */
export function montarBorrador303(
  datos: DatosModelo303,
  ctx: ContextoEmpresa303,
  tipoPedido?: string | null,
  opciones: OpcionesMontar303 = {},
): Borrador303 {
  const periodo = datos.periodo;
  const d = diseno303De(periodo.ejercicio);
  const guardadas = casillasOficiales303De(datos);
  const devolver = puedePedirDevolucion303(periodo.periodo, ctx.redeme);
  const rect = opciones.rectificativa ?? null;
  const conRect = (d: DatosModelo303): DatosModelo303 =>
    rect && !opciones.comoSePresento ? { ...d, casillasOficiales: aplicarRectificativa303(d.casillasOficiales ?? {}, rect) } : d;
  const compensando = opciones.comoSePresento ? { ...datos, casillasOficiales: guardadas } : conRect(conResultadoPagina3_303(datos, guardadas, false));
  const devolviendo = !opciones.comoSePresento && devolver ? conRect(conResultadoPagina3_303(datos, guardadas, true)) : null;
  const resultado71 = resultadoParaTipo(compensando.casillasOficiales);
  const tiposDeclaracion = tiposDeclaracion303(resultado71, periodo.periodo, ctx.redeme, devolviendo ? resultadoParaTipo(devolviendo.casillasOficiales) : undefined);
  let tipoDeclaracion = tiposDeclaracion[0];
  if (tipoPedido) {
    const pedido = tipoPedido.toUpperCase() as TipoDeclaracion303;
    if (opciones.comoSePresento && pedido in NOMBRE_TIPO_DECLARACION_303) {
      tipoDeclaracion = pedido;
    } else if (!tiposDeclaracion.includes(pedido)) {
      const posibles = tiposDeclaracion.map((t) => `${t} (${NOMBRE_TIPO_DECLARACION_303[t].toLowerCase()})`).join(' o ');
      throw badRequest(`Con este resultado el tipo de declaración del 303 puede ser ${posibles}.`, { campo: 'tipoDeclaracion', pedido: tipoPedido });
    } else {
      tipoDeclaracion = pedido;
    }
  }
  const elegidos = tipoDeclaracion === 'D' && devolviendo ? devolviendo : compensando;
  const casillas = elegidos.casillasOficiales ?? guardadas;

  const nif = nifAeat(ctx.nif);
  // El diseño da 80 posiciones a la razón social y no prevé otra cosa: si es
  // más larga, en el fichero van las 80 primeras (se avisa).
  const razonCompleta = textoAeat(ctx.razonSocial);
  const razonSocial = razonCompleta.slice(0, LONGITUD_RAZON_SOCIAL_303).trimEnd();
  const ibanEscrito = (ctx.iban ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '') || null;
  const iban = ibanAeat(ibanEscrito);
  const errores: string[] = [];
  if (d.bloqueo) errores.push(d.bloqueo);
  const errorNif = errorNifDeclarante(ctx.nif);
  if (errorNif) errores.push(errorNif);
  if (!razonSocial) errores.push('Falta la razón social de la empresa. Rellénala en Registro Mercantil > Datos para la memoria y vuelve a descargar el fichero.');
  const { sinFila } = filasRegimenGeneral303(datos.ivaDevengado ?? []);
  if (sinFila.length) {
    errores.push(
      `No se puede generar el fichero del 303: hay ventas al ${sinFila.map((d) => `${d.tipo} %`).join(', ')}, que no tiene fila en el régimen general. Revisa esas facturas.`,
    );
  }
  // FIS-12: la app deduce el IVA soportado al 100 % (no aplica la prorrata).
  // Con ventas exentas sin derecho a deducción (E1/E6) se calcula la prorrata
  // con el volumen del periodo, como el 390 [118] (entero superior): si baja
  // del 100 %, el 303 no da fichero y dice lo mismo que el 390.
  if (prorrataDelPeriodo303(datos) < 100) errores.push(AVISO_PRORRATA_NO_APLICADA);
  // Nota 3 de la página DID: en una rectificativa con importe en [111] la
  // cuenta bancaria va siempre (la AEAT devuelve ahí lo ingresado de más con
  // la anterior), aunque el tipo no sea de devolución. La excepción es marcar el
  // campo 33 de la página 3 (dar de baja la domiciliación), que la app no ofrece.
  const conCuenta111 = !!rect && Math.round((casillas['111'] ?? 0) * 100) > 0;
  const conDid = tipoDeclaracion === 'U' || tipoDeclaracion === 'D' || conCuenta111;
  if (conDid) {
    const para =
      tipoDeclaracion === 'U'
        ? 'domiciliar el pago'
        : tipoDeclaracion === 'D'
          ? 'pedir la devolución'
          : 'que la AEAT devuelva lo ingresado de más con la autoliquidación anterior (casilla [111] de la rectificativa)';
    if (!ibanEscrito) errores.push(`Para ${para} hace falta una cuenta bancaria de la empresa con IBAN. Añádela en Tesorería > Cuentas bancarias.`);
    else if (!iban) errores.push(`Para ${para} hace falta un IBAN válido: el de la cuenta ${ibanEscrito.slice(0, 4)}... no pasa la comprobación de sus dígitos de control (Tesorería > Cuentas bancarias).`);
    else if (!IBAN_ES.test(iban)) errores.push(`Para ${para} la app solo admite una cuenta española (IBAN que empieza por ES y 24 caracteres): ${iban.slice(0, 4)}... no vale.`);
  }

  const advertencias = [...(datos.advertencias ?? [])];
  if (!d.bloqueo && d.aviso) advertencias.push(d.aviso);
  if (rect) {
    if (!/^[0-9A-Z]{13}$/.test(rect.justificanteAnterior)) errores.push('La autoliquidación rectificativa necesita el número de justificante de la anterior (13 caracteres).');
    if ((casillas['111'] ?? 0) > 0) {
      advertencias.push(
        `Rectificativa: ${(casillas['111'] ?? 0).toFixed(2).replace('.', ',')} € del resultado negativo corresponden a lo ingresado con la anterior ([111]). La AEAT los devuelve como ingreso indebido.`,
      );
    }
    if (!rect.devolucionAcordada && Math.round(rect.resultadoAnterior * 100) <= 0) {
      advertencias.push('Si la autoliquidación anterior salió a devolver y la AEAT ya acordó la devolución, ese importe va en [109]: indícalo al preparar la rectificativa.');
    }
  }
  if (razonSocial.length < razonCompleta.length) {
    advertencias.push(
      `La razón social tiene más de ${LONGITUD_RAZON_SOCIAL_303} caracteres y el fichero del 303 solo admite ${LONGITUD_RAZON_SOCIAL_303}: va como «${razonSocial}».`,
    );
  }
  if (esUltimoPeriodo303(periodo.periodo) && ctx.sii) {
    advertencias.push(
      'En el último periodo, quien lleva los libros por el SII rellena la página 4 del 303 (actividades y volumen de operaciones). La app todavía no la genera: complétala en el formulario de la sede después de importar el fichero.',
    );
  }

  return {
    periodo,
    nif,
    razonSocial,
    datos: { ...elegidos, casillasOficiales: casillas },
    casillas,
    tipoDeclaracion,
    tiposDeclaracion,
    indicadores: opciones.comoSePresento && opciones.indicadores ? { ...opciones.indicadores } : indicadoresPagina1_303(periodo, ctx),
    sinActividad: datos.sinActividad === true,
    iban: conDid ? iban : null,
    rectificativa: rect ? { justificanteAnterior: rect.justificanteAnterior } : null,
    diseno: { ejercicio: d.desde, version: d.version, exacto: d.exacto },
    errores,
    advertencias,
  };
}

/** Página 1 (identificación y liquidación del régimen general). */
export function pagina1Borrador303(b: Borrador303): string {
  const campos: Record<number, ValorCampo303> = {
    6: b.tipoDeclaracion,
    7: b.nif,
    8: b.razonSocial,
    9: String(b.periodo.ejercicio),
    10: b.periodo.periodo,
    ...b.indicadores,
  };
  return componerPagina303('01', { casillas: b.casillas, campos }, b.periodo.ejercicio);
}

/** Página 3 (información adicional y resultado). */
export function pagina3Borrador303(b: Borrador303): string {
  const r = b.rectificativa;
  // Nº de campo de cada dato según el diseño del ejercicio (en 2027 se desplazan).
  const n = CAMPOS_PAGINA3_303[diseno303De(b.periodo.ejercicio).desde];
  const campos: Record<number, ValorCampo303> = { [n.sinActividad]: b.sinActividad ? 'X' : null };
  // Rectificativa: marca, justificante de la anterior y motivo «Rectificaciones».
  if (r) Object.assign(campos, { [n.rectificativa]: 'X', [n.justificante]: r.justificanteAnterior, [n.motivoRectificaciones]: 'X' });
  return componerPagina303('03', { casillas: b.casillas, campos }, b.periodo.ejercicio);
}

/** Página DID (domiciliación, devolución o [111] de una rectificativa): IBAN español y marca SEPA "1". */
export function paginaDidBorrador303(iban: string, ejercicio: number): string {
  return componerPagina303('DID', { campos: { 6: iban, 11: '1' } }, ejercicio);
}

/**
 * Fichero completo para importar en el formulario del 303 de la sede:
 * cabecera + página 1 + página 3 (+ DID si se domicilia, se pide la
 * devolución o es una rectificativa con [111]) + cierre. La página 2 (régimen simplificado) no va y las 4 y 5
 * no tienen contenido para una sociedad en régimen general.
 */
export function ficheroBorrador303(b: Borrador303, programa: ProgramaAeat = programaAeat()): string {
  if (b.errores.length) throw badRequest(b.errores[0], { errores: b.errores });
  const { ejercicio, periodo } = b.periodo;
  const paginas = [pagina1Borrador303(b), pagina3Borrador303(b)];
  // El borrador solo trae IBAN cuando lleva DID: domiciliación (U), devolución
  // (D) o rectificativa con importe en [111] (Nota 3 del DP303DID).
  if (b.iban) paginas.push(paginaDidBorrador303(b.iban, ejercicio));
  return cabeceraAux('303', ejercicio, periodo, programa) + paginas.join('') + cierreAux('303', ejercicio, periodo);
}

// ---------------------------------------------------------------------------
// Casillas para la pantalla, con el número y la descripción del diseño
// ---------------------------------------------------------------------------

const COLUMNAS: Readonly<Record<string, string>> = {
  'base imponible': 'Base imponible',
  base: 'Base',
  'tipo %': 'Tipo %',
  cuota: 'Cuota',
  // [75] en el diseño de 2027: «... - Cuota soportada [75]» (en 2026, «- Cuota»).
  'cuota soportada': 'Cuota',
};

/** Separa la descripción del diseño en bloque, concepto, columna y fórmula. */
function partesDescripcion(pagina: '01' | '03', c: CampoDr303): Pick<CasillaPantalla303, 'seccion' | 'concepto' | 'columna' | 'formula'> {
  // "Modificación bases y cuotas- Base imponible [14]": al diseño le falta un blanco.
  let texto = c.descripcion.replace(/\s*\[[0-9A-Z]+\]\s*$/, '').replace(/(\S)- /g, '$1 - ');
  let formula: string | undefined;
  const f = /\(\s*((?:\[\d+\][\s+\-]*)+)\)/.exec(texto);
  if (f) {
    formula = f[1].replace(/\s+/g, ' ').trim();
    texto = texto.replace(f[0], ' ');
  }
  const partes = texto.split(' - ').map((p) => p.replace(/\s+/g, ' ').trim()).filter(Boolean);
  let seccion: string;
  let resto: string[];
  if (pagina === '01') {
    // "Liquidación (3) - Regimen General - IVA Devengado - Régimen general - Base imponible"
    seccion = (partes[2] ?? '').replace('IVA Devengado', 'IVA devengado').replace('IVA Deducible', 'IVA deducible');
    resto = partes.slice(3);
  } else {
    seccion = partes[0] ?? '';
    resto = partes.slice(1);
  }
  const ultima = resto[resto.length - 1] ?? '';
  const columna = resto.length > 1 ? COLUMNAS[ultima.toLowerCase()] ?? '' : '';
  const concepto = (columna ? resto.slice(0, -1) : resto).join(' - ');
  return { seccion, concepto, columna, ...(formula ? { formula } : {}) };
}

/**
 * Casillas de las páginas 1 y 3 en el orden del formulario, con su número, la
 * descripción oficial y el importe del borrador (el mismo que va al fichero).
 * Los tipos % fijos del diseño salen como porcentaje.
 */
export function casillasPantalla303(b: Pick<Borrador303, 'casillas' | 'periodo'>): CasillaPantalla303[] {
  const out: CasillaPantalla303[] = [];
  for (const pagina of ['01', '03'] as const) {
    for (const c of paginaDiseno303(pagina, b.periodo.ejercicio).campos) {
      if (!c.casilla) continue;
      const porcentaje = c.constante !== undefined || c.casilla === '65';
      const valor = c.constante !== undefined ? Number(c.constante) / 100 : b.casillas[c.casilla] ?? (c.casilla === '65' ? 100 : 0);
      out.push({
        pagina,
        numero: c.casilla,
        ...partesDescripcion(pagina, c),
        descripcion: c.descripcion,
        valor,
        unidad: porcentaje ? 'porcentaje' : 'eur',
      });
    }
  }
  return out;
}
