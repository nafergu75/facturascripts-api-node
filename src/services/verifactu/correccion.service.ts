/**
 * Registros de correccion de VERI*FACTU (spec verifactu, 7; fase F4; auditoria
 * F5-03): el alta de subsanacion y el registro de anulacion. Cada uno es un
 * registro NUEVO que se encadena detras del ultimo de la empresa en ese
 * entorno, con la misma huella que las altas (cadenaAlta / cadenaAnulacion). El
 * registro corregido no se toca: solo se le apunta el corrector en
 * `corregidoPorId`, que es un campo de envio (inmutabilidadVerifactu).
 *
 * Indicadores (spec 7.1; XSD SuministroInformacion, RechazoPrevioType):
 *  - alta ACEPTADO_CON_ERRORES -> Subsanacion=S, sin RechazoPrevio;
 *  - alta RECHAZADO y la AEAT no tiene ningun alta de la factura -> Subsanacion=S, RechazoPrevio=X;
 *  - alta RECHAZADO pero antes se acepto otra de la misma factura -> Subsanacion=S, RechazoPrevio=S;
 *  - anulacion con el alta RECHAZADO (la AEAT no la tiene) -> SinRegistroPrevio=S;
 *  - anulacion tras otra anulacion RECHAZADO -> RechazoPrevio=S.
 *
 * Mismas reglas que generarRegistroAlta (registro.service): todo con `tx`, una
 * consulta detras de otra, sin red ni descifrado, y sin inserts con clave
 * ajena a Company despues de bloquear la cadena. Se bloquea primero la cadena y
 * despues la factura, el mismo orden que el trabajador de envio.
 *
 * Lo que NO hace (decisiones pendientes, ver CHANGELOG del bloque 6): no hay
 * ruta para anular una factura desde la pantalla (spec 7.4 pide ademas sacar
 * las anuladas de libros, modelos y cobros, revertir el asiento y sellar el
 * PDF), y la subsanacion solo permite cambiar DescripcionOperacion, no el
 * destinatario.
 */
import type { Prisma } from '@prisma/client';
import type { ClienteBD, TransaccionBD } from '../../config/database';
import { conflict, internalError, notFound, unprocessable } from '../../utils/http-errors';
import * as cadena from './cadena';
import type { EntornoVerifactu } from './cadena';
import { ESTADO_ENVIO } from './estadosEnvio';
import { fechaHoraHusoGenRegistro } from './formato';
import { cadenaAlta, cadenaAnulacion, huella } from './huella';
import { exigirEntornoPermitido } from './registro.service';
import { numeroInstalacionDe, sistemaInformatico } from './sistema';
import type { Encadenamiento, RegistroContenido, RegistroContenidoAnulacion } from './tipos';
import { xmlRegistroAlta, xmlRegistroAnulacion } from './xml';

const { ACEPTADO, ACEPTADO_CON_ERRORES, RECHAZADO } = ESTADO_ENVIO;

/** Con respuesta de la AEAT que dice que lo tiene registrado. */
const ACEPTADOS: readonly string[] = [ACEPTADO, ACEPTADO_CON_ERRORES];
const RESPONDIDOS: readonly string[] = [ACEPTADO, ACEPTADO_CON_ERRORES, RECHAZADO];

/** Largo maximo de DescripcionOperacion (XSD: TextMax500Type). */
export const MAX_DESCRIPCION_OPERACION = 500;

export const CODIGO_SIN_REGISTRO = 'VERIFACTU_SIN_REGISTRO';
export const CODIGO_NO_SUBSANABLE = 'VERIFACTU_NO_SUBSANABLE';
export const CODIGO_SIN_RESPUESTA = 'VERIFACTU_SIN_RESPUESTA';
export const CODIGO_YA_CORREGIDO = 'VERIFACTU_YA_CORREGIDO';
export const CODIGO_ANULADA = 'VERIFACTU_FACTURA_ANULADA';

const error409 = (mensaje: string, codigo: string) => conflict(mensaje, { codigo, code: codigo });

/** Lo que se lee de cada registro de la factura para decidir la correccion. */
interface RegistroPrevio {
  id: string;
  entorno: string;
  tipo: string;
  numeroEnCadena: number;
  estadoEnvio: string;
  corregidoPorId: string | null;
  subsanacion: boolean;
  idEmisor: string;
  numSerie: string;
  fechaExpedicion: string;
  tipoFactura: string | null;
  cuotaTotal: string | null;
  importeTotal: string | null;
  contenido: unknown;
}

// ---------- Decisiones (puras) ----------

