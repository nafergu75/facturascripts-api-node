import { esClaveRepetida, esConflictoEscritura } from '../utils/reintento';
import { prisma, type ClienteBD, type TransaccionBD } from '../config/database';
import { badRequest, conflict, HttpError } from '../utils/http-errors';
import { registrarAuditoriaEnTransaccion } from './auditoria.service';
import { EstadoPeriodo, PeriodoContable } from '../domain/periodos.model';
import { FILTRO_ASIENTOS_CIERRE } from '../domain/asientosCierre';
import {
  enlaceCierre,
  ENLACE_CONFIG_EJERCICIOS,
  estadoEfectivoEjercicio,
  reaperturaDelAnio,
  type EstadoEfectivoEjercicio,
} from './fiscalYears.service';

/**
 * Periodos contables PERSISTIDOS en Prisma (tabla Periodo). Sin almacen en
 * memoria (CAL-14): sin BD, falla como el resto de la API.
 */

/**
 * Cliente con el que se consulta: el compartido o el de la transaccion en
 * curso. Las comprobaciones que se hacen dentro de una transaccion tienen que
 * ir con su `tx`: en produccion el pool tiene una sola conexion y la tiene la
 * transaccion (ver config/guardaTransaccion).
 */
type Db = ClienteBD | TransaccionBD;

type PeriodoDb = { id: string; companyId: string; ejercicio: number; mes: number; estado: string; fechaApertura: string | null; fechaCierre: string | null };
const aDom = (p: PeriodoDb): PeriodoContable => ({
  id: p.id,
  companyId: p.companyId,
  ejercicio: p.ejercicio,
  mes: p.mes,
  estado: p.estado as EstadoPeriodo,
  fechaApertura: p.fechaApertura ?? '',
  fechaCierre: p.fechaCierre ?? undefined,
});

/**
 * Lista los 12 periodos del ejercicio, creandolos abiertos si no existen. Los
 * que faltan se crean de una vez con skipDuplicates: dos peticiones a la vez
 * (la pantalla pide los periodos y el cierre tambien) ya no chocan con el unico
 * (empresa, ejercicio, mes) y no dan un 500.
 */
export async function listarPeriodos(companyId: string, ejercicio: number): Promise<PeriodoContable[]> {
  let existentes = await prisma.periodo.findMany({ where: { companyId, ejercicio } });
  // MySQL 8 y TiDB pueden abortar uno de los INSERT simultaneos con un
  // conflicto de escritura o un interbloqueo (P2034) aunque lleve
  // skipDuplicates: se vuelve a leer y, si aun faltan meses, se reintenta.
  for (let intento = 0; existentes.length < 12; intento++) {
    const hay = new Set(existentes.map((p) => p.mes));
    const fechaApertura = new Date().toISOString();
    const faltan = Array.from({ length: 12 }, (_, i) => i + 1).filter((mes) => !hay.has(mes));
    try {
      await prisma.periodo.createMany({
        data: faltan.map((mes) => ({ companyId, ejercicio, mes, estado: 'abierto', fechaApertura })),
        skipDuplicates: true,
      });
    } catch (e) {
      const conflicto = esConflictoEscritura(e) || esClaveRepetida(e);
      if (!conflicto || intento >= 3) throw e;
      await new Promise((r) => setTimeout(r, 20 + Math.floor(Math.random() * 60)));
    }
    existentes = await prisma.periodo.findMany({ where: { companyId, ejercicio } });
  }
  const porMes = new Map(existentes.map((p) => [p.mes, p]));
  const out: PeriodoContable[] = [];
  for (let mes = 1; mes <= 12; mes++) {
    const p = porMes.get(mes);
    if (p) out.push(aDom(p));
  }
  return out;
}