export interface IndicadoresSubsanacion {
  subsanacion: true;
  rechazoPrevio: 'S' | 'X' | null;
}

/**
 * Indicadores del alta de subsanacion a partir de las altas de la factura
 * (orden de cadena). Lanza 409 si no hay nada que subsanar: sin alta, el
 * ultimo aceptado sin errores, todavia sin respuesta o ya corregido.
 */
export function indicadoresSubsanacion(altas: Array<Pick<RegistroPrevio, 'estadoEnvio' | 'corregidoPorId'>>): IndicadoresSubsanacion {
  const ultima = altas[altas.length - 1];
  if (!ultima) throw error409('Esta factura no tiene registro de VERI*FACTU: no hay nada que subsanar.', CODIGO_SIN_REGISTRO);
  if (ultima.corregidoPorId) throw error409('Este registro ya tiene una corrección en marcha.', CODIGO_YA_CORREGIDO);
  if (!RESPONDIDOS.includes(ultima.estadoEnvio)) {
    throw error409('La AEAT todavía no ha respondido a este registro: espera a su respuesta antes de subsanarlo.', CODIGO_SIN_RESPUESTA);
  }
  if (ultima.estadoEnvio === ACEPTADO) throw error409('La AEAT aceptó este registro sin errores: no hay nada que subsanar.', CODIGO_NO_SUBSANABLE);
  if (ultima.estadoEnvio === ACEPTADO_CON_ERRORES) return { subsanacion: true, rechazoPrevio: null };
  // RECHAZADO: si la AEAT tiene otra alta de la factura, es una subsanacion rechazada (S); si no, alta tras rechazo (X).
  const laTieneLaAeat = altas.slice(0, -1).some((a) => ACEPTADOS.includes(a.estadoEnvio));
  return { subsanacion: true, rechazoPrevio: laTieneLaAeat ? 'S' : 'X' };
}

export interface IndicadoresAnulacion {
  sinRegistroPrevio: boolean;
  rechazoPrevio: 'S' | null;
}

/**
 * Indicadores del registro de anulacion a partir de todos los registros de la
 * factura (orden de cadena). Lanza 409 si no hay alta, si alguna esta sin
 * respuesta o si ya hay una anulacion que no se rechazo.
 */
export function indicadoresAnulacion(registros: Array<Pick<RegistroPrevio, 'tipo' | 'estadoEnvio'>>): IndicadoresAnulacion {
  const altas = registros.filter((r) => r.tipo === 'ALTA');
  const anulaciones = registros.filter((r) => r.tipo === 'ANULACION');
  if (!altas.length) throw error409('Esta factura no tiene registro de VERI*FACTU: no hay nada que anular.', CODIGO_SIN_REGISTRO);
  if (registros.some((r) => !RESPONDIDOS.includes(r.estadoEnvio))) {
    throw error409('La AEAT todavía no ha respondido a algún registro de esta factura: espera a su respuesta antes de anularla.', CODIGO_SIN_RESPUESTA);
  }
  const ultimaAnulacion = anulaciones[anulaciones.length - 1];
  if (ultimaAnulacion && ultimaAnulacion.estadoEnvio !== RECHAZADO) throw error409('Esta factura ya está anulada en VERI*FACTU.', CODIGO_ANULADA);
  return {
    sinRegistroPrevio: !altas.some((a) => ACEPTADOS.includes(a.estadoEnvio)),
    rechazoPrevio: ultimaAnulacion ? 'S' : null,
  };
}

// ---------- Encadenamiento comun ----------

interface Eslabon {
  cabeza: cadena.CabezaCadena;
  encadenamiento: Encadenamiento;
  fechaHoraHuso: string;
  numeroEnCadena: number;
  numeroInstalacion: string;
  multiplesOT: boolean;
}

/** Datos de la empresa que hay que leer ANTES de bloquear la cadena. */
async function prepararEmpresa(tx: TransaccionBD, companyId: string, entorno: EntornoVerifactu, ahora: Date) {
  const config = await tx.verifactuConfig.findUnique({ where: { companyId } });
  if (!config || (config.estado !== 'PRUEBAS' && config.estado !== 'ACTIVO')) {
    throw error409('VERI*FACTU no está en pruebas ni activo en esta empresa: no se puede generar el registro.', 'VERIFACTU_INACTIVO');
  }
  const empresa = await tx.company.findUnique({ where: { id: companyId }, select: { pruebasVerifactuDe: true } });
  exigirEntornoPermitido(entorno, !!empresa?.pruebasVerifactuDe);
  const multiplesOT = (await tx.company.count()) > 1;
  return { numeroInstalacion: config.numeroInstalacion ?? numeroInstalacionDe(companyId, ahora), multiplesOT };
}