export async function cambiarEstadoPeriodo(
  companyId: string,
  ejercicio: number,
  mes: number,
  nuevoEstado: EstadoPeriodo,
): Promise<PeriodoContable> {
  await listarPeriodos(companyId, ejercicio); // asegura que existen
  const fechaCierre = nuevoEstado === 'cerrado' ? new Date().toISOString() : undefined;
  const p = await prisma.periodo.update({
    where: { companyId_ejercicio_mes: { companyId, ejercicio, mes } },
    data: { estado: nuevoEstado, ...(fechaCierre ? { fechaCierre } : {}) },
  });
  return aDom(p);
}

/**
 * Estado del periodo correspondiente a una fecha (yyyy-mm-dd). Con la BD, lee
 * solo la fila de ese mes y no crea nada (puede ir dentro de una transaccion,
 * con su `db`): un mes sin fila esta abierto, que es como lo crearia
 * listarPeriodos.
 */
export async function estadoPeriodoEnFecha(companyId: string, fecha: string, db: Db = prisma): Promise<EstadoPeriodo | null> {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(fecha);
  if (!m) return null;
  const ejercicio = Number(m[1]);
  const mes = Number(m[2]);
  if (mes < 1 || mes > 12) return null;
  const p = await db.periodo.findUnique({ where: { companyId_ejercicio_mes: { companyId, ejercicio, mes } }, select: { estado: true } });
  return (p?.estado as EstadoPeriodo | undefined) ?? 'abierto';
}

const ddmmaaaa = (f: string) => `${f.slice(8, 10)}/${f.slice(5, 7)}/${f.slice(0, 4)}`;
/** Al emitir, el error señala el campo de la fecha de emision (campoDelError en la pantalla). */
const campoFecha = (accion: string) => (accion.startsWith('emitir') ? { campo: 'fechaEmision' } : {});

/**
 * Una factura recibida lleva la fecha que puso el proveedor: no se cambia para
 * esquivar un mes bloqueado. Por eso, al contabilizarla, el mensaje no dice
 * «usa otra fecha».
 */
const esFacturaRecibida = (accion: string) => accion.includes('factura de gasto');
const NO_CAMBIES_LA_FECHA = 'No cambies la fecha de la factura: es la que puso el proveedor.';

// ---------------------------------------------------------------------------
// Ejercicio llevado por la gestoria (Traer la contabilidad de 2026)
// ---------------------------------------------------------------------------

/** Pantalla donde se trae la contabilidad del año anterior. */
export const ENLACE_ARRANQUE = '/dashboard/contabilidad/arranque';

const anioDe = (fecha: string | Date): number | null => {
  if (fecha instanceof Date) return Number.isNaN(fecha.getTime()) ? null : fecha.getUTCFullYear();
  const m = /^(\d{4})-\d{2}-\d{2}/.exec(String(fecha));
  return m ? Number(m[1]) : null;
};

/**
 * true si la contabilidad de ese año la llevo la gestoria fuera de la app
 * (FiscalYear.llevanza = EXTERNA): en la app es solo de lectura.
 */
export async function llevanzaExterna(companyId: string, ejercicio: number, db: Db = prisma): Promise<boolean> {
  if (typeof (db as { fiscalYear?: { findFirst?: unknown } }).fiscalYear?.findFirst !== 'function') return false;
  const fy = await db.fiscalYear.findFirst({ where: { companyId, label: String(ejercicio) }, select: { llevanza: true } });
  return fy?.llevanza === 'EXTERNA';
}

/** Texto para quien intenta apuntar algo en un año llevado por la gestoria. */
export const textoLlevanzaExterna = (anio: number) =>
  `${anio} lo lleva tu gestoría: en la app no se puede apuntar nada con fecha de ${anio}. Usa una fecha de ${anio + 1}.`;

/**
 * Guarda comun de todos los asientos: ninguno con fecha de un año llevado por
 * la gestoria (409). Solo la propia carga graba alli el diario historico, sin
 * pasar por aqui. Va tambien en los sitios que crean asientos sin llamar a
 * comprobarFechaAbierta (red de seguridad).
 */