/** Bloquea la cadena y prepara el eslabon del registro nuevo (como generarRegistroAlta). */
async function bloquearEslabon(tx: TransaccionBD, companyId: string, entorno: EntornoVerifactu, o: { ahora?: Date }, emp: { numeroInstalacion: string; multiplesOT: boolean }): Promise<Eslabon> {
  const cabeza = await cadena.bloquearCadena(tx, companyId, entorno);
  if (!cabeza || !cabeza.ultimoRegistroId || !cabeza.ultimaHuella || !cabeza.ultimoIdEmisor || !cabeza.ultimoNumSerie || !cabeza.ultimaFechaExpedicion) {
    throw internalError('La cabeza de la cadena de VERI*FACTU está incompleta: no se ha generado el registro. Avisa al administrador.', { codigo: 'VERIFACTU_CADENA_INCOMPLETA' });
  }
  const ahora = o.ahora ?? new Date();
  return {
    cabeza,
    encadenamiento: {
      registroAnterior: { idEmisor: cabeza.ultimoIdEmisor, numSerie: cabeza.ultimoNumSerie, fecha: cabeza.ultimaFechaExpedicion, huella: cabeza.ultimaHuella },
    },
    fechaHoraHuso: fechaHoraHusoGenRegistro(ahora, cabeza.ultimaFechaHoraHuso),
    numeroEnCadena: cabeza.numRegistros + 1,
    ...emp,
  };
}

const SELECT_PREVIO = {
  id: true,
  entorno: true,
  tipo: true,
  numeroEnCadena: true,
  estadoEnvio: true,
  corregidoPorId: true,
  subsanacion: true,
  idEmisor: true,
  numSerie: true,
  fechaExpedicion: true,
  tipoFactura: true,
  cuotaTotal: true,
  importeTotal: true,
  contenido: true,
} as const;

/** Entorno de los registros de la factura (todos en el mismo). */
function entornoDe(registros: Array<{ entorno: string }>): EntornoVerifactu {
  const e = registros[0]?.entorno;
  if (e !== 'PRUEBAS' && e !== 'PRODUCCION') throw internalError('El registro de VERI*FACTU tiene un entorno desconocido.', { codigo: 'VERIFACTU_ENTORNO_DESCONOCIDO' });
  if (registros.some((r) => r.entorno !== e)) throw internalError('Los registros de esta factura están en entornos distintos. Avisa al administrador.', { codigo: 'VERIFACTU_ENTORNOS_MEZCLADOS' });
  return e;
}

/**
 * Lee la factura, bloquea la cadena de su entorno y despues la factura (el
 * update de verifactuEstado la bloquea hasta el commit), y relee sus registros
 * ya con los dos bloqueos: el trabajador de envio tambien bloquea primero la
 * cadena y despues las facturas, asi que no hay interbloqueo con el, y dos
 * correcciones de la misma factura van una detras de otra.
 */
async function bloquearFactura(tx: TransaccionBD, o: { companyId: string; facturaId: string; ahora?: Date }) {
  const f = await tx.incomeInvoice.findFirst({ where: { id: o.facturaId, companyId: o.companyId }, select: { id: true, verifactuEstado: true, estadoDocumento: true } });
  if (!f) throw notFound('Factura no encontrada.');
  const sinRegistro = () => error409('Esta factura no tiene registro de VERI*FACTU.', CODIGO_SIN_REGISTRO);
  if (f.estadoDocumento !== 'FINAL' || f.verifactuEstado == null) throw sinRegistro();
  const entornos = await tx.verifactuRegistro.findMany({ where: { incomeInvoiceId: f.id, companyId: o.companyId }, select: { entorno: true } });
  if (!entornos.length) throw sinRegistro();
  const entorno = entornoDe(entornos);
  const emp = await prepararEmpresa(tx, o.companyId, entorno, o.ahora ?? new Date());
  const eslabon = await bloquearEslabon(tx, o.companyId, entorno, o, emp);
  await tx.incomeInvoice.update({ where: { id: f.id }, data: { verifactuEstado: f.verifactuEstado } });
  const registros: RegistroPrevio[] = await tx.verifactuRegistro.findMany({
    where: { incomeInvoiceId: f.id, companyId: o.companyId },
    orderBy: { numeroEnCadena: 'asc' },
    select: SELECT_PREVIO,
  });
  return { registros, entorno, e: eslabon };
}

// ---------- Subsanacion ----------