export async function exigirFechaContabilizable(companyId: string, fecha: string | Date, db: Db = prisma): Promise<void> {
  const anio = anioDe(fecha);
  if (anio === null || !(await llevanzaExterna(companyId, anio, db))) return;
  throw conflict(textoLlevanzaExterna(anio), { motivo: 'llevanza_externa', enlace: ENLACE_ARRANQUE });
}

/** Por que no se puede apuntar nada en una fecha y como se sale de ahi. */
export interface PeriodoNoAbierto {
  motivo: 'periodo_bloqueado' | 'periodo_cerrado' | 'ejercicio_cerrado' | 'llevanza_externa';
  /** «el mes 03/2026 está bloqueado» o «el ejercicio 2024 está cerrado». */
  situacion: string;
  /**
   * Que hacer con una factura recibida que ya cuenta en ese periodo (una
   * anterior sin contabilizar): desbloquear el mes, deshacer el cierre o
   * reabrir el ejercicio. Nunca cambiarle la fecha: mientras el periodo siga
   * asi, tampoco se puede modificar ni anular (expense-invoices.service).
   */
  queHacer: string;
  enlace: string;
}

/**
 * null si la fecha cae en un mes abierto de un ejercicio abierto. Si no, por
 * que (mes bloqueado o cerrado, ejercicio cerrado) y que hacer.
 */
export async function periodoNoAbierto(companyId: string, fecha: string, db: Db = prisma): Promise<PeriodoNoAbierto | null> {
  const anio = anioDe(fecha);
  if (anio !== null && (await llevanzaExterna(companyId, anio, db))) {
    return {
      motivo: 'llevanza_externa',
      situacion: `${anio} lo lleva tu gestoría`,
      queHacer: `En la app no se puede apuntar nada con fecha de ${anio}: lo que no esté en el balance que te dio la gestoría va en ${anio + 1}.`,
      enlace: ENLACE_ARRANQUE,
    };
  }
  const estado = await estadoPeriodoEnFecha(companyId, fecha, db);
  const mes = `${fecha.slice(5, 7)}/${fecha.slice(0, 4)}`;
  const ejercicio = Number(fecha.slice(0, 4));
  const deshacerCierre =
    'Esta factura cuenta en ese periodo: para contabilizarla o corregirla hay que deshacer antes el cierre en Contabilidad > Cierre y traspaso de saldos. Consúltalo antes con tu asesor.';
  // El ejercicio antes que el mes (B8-X-01, como la rama general desde B7-E1-O1): el cierre
  // bloquea sus meses y con el ejercicio cerrado no se desbloquean (409). Decir «desbloquéalo»
  // mandaba a una pantalla que no deja; lo que toca es deshacer el cierre o reabrir el ejercicio.
  const estadoEj = await estadoCierreAnio(companyId, ejercicio, db);
  if (estadoEj !== 'ABIERTO') {
    const sinAsientos = estadoEj === 'CERRADO_SIN_ASIENTOS';
    return {
      motivo: 'ejercicio_cerrado',
      situacion: `el ejercicio ${ejercicio} está cerrado`,
      queHacer: sinAsientos ? await textoReabrir(companyId, ejercicio, db) : deshacerCierre,
      enlace: sinAsientos ? ENLACE_CONFIG_EJERCICIOS : enlaceCierre(ejercicio),
    };
  }
  if (estado === 'bloqueado') {
    return {
      motivo: 'periodo_bloqueado',
      situacion: `el mes ${mes} está bloqueado`,
      queHacer:
        'Esta factura cuenta en ese mes: para contabilizarla o corregirla (también la fecha en que la recibiste, en «¿La recibiste más tarde?»), desbloquéalo antes en Configuración > Ejercicios y periodos y vuelve a bloquearlo después. Si ya presentaste el modelo de ese periodo, consúltalo antes con tu asesor.',
      enlace: ENLACE_CONFIG_EJERCICIOS,
    };
  }
  if (estado === 'cerrado') {
    return { motivo: 'periodo_cerrado', situacion: `el mes ${mes} está cerrado`, queHacer: deshacerCierre, enlace: enlaceCierre(ejercicio) };
  }
  return null;
}

/**
 * No se apunta nada en un periodo cerrado o bloqueado, ni en un ejercicio
 * cerrado (con asientos de regularizacion/cierre o marcado como cerrado).
 *
 * `accion` (p. ej. 'emitir la factura') da un mensaje pensado para quien emite
 * o contabiliza una factura; sin ella, el mensaje general de los asientos.
 * Vive aqui (y no en cobrosPagos) para que el motor contable y las facturas la
 * usen sin importarse en circulo; cobrosPagos la reexporta.
 *
 * `db`: dentro de una transaccion, su `tx` (con el cliente global se quedaria
 * esperando conexion: ver config/guardaTransaccion).
 */
export async function comprobarFechaAbierta(companyId: string, fecha: string, accion?: string, db: Db = prisma): Promise<void> {
  // Antes que el mes: un año llevado por la gestoria es de solo lectura aunque sus meses esten abiertos.
  await exigirFechaContabilizable(companyId, fecha, db);
  if (accion && esFacturaRecibida(accion)) {
    // Contabilizar una factura anterior: ya cuenta en ese periodo, asi que no
    // se puede modificar ni anular mientras siga asi (no se manda a hacerlo).
    const p = await periodoNoAbierto(companyId, fecha, db);
    if (!p) return;
    // Un ejercicio cerrado sin asientos se reabre (textoReabrir): ahi no hace falta el aviso de la fecha.
    const sinAsientos = p.motivo === 'ejercicio_cerrado' && p.enlace === ENLACE_CONFIG_EJERCICIOS;
    const noCambies = sinAsientos ? '' : `${NO_CAMBIES_LA_FECHA} `;
    throw badRequest(`No se puede ${accion} con fecha ${ddmmaaaa(fecha)}: ${p.situacion}. ${noCambies}${p.queHacer}`, {
      motivo: p.motivo,
      enlace: p.enlace,
    });
  }
  // El ejercicio antes que el mes (B7-E1-O1): el cierre bloquea sus meses, y con el ejercicio
  // cerrado esos meses no se desbloquean. Decir «desbloquea ese mes» mandaba a una pantalla que
  // responde 409; lo que hay que hacer es deshacer el cierre.
  const ejercicio = Number(fecha.slice(0, 4));
  const estadoEj = await estadoCierreAnio(companyId, ejercicio, db);
  if (estadoEj !== 'ABIERTO') {
    if (accion) {
      const queHacer =
        estadoEj === 'CERRADO_SIN_ASIENTOS'
          ? await textoReabrir(companyId, ejercicio, db)
          : 'Usa otra fecha o, si de verdad tiene que ir en ese año, deshaz antes el cierre en Contabilidad > Cierre y traspaso de saldos.';
      throw badRequest(`No se puede ${accion} con fecha ${ddmmaaaa(fecha)}: el ejercicio ${ejercicio} está cerrado. ${queHacer}`, {
        ...campoFecha(accion),
        motivo: 'ejercicio_cerrado',
        enlace: estadoEj === 'CERRADO_SIN_ASIENTOS' ? ENLACE_CONFIG_EJERCICIOS : enlaceCierre(ejercicio),
      });
    }
    throw badRequest(`El ejercicio ${ejercicio} está cerrado: no se pueden añadir asientos con esa fecha.`);
  }
  const estado = await estadoPeriodoEnFecha(companyId, fecha, db);
  const mes = `${fecha.slice(5, 7)}/${fecha.slice(0, 4)}`;
  if (estado === 'cerrado' || estado === 'bloqueado') {
    if (accion) {
      throw badRequest(
        `No se puede ${accion} con fecha ${ddmmaaaa(fecha)}: el mes ${mes} está ${estado}. ` +
          (estado === 'bloqueado'
            ? 'Usa otra fecha o desbloquea ese mes en Configuración > Ejercicios y periodos.'
            : 'Usa otra fecha: ese mes ya se cerró.'),
        { ...campoFecha(accion), motivo: `periodo_${estado}` },
      );
    }
    throw badRequest(`El periodo de ${mes} está ${estado}: no se pueden añadir asientos con esa fecha.`);
  }
}