export interface OpcionesSubsanacion {
  companyId: string;
  facturaId: string;
  /** Nueva DescripcionOperacion (solo el registro: la factura no cambia). */
  descripcionOperacion?: string | null;
  usuarioId?: string | null;
  ahora?: Date;
}

/**
 * Genera el alta de subsanacion de una factura cuyo ultimo alta la AEAT acepto
 * con errores o rechazo (spec 7.2). Mismos campos de la huella (la factura no
 * cambia: los importes se corrigen con una rectificativa), encadenamiento
 * nuevo, Subsanacion=S y RechazoPrevio segun indicadoresSubsanacion. Lo encola
 * (PENDIENTE) y apunta el corrector en el alta anterior.
 */
export async function generarSubsanacion(tx: TransaccionBD, o: OpcionesSubsanacion) {
  const descripcion = o.descripcionOperacion == null ? null : String(o.descripcionOperacion).trim();
  if (descripcion !== null && (descripcion.length === 0 || Array.from(descripcion).length > MAX_DESCRIPCION_OPERACION)) {
    throw unprocessable(`La descripción de la operación tiene que tener entre 1 y ${MAX_DESCRIPCION_OPERACION} caracteres.`, { codigo: 'VERIFACTU_DESCRIPCION' });
  }
  const { registros, entorno, e } = await bloquearFactura(tx, o);
  if (registros.some((r) => r.tipo === 'ANULACION' && r.estadoEnvio !== RECHAZADO)) throw error409('Esta factura está anulada en VERI*FACTU: no se puede subsanar.', CODIGO_ANULADA);
  const altas = registros.filter((r) => r.tipo === 'ALTA');
  const ind = indicadoresSubsanacion(altas);
  const anterior = altas[altas.length - 1];
  if (!anterior.tipoFactura || anterior.cuotaTotal === null || anterior.importeTotal === null) {
    throw internalError('Al registro de alta le faltan el tipo de factura o los importes.', { codigo: 'VERIFACTU_ALTA_INCOMPLETA' });
  }
  const previo = anterior.contenido as RegistroContenido;
  if (!previo || previo.version !== 1) throw internalError('El contenido del registro de alta tiene una versión desconocida.', { codigo: 'VERIFACTU_CONTENIDO' });
  const contenido: RegistroContenido = {
    ...previo,
    ...(descripcion !== null ? { descripcionOperacion: descripcion } : {}),
    encadenamiento: e.encadenamiento,
    sistemaInformatico: sistemaInformatico({ numeroInstalacion: e.numeroInstalacion, multiplesOT: e.multiplesOT }),
  };
  const columnas = {
    idEmisor: anterior.idEmisor,
    numSerie: anterior.numSerie,
    fechaExpedicion: anterior.fechaExpedicion,
    tipoFactura: anterior.tipoFactura,
    cuotaTotal: anterior.cuotaTotal,
    importeTotal: anterior.importeTotal,
    fechaHoraHuso: e.fechaHoraHuso,
  };
  const h = huella(
    cadenaAlta({
      idEmisor: columnas.idEmisor,
      numSerie: columnas.numSerie,
      fecha: columnas.fechaExpedicion,
      tipoFactura: columnas.tipoFactura,
      cuotaTotal: columnas.cuotaTotal,
      importeTotal: columnas.importeTotal,
      huellaAnterior: e.cabeza.ultimaHuella ?? '',
      fechaHoraHuso: e.fechaHoraHuso,
    }),
  );
  const xml = xmlRegistroAlta({ ...columnas, huella: h, subsanacion: true, rechazoPrevio: ind.rechazoPrevio }, contenido);
  const registro = await tx.verifactuRegistro.create({
    data: {
      companyId: o.companyId,
      entorno,
      incomeInvoiceId: o.facturaId,
      numeroEnCadena: e.numeroEnCadena,
      registroAnteriorId: e.cabeza.ultimoRegistroId,
      tipo: 'ALTA',
      subsanacion: true,
      rechazoPrevio: ind.rechazoPrevio,
      ...columnas,
      huellaAnterior: e.cabeza.ultimaHuella,
      huella: h,
      contenido: contenido as unknown as Prisma.InputJsonValue,
      xml,
      generadoPor: o.usuarioId ?? null,
    },
  });
  await cadena.avanzarCadena(tx, e.cabeza.id, { id: registro.id, numeroEnCadena: e.numeroEnCadena, ...columnas, huella: h });
  await tx.verifactuRegistro.update({ where: { id: anterior.id }, data: { corregidoPorId: registro.id } });
  await tx.incomeInvoice.update({ where: { id: o.facturaId }, data: { verifactuEstado: 'PENDIENTE' } });
  return registro;
}