/** Año y mes de una fecha yyyy-mm-dd, o null si no lo es. */
function anioYMes(fecha: string): { ejercicio: number; mes: number } | null {
  const m = /^(\d{4})-(\d{2})-\d{2}/.exec(fecha);
  const mes = m ? Number(m[2]) : 0;
  return m && mes >= 1 && mes <= 12 ? { ejercicio: Number(m[1]), mes } : null;
}

/** Crea, si falta, la fila del mes (abierta, como la crean el cierre y listarPeriodos). */
async function crearFilaDelMes(db: Db, companyId: string, ejercicio: number, mes: number): Promise<void> {
  await db.periodo.createMany({ data: [{ companyId, ejercicio, mes, estado: 'abierto', fechaApertura: new Date().toISOString() }], skipDuplicates: true });
}

/**
 * Antes de abrir la transaccion que graba un asiento en firme: deja creada la fila del mes de
 * su fecha, que es la que bloquearYComprobarFechaAbierta bloquea dentro. Sin fila no hay nada
 * que bloquear, y crearla dentro serian mas viajes a la base con la transaccion abierta. Va
 * despues de comprobarFechaAbierta: en una fecha que no admite apuntes no se crea nada.
 *
 * La fila del EJERCICIO no se crea aqui (B9-2-02-R1): un ejercicio que nadie abrio adelanta
 * el «inicio en la app» deducido al 1 de enero (utils/anios primerDiaConDatos), sale en los
 * desplegables de año y puede pisar a otro de distinto nombre que ya cubre ese año. Un mes sin
 * fila ya cuenta como abierto, asi que crearla no cambia nada.
 */
export async function prepararBloqueoFecha(companyId: string, fecha: string): Promise<void> {
  const f = anioYMes(fecha);
  if (!f) return;
  const periodo = await prisma.periodo.findUnique({ where: { companyId_ejercicio_mes: { companyId, ejercicio: f.ejercicio, mes: f.mes } }, select: { id: true } });
  if (!periodo) await crearFilaDelMes(prisma, companyId, f.ejercicio, f.mes);
}

/**
 * La comprobacion de la fecha DENTRO de la transaccion que va a grabar el asiento, con el
 * ejercicio y el mes bloqueados (B9-2-02, B9-2-01-R1). La de antes de la transaccion
 * (comprobarFechaAbierta) no basta: entre ella y el INSERT pueden cerrar el ejercicio o
 * bloquear el mes, y el asiento quedaria confirmado en un periodo que ya no admite apuntes.
 *
 *  - Bloquea la fila del ejercicio SI EXISTE (la misma que bloquean el cierre y «Deshacer
 *    cierre»): o este asiento se confirma antes de que el cierre lea el diario, o espera al
 *    cierre y lo ve. Si no existe no se crea (B9-2-02-R1, ver prepararBloqueoFecha): cerrar o
 *    pasar el año a la gestoria exige que esa fila exista, y el cierre bloquea antes los meses.
 *  - Bloquea la fila del mes: bloquearlo a mano es un UPDATE de esa fila, que o ya esta
 *    confirmado (y se ve aqui) o espera a que esta transaccion termine. El cierre del ejercicio
 *    bloquea cada mes abierto antes de abrir su transaccion, asi que tambien espera aqui.
 *  - Se decide con lo que devuelven esas dos lecturas con bloqueo: son las unicas que ven lo
 *    ultimo confirmado. Tras esperar un bloqueo, las lecturas normales de la transaccion pueden
 *    seguir viendo la foto de su inicio (TiDB la toma en el BEGIN).
 *
 * Son dos sentencias si todo sigue abierto (la fila del mes la deja creada prepararBloqueoFecha).
 * Va lo primero de la transaccion, antes de bloquear facturas o cuentas: el mismo orden en
 * todos los caminos, para que los bloqueos no se crucen.
 */
export async function bloquearYComprobarFechaAbierta(tx: TransaccionBD, companyId: string, fecha: string, accion?: string): Promise<void> {
  const f = anioYMes(fecha);
  if (!f) return comprobarFechaAbierta(companyId, fecha, accion, tx);
  const { ejercicio, mes } = f;
  const label = String(ejercicio);
  const leerEjercicio = () =>
    tx.$queryRaw<Array<{ estado: string; llevanza: string }>>`SELECT estado, llevanza FROM FiscalYear WHERE companyId = ${companyId} AND label = ${label} FOR UPDATE`;
  const leerMes = () =>
    tx.$queryRaw<Array<{ estado: string }>>`SELECT estado FROM Periodo WHERE companyId = ${companyId} AND ejercicio = ${ejercicio} AND mes = ${mes} FOR UPDATE`;
  // Sin fila de ejercicio no hay nada que bloquear, y no se crea (B9-2-02-R1).
  const fy = await leerEjercicio();
  let periodo = await leerMes();
  if (!periodo.length) {
    // No paso por prepararBloqueoFecha (o borraron la fila): se crea aqui y se bloquea.
    await crearFilaDelMes(tx, companyId, ejercicio, mes);
    periodo = await leerMes();
  }
  const estadoMes = periodo[0]?.estado ?? 'abierto';
  const ejercicioAbierto = !fy.length || (fy[0].estado !== 'CLOSED' && fy[0].llevanza !== 'EXTERNA');
  if (ejercicioAbierto && estadoMes === 'abierto') return;
  // Ya no admite apuntes: el error, con sus textos de siempre (año de la gestoria, ejercicio
  // cerrado, mes bloqueado o cerrado).
  await comprobarFechaAbierta(companyId, fecha, accion, tx);
  // Solo llega aqui si la lectura normal no ve todavia lo que las lecturas con bloqueo si.
  const queNo = accion ? `No se puede ${accion} con fecha ${ddmmaaaa(fecha)}: ` : 'No se pueden añadir asientos con esa fecha: ';
  if (!ejercicioAbierto) {
    throw badRequest(`${queNo}el ejercicio ${ejercicio} está cerrado.`, { motivo: 'ejercicio_cerrado', enlace: enlaceCierre(ejercicio) });
  }
  throw badRequest(`${queNo}el mes ${String(mes).padStart(2, '0')}/${ejercicio} está ${estadoMes}.`, { motivo: `periodo_${estadoMes}` });
}

/**
 * true si se puede apuntar en esa fecha; false si no (mes cerrado o bloqueado,
 * ejercicio cerrado, año llevado por la gestoria): los motivos de
 * comprobarFechaAbierta, que son HttpError.
 *
 * Un fallo de la base de datos (sin conexion, tiempo agotado...) NO es «periodo
 * no abierto»: se relanza. Si no, un corte pasajero cambiaria el resultado
 * contable: al anular, contraasiento con otra fecha en vez de dejar el asiento
 * en REVERSED, o pedir una fecha sin motivo.
 *
 * `db`: dentro de una transaccion, su `tx`.
 */
export async function fechaAbierta(companyId: string, fecha: string, db: Db = prisma): Promise<boolean> {
  try {
    await comprobarFechaAbierta(companyId, fecha, undefined, db);
    return true;
  } catch (e) {
    if (e instanceof HttpError) return false;
    throw e;
  }
}

/** Que hacer con un ejercicio cerrado sin asientos de cierre (Configuracion, no Cierre y traspaso). */
async function textoReabrir(companyId: string, ejercicio: number, db: Db = prisma): Promise<string> {
  const { motivo } = await reaperturaDelAnio(companyId, ejercicio, db);
  return motivo
    ? `Se marcó como cerrado sin hacer la regularización ni el cierre. ${motivo}`
    : 'Se marcó como cerrado sin hacer la regularización ni el cierre: el administrador de la empresa puede reabrirlo en Configuración > Ejercicios y periodos.';
}