// ---------- Anulacion ----------

export interface OpcionesAnulacion {
  companyId: string;
  facturaId: string;
  usuarioId?: string | null;
  ahora?: Date;
}

/**
 * Genera el registro de anulacion encadenado de una factura (spec 7.4, pasos 1
 * y 2): IDFactura del alta, SinRegistroPrevio=S si la AEAT no tiene ningun alta
 * de la factura, RechazoPrevio=S si se rechazo una anulacion anterior. Lo
 * encola (PENDIENTE) y apunta el corrector en el ultimo registro de la factura.
 *
 * No marca la factura como anulada (anuladaEn): eso va con la ruta de
 * anulacion, que esta pendiente de decidir (ver cabecera).
 */
export async function generarAnulacion(tx: TransaccionBD, o: OpcionesAnulacion) {
  const { registros, entorno, e } = await bloquearFactura(tx, o);
  const ind = indicadoresAnulacion(registros);
  const alta = registros.filter((r) => r.tipo === 'ALTA')[0];
  const ultimo = registros[registros.length - 1];

  const contenido: RegistroContenidoAnulacion = {
    version: 1,
    idVersion: '1.0',
    tipoHuella: '01',
    refExterna: o.facturaId,
    encadenamiento: e.encadenamiento,
    sistemaInformatico: sistemaInformatico({ numeroInstalacion: e.numeroInstalacion, multiplesOT: e.multiplesOT }),
  };
  const columnas = { idEmisor: alta.idEmisor, numSerie: alta.numSerie, fechaExpedicion: alta.fechaExpedicion, fechaHoraHuso: e.fechaHoraHuso };
  const h = huella(
    cadenaAnulacion({ idEmisor: columnas.idEmisor, numSerie: columnas.numSerie, fecha: columnas.fechaExpedicion, huellaAnterior: e.cabeza.ultimaHuella ?? '', fechaHoraHuso: e.fechaHoraHuso }),
  );
  const xml = xmlRegistroAnulacion({ ...columnas, huella: h, sinRegistroPrevio: ind.sinRegistroPrevio, rechazoPrevio: ind.rechazoPrevio }, contenido);
  const registro = await tx.verifactuRegistro.create({
    data: {
      companyId: o.companyId,
      entorno,
      incomeInvoiceId: o.facturaId,
      numeroEnCadena: e.numeroEnCadena,
      registroAnteriorId: e.cabeza.ultimoRegistroId,
      tipo: 'ANULACION',
      sinRegistroPrevio: ind.sinRegistroPrevio,
      rechazoPrevio: ind.rechazoPrevio,
      ...columnas,
      huellaAnterior: e.cabeza.ultimaHuella,
      huella: h,
      contenido: contenido as unknown as Prisma.InputJsonValue,
      xml,
      generadoPor: o.usuarioId ?? null,
    },
  });
  await cadena.avanzarCadena(tx, e.cabeza.id, { id: registro.id, numeroEnCadena: e.numeroEnCadena, ...columnas, huella: h });
  if (!ultimo.corregidoPorId) await tx.verifactuRegistro.update({ where: { id: ultimo.id }, data: { corregidoPorId: registro.id } });
  return registro;
}

// ---------- Lectura para la pantalla ----------

/** Registros de una factura para la ficha (sin XML ni contenido) y si se puede subsanar. */
export async function registrosParaPantalla(db: ClienteBD, companyId: string, facturaId: string) {
  const registros = await db.verifactuRegistro.findMany({
    where: { incomeInvoiceId: facturaId, companyId },
    orderBy: { numeroEnCadena: 'asc' },
    select: {
      id: true,
      entorno: true,
      tipo: true,
      numeroEnCadena: true,
      subsanacion: true,
      rechazoPrevio: true,
      sinRegistroPrevio: true,
      estadoEnvio: true,
      codigoError: true,
      descripcionError: true,
      corregidoPorId: true,
      createdAt: true,
      enviadoEn: true,
      respondidoEn: true,
    },
  });
  const altas = registros.filter((r) => r.tipo === 'ALTA');
  const anulada = registros.some((r) => r.tipo === 'ANULACION' && r.estadoEnvio !== RECHAZADO);
  let subsanable = false;
  if (!anulada && altas.length) {
    try {
      indicadoresSubsanacion(altas);
      subsanable = true;
    } catch {
      subsanable = false;
    }
  }
  return { registros, subsanable };
}