/**
 * Estado del ejercicio de ese año: CERRADO si tiene asientos de regularizacion
 * o cierre (domain/asientosCierre, tambien los de cierres anteriores);
 * CERRADO_SIN_ASIENTOS si esta marcado como cerrado sin ellos; si no, ABIERTO.
 */
export async function estadoCierreAnio(companyId: string, ejercicio: number, db: Db = prisma): Promise<EstadoEfectivoEjercicio> {
  // Sin alguna de esas tablas (tests con prisma simulado) se mira solo la que hay.
  const hay = (t: unknown) => typeof (t as { findFirst?: unknown } | undefined)?.findFirst === 'function';
  const p = db as unknown as { fiscalYear?: unknown; journalEntry?: unknown };
  const [fy, cierre] = await Promise.all([
    hay(p.fiscalYear) ? db.fiscalYear.findFirst({ where: { companyId, label: String(ejercicio) }, select: { estado: true } }) : null,
    hay(p.journalEntry)
      ? db.journalEntry.findFirst({
          where: {
            companyId,
            estado: 'POSTED',
            ...FILTRO_ASIENTOS_CIERRE,
            fecha: { gte: new Date(Date.UTC(ejercicio, 0, 1)), lt: new Date(Date.UTC(ejercicio + 1, 0, 1)) },
          },
          select: { id: true },
        })
      : null,
  ]);
  return estadoEfectivoEjercicio(fy?.estado ?? 'OPEN', !!cierre);
}

/**
 * ¿Esta cerrado el ejercicio? Si tiene asientos de regularizacion o cierre, o
 * si esta marcado como cerrado (CLOSED), aunque no los tenga.
 */
export async function ejercicioCerrado(companyId: string, ejercicio: number, db: Db = prisma): Promise<boolean> {
  return (await estadoCierreAnio(companyId, ejercicio, db)) !== 'ABIERTO';
}

/** Modelos que se miran al desbloquear un mes: si estan presentados, hay que confirmar. */
const MODELOS_AVISO_DESBLOQUEO = ['303', '111'];

/**
 * 303 y 111 ya presentados que cubren el mes (el del propio mes o el de su
 * trimestre), p. ej. ['303 2T', '111 05']. Desbloquear el mes deja cambiar
 * facturas o asientos ya declarados.
 */
export async function modelosPresentadosDelMes(companyId: string, ejercicio: number, mes: number): Promise<string[]> {
  if (typeof (prisma as { modeloImpuesto?: { findMany?: unknown } }).modeloImpuesto?.findMany !== 'function') return [];
  const periodos = [String(mes).padStart(2, '0'), `${Math.ceil(mes / 3)}T`];
  const filas = await prisma.modeloImpuesto.findMany({
    where: { companyId, ejercicio, estado: 'presentado', codigo: { in: MODELOS_AVISO_DESBLOQUEO }, periodo: { in: periodos } },
    select: { codigo: true, periodo: true },
    orderBy: [{ codigo: 'asc' }, { periodo: 'asc' }],
  });
  return filas.map((f) => `${f.codigo} ${f.periodo}`);
}

/** Lo que se puede hacer a mano con un mes desde Configuracion. */
export type EstadoMesManual = 'abierto' | 'bloqueado';

export interface ResultadoCambioMes extends PeriodoContable {
  /** Al desbloquear con confirmacion un mes con modelos presentados. */
  aviso?: 'modelo_presentado';
  modelosPresentados?: string[];
}

/**
 * Bloquea o desbloquea un mes (Configuracion > Ejercicios y periodos).
 *  - Un mes 'cerrado' lo puso el cierre del ejercicio: no se cambia a mano (409).
 *  - Un mes de un ejercicio cerrado no se desbloquea (409): primero se deshace el cierre.
 *  - Si el 303 o el 111 del mes o de su trimestre estan presentados, desbloquear
 *    pide confirmacion: sin `confirmar`, 409 con details.aviso='modelo_presentado';
 *    con ella, se desbloquea y la respuesta lleva el aviso.
 */
export async function cambiarBloqueoMes(
  companyId: string,
  ejercicio: number,
  mes: number,
  estado: EstadoMesManual,
  opciones: { confirmar?: boolean; userId?: string } = {},
): Promise<ResultadoCambioMes> {
  const periodos = await listarPeriodos(companyId, ejercicio);
  const actual = periodos.find((p) => p.mes === mes);
  const nombreMes = `${String(mes).padStart(2, '0')}/${ejercicio}`;
  if (actual?.estado === 'cerrado') {
    throw conflict(
      `El mes ${nombreMes} lo cerró el cierre del ejercicio y no se cambia a mano. Si hay que corregir algo, deshaz el cierre en Contabilidad > Cierre y traspaso de saldos.`,
      { campo: 'estado', motivo: 'periodo_cerrado' },
    );
  }
  if (estado === 'abierto' && actual?.estado !== 'abierto') {
    const estadoEj = await estadoCierreAnio(companyId, ejercicio);
    if (estadoEj === 'CERRADO_SIN_ASIENTOS') {
      throw conflict(`El ejercicio ${ejercicio} está cerrado: sus meses no se desbloquean. ${await textoReabrir(companyId, ejercicio)}`, {
        campo: 'estado',
        motivo: 'ejercicio_cerrado',
        enlace: ENLACE_CONFIG_EJERCICIOS,
      });
    }
    if (estadoEj === 'CERRADO') {
      throw conflict(
        `El ejercicio ${ejercicio} está cerrado: sus meses no se desbloquean. Si hay que corregir algo, deshaz antes el cierre en Contabilidad > Cierre y traspaso de saldos.`,
        { campo: 'estado', motivo: 'ejercicio_cerrado', enlace: enlaceCierre(ejercicio) },
      );
    }
    const presentados = await modelosPresentadosDelMes(companyId, ejercicio, mes);
    if (presentados.length && !opciones.confirmar) {
      throw conflict(
        `Ya está presentado el modelo ${presentados.join(' y el ')}, que incluye el mes ${nombreMes}. Si cambias facturas o asientos de ese mes, tendrás que presentar una declaración complementaria o rectificativa. ¿Quieres desbloquearlo igualmente?`,
        { aviso: 'modelo_presentado', modelosPresentados: presentados },
      );
    }
    const p = await cambiarEstadoMesConRastro(companyId, ejercicio, mes, 'abierto', opciones.userId, presentados);
    return presentados.length ? { ...p, aviso: 'modelo_presentado', modelosPresentados: presentados } : p;
  }
  return cambiarEstadoMesConRastro(companyId, ejercicio, mes, estado, opciones.userId, []);
}

/**
 * D37: el cambio del mes y su rastro (BLOQUEAR_MES / DESBLOQUEAR_MES) en una transacción: si el
 * rastro no se puede grabar, el mes se queda como estaba. La fila del mes ya existe (quien llama
 * ha leído los doce con listarPeriodos).
 */
async function cambiarEstadoMesConRastro(
  companyId: string,
  ejercicio: number,
  mes: number,
  estado: EstadoMesManual,
  userId: string | undefined,
  modelosPresentados: string[],
): Promise<PeriodoContable> {
  return prisma.$transaction(async (tx) => {
    const p = await tx.periodo.update({ where: { companyId_ejercicio_mes: { companyId, ejercicio, mes } }, data: { estado } });
    await registrarAuditoriaEnTransaccion(tx, {
      userId: userId ?? 'SYSTEM',
      companyId,
      action: estado === 'bloqueado' ? 'BLOQUEAR_MES' : 'DESBLOQUEAR_MES',
      resourceType: 'PERIODO',
      resourceId: `${ejercicio}-${String(mes).padStart(2, '0')}`,
      meta: modelosPresentados.length ? { modelosPresentados } : undefined,
    });
    return aDom(p);
  });
}
