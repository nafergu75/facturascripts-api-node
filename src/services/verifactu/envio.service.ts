/**
 * Trabajador del envio de registros de VERI*FACTU a la AEAT (spec verifactu,
 * 6.3 a 6.5; plan F3, B2). Lo llaman el cron, la emision (en segundo plano) y
 * «Reintentar». Nunca lanza por el fallo de una empresa: lo deja en el log y
 * sigue con la siguiente.
 *
 * Por cada cadena (empresa + entorno) con registros por enviar:
 *  1. Orden estricto: si hay algun BLOQUEADO no se envia nada de la cadena
 *     hasta «Reintentar»; si el primero sin enviar es un ERROR_TEMPORAL que
 *     aun tiene que esperar (proximoIntento), se salta.
 *  2. PRODUCCION con el candado cerrado, sin certificado o con el certificado
 *     caducado: se salta sin tocar nada (omitidas). Nunca se marca error.
 *  3. Reclamo de la cadena con un UPDATE condicional (fuera de transaccion):
 *     sin otro envio en vuelo (enviandoHasta) y pasado el tiempo de espera de la
 *     AEAT (proximoEnvioDesde), salvo que haya 1000 registros o mas. Dos
 *     trabajadores a la vez nunca envian la misma cadena.
 *  4. Lote: los mas antiguos, como mucho 1000, cortando antes de repetir una
 *     factura (mismo IDFactura). Se marcan ENVIANDO y se crea el VerifactuLote
 *     (fuera de transaccion: el lote tiene clave ajena a Company).
 *  5. Envio (fuera de transaccion, con el certificado descifrado fuera).
 *  6. Respuesta en una transaccion corta: cadena -> registros -> lote. Dentro,
 *     todo con `tx`, una consulta detras de otra. Las facturas van despues, en
 *     otra transaccion corta: la emision de una rectificativa o una anulacion
 *     bloquea la factura antes que la cadena, y tenerlas las dos aqui en el
 *     orden contrario podria acabar en un interbloqueo. La bitacora (clave
 *     ajena a Company) va al final.
 *
 * Un ENVIANDO cuyo bloqueadoHasta ha vencido (el proceso murio a mitad) se
 * vuelve a enviar: si la AEAT ya lo tenia, contesta con el duplicado 3000.
 * Un rechazo nunca toca la numeracion ni la cadena de huellas.
 */
import { Prisma } from '@prisma/client';
import { prisma, type TransaccionBD } from '../../config/database';
import { config } from '../../config/env';
import { logger } from '../../config/logger';
import { formatearHusoMadrid } from '../../utils/fechas';
import { normalizarNif } from '../../utils/nif';
import { esConflictoEscritura } from '../../utils/reintento';
import type { EntornoVerifactu } from './cadena';
import { certificadoParaConexion } from './certificado.service';
import { enviarSoap, urlServicio, type RespuestaSoap } from './cliente-aeat';
import {
  ESTADO_ENVIO,
  ESTADOS_POR_ENVIAR,
  estadoFactura,
  proximoIntentoTrasError,
  resultadoDeLinea,
  type EstadoEnvio,
  type EstadoFactura,
} from './estadosEnvio';
import { clasificarEnvio, type LineaRespuestaAlta, type ResultadoEnvio } from './respuestas';
import { cuerpoRegFactu, MAX_REGISTROS_ENVIO, sobreSoap, xmlDeRegistro, type ObligadoXml } from './xml';

/** Lo que dura el reclamo de una cadena y el ENVIANDO de sus registros. */
export const BLOQUEO_ENVIO_MS = 120_000;
/** Tiempo maximo de un envio. */
export const TIMEOUT_ENVIO_MS = 30_000;
/** Lo que se deja libre del presupuesto para la transaccion de la respuesta. */
export const MARGEN_PRESUPUESTO_MS = 5_000;
/** Por debajo de este tiempo de espera no se empieza un envio. */
export const TIMEOUT_MINIMO_MS = 3_000;
/** Con tantos registros por enviar no se espera el TiempoEsperaEnvio (spec 6.4). */
export const UMBRAL_SIN_ESPERA = MAX_REGISTROS_ENVIO;
/** Vueltas como mucho sobre todas las cadenas en una llamada. */
const MAX_VUELTAS = 20;
/** Repeticiones de la transaccion de la respuesta ante un interbloqueo. */
const INTENTOS_TRANSACCION = 3;

export type MotivoOmitida = 'PRODUCCION_BLOQUEADA' | 'EMPRESA_DE_PRUEBAS' | 'SIN_CERTIFICADO' | 'CERTIFICADO_CADUCADO' | 'CERTIFICADO_ILEGIBLE' | 'BLOQUEADO' | 'ERROR';

export interface ResumenEnvio {
  /** Cadenas con algun lote enviado. */
  cadenas: number;
  lotes: number;
  /** Registros enviados (contando cada envio). */
  registros: number;
  aceptados: number;
  conErrores: number;
  rechazados: number;
  temporales: number;
  bloqueados: number;
  omitidas: Array<{ companyId: string; entorno: EntornoVerifactu; motivo: MotivoOmitida }>;
  /**
   * No se han podido leer las cadenas pendientes (la base no responde): no se
   * ha enviado nada. El cron responde 503 para que el planificador avise.
   */
  sinBaseDeDatos?: true;
}

export interface OpcionesEnvio {
  /** Solo esa empresa (tras emitir o «Reintentar»); sin ella, todas. */
  companyId?: string;
  /** Tiempo que puede durar la llamada entera. */
  presupuestoMs: number;
  /** Reloj fijo para los tests. */
  ahora?: Date;
}

const { PENDIENTE, ENVIANDO, ACEPTADO, ACEPTADO_CON_ERRORES, RECHAZADO, ERROR_TEMPORAL, BLOQUEADO } = ESTADO_ENVIO;

/** Sin respuesta y sin parar: lo que se envia, en orden (BLOQUEADO para la cadena aparte). */
const ESTADOS_SIN_ENVIAR: EstadoEnvio[] = [PENDIENTE, ERROR_TEMPORAL, ENVIANDO];

const recortar = (t: string | null | undefined, n: number): string | null => (t ? Array.from(t).slice(0, n).join('') : null);

/**
 * Un registro que se puede enviar ya: PENDIENTE siempre; ERROR_TEMPORAL cuando
 * llega su proximoIntento; ENVIANDO con el bloqueo vencido. El proximoIntento
 * de un PENDIENTE no se mira: es el instante en que se genero (lo pone la base
 * de datos, con su reloj, que puede ir unos milisegundos o segundos por delante
 * del de la app) o el de «Reintentar», y no es una espera.
 */
function enviableYa(r: { estadoEnvio: string; proximoIntento: Date; bloqueadoHasta: Date | null }, ahora: Date): boolean {
  if (r.estadoEnvio === PENDIENTE) return true;
  if (r.estadoEnvio === ERROR_TEMPORAL) return r.proximoIntento.getTime() <= ahora.getTime();
  if (r.estadoEnvio === ENVIANDO) return !r.bloqueadoHasta || r.bloqueadoHasta.getTime() < ahora.getTime();
  return false;
}

const whereEnviable = (ahora: Date): Prisma.VerifactuRegistroWhereInput => ({
  OR: [
    { estadoEnvio: PENDIENTE },
    { estadoEnvio: ERROR_TEMPORAL, proximoIntento: { lte: ahora } },
    { estadoEnvio: ENVIANDO, OR: [{ bloqueadoHasta: null }, { bloqueadoHasta: { lt: ahora } }] },
  ],
});

/** IDFactura de un registro o de una linea de la respuesta. */
const idFactura = (r: { idEmisor: string; numSerie: string; fechaExpedicion: string }) => `${r.idEmisor}|${r.numSerie}|${r.fechaExpedicion}`;

/**
 * Clave con la que se casa una linea de la respuesta con su registro: IDFactura,
 * tipo de operacion, subsanacion y rechazo previo. Sin Subsanacion vale N y sin
 * RechazoPrevio vale N, en los dos lados.
 */
export function claveLinea(l: Pick<LineaRespuestaAlta, 'idEmisor' | 'numSerie' | 'fechaExpedicion' | 'tipoOperacion' | 'subsanacion' | 'rechazoPrevio'>): string {
  return `${idFactura(l)}|${l.tipoOperacion}|${l.subsanacion ? 'S' : 'N'}|${l.rechazoPrevio ?? 'N'}`;
}

export function claveRegistro(r: { idEmisor: string; numSerie: string; fechaExpedicion: string; tipo: string; subsanacion: boolean; rechazoPrevio: string | null }): string {
  const tipoOperacion = r.tipo === 'ANULACION' ? 'Anulacion' : 'Alta';
  const rechazo = r.rechazoPrevio === 'S' || r.rechazoPrevio === 'X' ? r.rechazoPrevio : 'N';
  return `${idFactura(r)}|${tipoOperacion}|${r.subsanacion ? 'S' : 'N'}|${rechazo}`;
}

/**
 * El lote (puro): de los registros sin enviar en orden de la cadena, los
 * primeros que se pueden enviar ya, como mucho 1000, y cortando antes del
 * primero que no se puede (orden estricto; un BLOQUEADO nunca se puede) o que
 * repite una factura del lote.
 */
export function elegirLote<R extends { estadoEnvio: string; proximoIntento: Date; bloqueadoHasta: Date | null; idEmisor: string; numSerie: string; fechaExpedicion: string }>(
  registros: R[],
  ahora: Date,
): R[] {
  const lote: R[] = [];
  const vistas = new Set<string>();
  for (const r of registros) {
    if (lote.length >= MAX_REGISTROS_ENVIO || !enviableYa(r, ahora)) break;
    const id = idFactura(r);
    if (vistas.has(id)) break;
    vistas.add(id);
    lote.push(r);
  }
  return lote;
}

/** Conflicto de escritura o interbloqueo de MySQL/TiDB: el criterio comun de utils/reintento. */
const esInterbloqueo = (e: unknown) => esConflictoEscritura(e);

interface Cadena {
  companyId: string;
  entorno: EntornoVerifactu;
}

interface Contador {
  aceptados: number;
  conErrores: number;
  rechazados: number;
  temporales: number;
  bloqueados: number;
}

interface Bitacora {
  tipo: string;
  detalle: Record<string, unknown>;
}

/** Datos de la cadena leidos con la fila bloqueada. */
interface FilaCadena {
  id: string;
  tiempoEsperaSeg: number;
  incidenciaDesde: Date | null;
  enviandoHasta: Date | null;
}

/** Registro del lote leido con la fila bloqueada. */
interface FilaRegistro {
  id: string;
  numeroEnCadena: number;
  tipo: string;
  idEmisor: string;
  numSerie: string;
  fechaExpedicion: string;
  subsanacion: boolean;
  rechazoPrevio: string | null;
  incomeInvoiceId: string;
  intentos: number;
}

/** Los cambios de un grupo de registros con los mismos datos (un updateMany por grupo). */
type Grupo = { ids: string[]; data: Prisma.VerifactuRegistroUpdateManyMutationInput };

function agrupar(grupos: Map<string, Grupo>, clave: string, id: string, data: Prisma.VerifactuRegistroUpdateManyMutationInput): void {
  const g = grupos.get(clave);
  if (g) g.ids.push(id);
  else grupos.set(clave, { ids: [id], data });
}

/**
 * Con la incidencia abierta y una respuesta valida: ¿queda sin enviar algun
 * registro generado antes de que la AEAT volviera? Mientras quede, la
 * incidencia sigue abierta y los lotes salen con Incidencia=S: se remiten
 * tarde por ella, aunque no fueran en el primer lote que respondio (un alta y
 * su anulacion van en lotes distintos, mas de 1000, un registro sin linea).
 *
 * La AEAT volvio con la primera respuesta valida despues del ultimo lote sin
 * respuesta de la incidencia (el lote de este envio ya esta guardado con la
 * suya). Sin columnas nuevas: sale de VerifactuLote. Dentro de la transaccion
 * de la respuesta, con `tx` y solo lecturas.
 */
async function quedanAtrasados(tx: TransaccionBD, cadena: Cadena, desde: Date, ahora: Date): Promise<boolean> {
  const base = { companyId: cadena.companyId, entorno: cadena.entorno };
  // Los lotes de la incidencia empiezan con ella (el que la abrio, como mucho un reclamo antes).
  const lotes = { ...base, iniciadoEn: { gte: new Date(desde.getTime() - BLOQUEO_ENVIO_MS) } };
  const ultimoFallo = await tx.verifactuLote.findFirst({
    where: { ...lotes, estadoEnvio: null, terminadoEn: { gte: desde } },
    orderBy: { terminadoEn: 'desc' },
    select: { terminadoEn: true },
  });
  const vuelta = await tx.verifactuLote.findFirst({
    where: { ...lotes, estadoEnvio: { not: null }, terminadoEn: { gte: ultimoFallo?.terminadoEn ?? desde } },
    orderBy: { terminadoEn: 'asc' },
    select: { terminadoEn: true },
  });
  const fin = vuelta?.terminadoEn ?? ahora;
  const atrasados = await tx.verifactuRegistro.count({ where: { ...base, estadoEnvio: { in: ESTADOS_SIN_ENVIAR }, createdAt: { lte: fin } } });
  return atrasados > 0;
}

/** Alta respondida de forma definitiva: su factura tiene que reflejar el estado. */
interface AltaRespondida {
  registroId: string;
  incomeInvoiceId: string;
  estado: EstadoEnvio;
}

/**
 * La respuesta, en una transaccion: cadena -> registros -> lote. Devuelve lo
 * que se ha hecho con cada registro, las altas respondidas (sus facturas se
 * actualizan despues, en otra transaccion) y lo que va a la bitacora.
 */
async function guardarResultado(
  tx: TransaccionBD,
  o: { cadena: Cadena; loteId: string; claimHasta: Date; resultado: ResultadoEnvio; respuesta: RespuestaSoap | null; ahora: Date },
): Promise<{ contador: Contador; bitacora: Bitacora[]; altas: AltaRespondida[] }> {
  const { cadena, loteId, resultado, ahora } = o;
  const contador: Contador = { aceptados: 0, conErrores: 0, rechazados: 0, temporales: 0, bloqueados: 0 };
  const bitacora: Bitacora[] = [];

  // 1. La cadena (el mismo SELECT ... FOR UPDATE que la emision, con los datos del envio).
  const filasCadena = await tx.$queryRaw<FilaCadena[]>`
    SELECT id, tiempoEsperaSeg, incidenciaDesde, enviandoHasta
    FROM \`VerifactuCadena\` WHERE companyId = ${cadena.companyId} AND entorno = ${cadena.entorno} FOR UPDATE`;
  const fc = filasCadena[0];
  if (!fc) throw new Error('VERI*FACTU: la cadena del lote no existe.');

  // 2. Los registros del lote que siguen en vuelo con este lote (si otro trabajador los recupero, ya no son de este).
  const crudos = await tx.$queryRaw<Array<Record<string, unknown>>>`
    SELECT id, numeroEnCadena, tipo, idEmisor, numSerie, fechaExpedicion, subsanacion, rechazoPrevio, incomeInvoiceId, intentos
    FROM \`VerifactuRegistro\` WHERE loteId = ${loteId} AND estadoEnvio = ${ENVIANDO} ORDER BY numeroEnCadena FOR UPDATE`;
  const registros: FilaRegistro[] = crudos.map((r) => ({
    id: String(r.id),
    numeroEnCadena: Number(r.numeroEnCadena),
    tipo: String(r.tipo),
    idEmisor: String(r.idEmisor),
    numSerie: String(r.numSerie),
    fechaExpedicion: String(r.fechaExpedicion),
    subsanacion: Boolean(Number(r.subsanacion)),
    rechazoPrevio: r.rechazoPrevio === null || r.rechazoPrevio === undefined ? null : String(r.rechazoPrevio),
    incomeInvoiceId: String(r.incomeInvoiceId),
    intentos: Number(r.intentos),
  }));

  const grupos = new Map<string, Grupo>();
  const temporal = (r: FilaRegistro) => {
    const intentos = r.intentos + 1;
    agrupar(grupos, `T|${intentos}`, r.id, {
      estadoEnvio: ERROR_TEMPORAL,
      intentos,
      proximoIntento: proximoIntentoTrasError(intentos, ahora),
      bloqueadoHasta: null,
    });
    contador.temporales++;
  };
  /** Estado final de cada registro respondido, para la factura. */
  const finales = new Map<string, EstadoEnvio>();
  const respondio = resultado.tipo !== 'TEMPORAL';
  const comun = { bloqueadoHasta: null, ...(respondio ? { respondidoEn: ahora } : {}) };

  if (resultado.tipo === 'TEMPORAL') {
    registros.forEach(temporal);
  } else if (resultado.tipo === 'BLOQUEADO') {
    const codigoError = resultado.codigo !== null ? String(resultado.codigo) : recortar(resultado.faultCode, 10);
    for (const r of registros) {
      agrupar(grupos, 'B', r.id, { ...comun, estadoEnvio: BLOQUEADO, codigoError, descripcionError: resultado.texto || null });
      contador.bloqueados++;
    }
    if (registros.length) {
      bitacora.push({
        tipo: 'LOTE_BLOQUEADO',
        detalle: {
          entorno: cadena.entorno,
          loteId,
          codigo: resultado.codigo,
          faultCode: resultado.faultCode || null,
          falloApp: resultado.falloApp,
          ...(resultado.motivo ? { motivo: resultado.motivo } : {}),
          registros: registros.length,
        },
      });
    }
  } else {
    const resp = resultado.respuesta;
    const csv = resp.csv && resp.csv.length <= 16 ? resp.csv : null;
    const lineas = new Map<string, LineaRespuestaAlta>();
    for (const l of resp.lineas) lineas.set(claveLinea(l), l);
    for (const r of registros) {
      const l = lineas.get(claveRegistro(r));
      // RefExterna (= IncomeInvoice.id) solo comprueba: si no casa, la linea no es de este registro.
      const casa = l && (!l.refExterna || l.refExterna === r.incomeInvoiceId) ? l : null;
      if (l && !casa) logger.warn(`[verifactu] envío: la RefExterna de la línea no es la factura del registro ${r.numeroEnCadena} (empresa ${cadena.companyId}); se reenviará.`);
      const res = casa ? resultadoDeLinea(casa) : null;
      if (!res) {
        temporal(r);
        continue;
      }
      const aceptado = res.estadoEnvio !== RECHAZADO;
      const codigoError = recortar(res.codigoError, 10);
      // El CSV es el de este envio: un duplicado se registro en otro, asi que no se le pone.
      const csvRegistro = aceptado && !res.duplicado ? csv : null;
      agrupar(grupos, JSON.stringify([res.estadoEnvio, codigoError, res.descripcionError, csvRegistro]), r.id, {
        ...comun,
        estadoEnvio: res.estadoEnvio,
        csv: csvRegistro,
        codigoError,
        descripcionError: res.descripcionError,
      });
      finales.set(r.id, res.estadoEnvio);
      if (res.estadoEnvio === ACEPTADO) contador.aceptados++;
      else if (res.estadoEnvio === ACEPTADO_CON_ERRORES) contador.conErrores++;
      else contador.rechazados++;
      if (res.anuladoEnAeat) {
        bitacora.push({
          tipo: 'REGISTRO_ANULADO_EN_AEAT',
          detalle: { entorno: cadena.entorno, loteId, registroId: r.id, numeroEnCadena: r.numeroEnCadena, numSerie: r.numSerie, fechaExpedicion: r.fechaExpedicion, idPeticion: casa?.duplicado?.idPeticion ?? null },
        });
      }
    }
  }

  // Un updateMany por grupo, con la condicion del lote: solo los que siguen en vuelo con el.
  for (const g of grupos.values()) {
    await tx.verifactuRegistro.updateMany({ where: { id: { in: g.ids }, loteId, estadoEnvio: ENVIANDO }, data: g.data });
  }

  // 3. Las altas con respuesta definitiva: sus facturas, despues del commit (actualizarFacturas).
  const altas: AltaRespondida[] = registros
    .filter((r) => r.tipo === 'ALTA' && finales.has(r.id))
    .map((r) => ({ registroId: r.id, incomeInvoiceId: r.incomeInvoiceId, estado: finales.get(r.id)! }));

  // 4. El lote.
  const resp = resultado.tipo === 'RESPUESTA' ? resultado.respuesta : null;
  await tx.verifactuLote.update({
    where: { id: loteId },
    data: {
      respuestaXml: o.respuesta?.cuerpo || null,
      httpStatus: o.respuesta?.status ?? null,
      faultCode: resultado.tipo === 'RESPUESTA' ? null : recortar(resultado.faultCode, 64),
      faultString: resultado.tipo === 'RESPUESTA' ? null : (resultado.tipo === 'TEMPORAL' ? (resultado.texto ?? resultado.motivo) : resultado.texto) || null,
      estadoEnvio: resp?.estadoEnvio ?? null,
      csv: resp?.csv && resp.csv.length <= 16 ? resp.csv : null,
      tiempoEsperaSeg: resp?.tiempoEsperaSeg ?? null,
      timestampPresentacion: recortar(resp?.timestampPresentacion, 40),
      terminadoEn: ahora,
    },
  });

  // 5. La cadena: control de flujo, incidencia y fin del reclamo (si sigue siendo el nuestro).
  const t = resp?.tiempoEsperaSeg ?? fc.tiempoEsperaSeg;
  const nuestro = fc.enviandoHasta !== null && new Date(fc.enviandoHasta).getTime() === o.claimHasta.getTime();
  if (!registros.length) {
    // Ninguno sigue en vuelo con este lote: otro trabajador los recupero al vencer el bloqueo y
    // su envio es el que cuenta. Este resultado viejo no abre ni cierra la incidencia ni toca la espera.
    if (nuestro) await tx.verifactuCadena.update({ where: { id: fc.id }, data: { enviandoHasta: null } });
    return { contador, bitacora, altas };
  }
  const datosCadena: Prisma.VerifactuCadenaUpdateInput = {
    tiempoEsperaSeg: t,
    proximoEnvioDesde: new Date(ahora.getTime() + t * 1000),
    ultimoEnvioEn: ahora,
    ...(nuestro ? { enviandoHasta: null } : {}),
  };
  if (resultado.tipo === 'TEMPORAL' && !fc.incidenciaDesde) {
    datosCadena.incidenciaDesde = ahora;
    bitacora.push({ tipo: 'INCIDENCIA_INICIO', detalle: { entorno: cadena.entorno, loteId, motivo: resultado.motivo, httpStatus: resultado.httpStatus ?? null } });
  }
  if (resultado.tipo === 'RESPUESTA' && fc.incidenciaDesde && !(await quedanAtrasados(tx, cadena, new Date(fc.incidenciaDesde), ahora))) {
    datosCadena.incidenciaDesde = null;
    bitacora.push({ tipo: 'INCIDENCIA_FIN', detalle: { entorno: cadena.entorno, loteId, desde: formatearHusoMadrid(new Date(fc.incidenciaDesde)) } });
  }
  await tx.verifactuCadena.update({ where: { id: fc.id }, data: datosCadena });
  return { contador, bitacora, altas };
}

/**
 * Facturas de las altas respondidas, en su propia transaccion corta y sin la
 * cadena: facturas (FOR UPDATE, en orden de id, como bloquearFacturasVenta) ->
 * lectura de sus altas -> facturas. Cada factura toma el estado de su registro
 * de alta mas reciente; si hay otro despues (una subsanacion), no se toca.
 */
async function actualizarFacturas(tx: TransaccionBD, companyId: string, altas: AltaRespondida[]): Promise<void> {
  const facturaIds = [...new Set(altas.map((a) => a.incomeInvoiceId))].sort();
  await tx.$queryRaw`SELECT id FROM IncomeInvoice WHERE id IN (${Prisma.join(facturaIds)}) ORDER BY id FOR UPDATE`;
  const ultimas = await tx.verifactuRegistro.findMany({
    where: { incomeInvoiceId: { in: facturaIds }, tipo: 'ALTA' },
    select: { id: true, incomeInvoiceId: true, numeroEnCadena: true },
  });
  const masReciente = new Map<string, { id: string; numeroEnCadena: number }>();
  for (const u of ultimas) {
    const m = masReciente.get(u.incomeInvoiceId);
    if (!m || u.numeroEnCadena > m.numeroEnCadena) masReciente.set(u.incomeInvoiceId, u);
  }
  const porEstado = new Map<EstadoFactura, string[]>();
  for (const a of altas) {
    if (masReciente.get(a.incomeInvoiceId)?.id !== a.registroId) continue;
    const e = estadoFactura(a.estado);
    porEstado.set(e, [...(porEstado.get(e) ?? []), a.incomeInvoiceId]);
  }
  for (const [e, ids] of porEstado) {
    await tx.incomeInvoice.updateMany({ where: { id: { in: ids }, companyId }, data: { verifactuEstado: e } });
  }
}

/**
 * B8-TIDB-05: actualizarFacturas bloquea las facturas y despues lee sus altas con una lectura
 * normal; en TiDB solo ve una subsanacion recien confirmada si la transaccion se abre en
 * READ COMMITTED. A guardarResultado no le cambia nada: lee con su propio FOR UPDATE.
 */
const AISLAMIENTO_ENVIO = { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted };

/** Una transaccion corta, repetida si hay un interbloqueo. */
async function enTransaccion<T>(fn: (tx: TransaccionBD) => Promise<T>): Promise<T> {
  for (let intento = 1; ; intento++) {
    try {
      return await prisma.$transaction(fn, AISLAMIENTO_ENVIO);
    } catch (e) {
      if (!esInterbloqueo(e) || intento >= INTENTOS_TRANSACCION) throw e;
      await new Promise((r) => setTimeout(r, 20 + Math.floor(Math.random() * 60)));
    }
  }
}

/** Suelta el reclamo de la cadena si sigue siendo el nuestro (sin lanzar). */
async function soltarCadena(c: Cadena, claimHasta: Date): Promise<void> {
  try {
    await prisma.verifactuCadena.updateMany({ where: { companyId: c.companyId, entorno: c.entorno, enviandoHasta: claimHasta }, data: { enviandoHasta: null } });
  } catch (e) {
    logger.error(`[verifactu] envío: no se ha podido soltar la cadena (empresa ${c.companyId}, ${c.entorno})`, { detalle: String((e as Error)?.message ?? e) });
  }
}

/** Obligado (y representante) de la cabecera: lo congelado en la configuracion o, si no, los datos de la empresa. */
async function obligadoDe(companyId: string): Promise<{ obligado: ObligadoXml; representante: ObligadoXml | null }> {
  const c = await prisma.verifactuConfig.findUnique({
    where: { companyId },
    select: { nifObligado: true, nombreObligado: true, representanteNif: true, representanteNombre: true },
  });
  let nif = c?.nifObligado ?? null;
  let nombre = c?.nombreObligado ?? null;
  if (!nif || !nombre) {
    const legal = await prisma.legalConfig.findUnique({ where: { companyId }, select: { nif: true, denominacion: true } });
    nif = nif ?? (legal?.nif ? normalizarNif(legal.nif) : null);
    nombre = nombre ?? legal?.denominacion?.trim() ?? null;
  }
  if (!nif || !nombre) throw new Error('VERI*FACTU: la empresa no tiene NIF o denominación para la cabecera del envío.');
  const representante = c?.representanteNif && c.representanteNombre ? { nif: c.representanteNif, nombre: recortar(c.representanteNombre, 120)! } : null;
  return { obligado: { nif, nombre: recortar(nombre, 120)! }, representante };
}

type ResultadoCadena =
  | { tipo: 'NADA' }
  | { tipo: 'SIN_TIEMPO' }
  | { tipo: 'OMITIDA'; motivo: MotivoOmitida }
  | { tipo: 'ENVIADO'; registros: number; contador: Contador };

/** Un lote de una cadena, si toca. */
async function enviarCadena(c: Cadena, reloj: () => Date, restanteMs: () => number): Promise<ResultadoCadena> {
  const ahora = reloj();
  const base = { companyId: c.companyId, entorno: c.entorno };

  // 1. Orden estricto: un BLOQUEADO para la cadena; el primero sin enviar marca el turno.
  if ((await prisma.verifactuRegistro.count({ where: { ...base, estadoEnvio: BLOQUEADO } })) > 0) return { tipo: 'OMITIDA', motivo: 'BLOQUEADO' };
  const primero = await prisma.verifactuRegistro.findFirst({
    where: { ...base, estadoEnvio: { in: ESTADOS_SIN_ENVIAR } },
    orderBy: { numeroEnCadena: 'asc' },
    select: { estadoEnvio: true, proximoIntento: true, bloqueadoHasta: true },
  });
  if (!primero || !enviableYa(primero, ahora)) return { tipo: 'NADA' };

  // 2. Candado de produccion y certificado: sin tocar nada.
  if (c.entorno === 'PRODUCCION' && !config.verifactu.produccion) return { tipo: 'OMITIDA', motivo: 'PRODUCCION_BLOQUEADA' };
  // B7-E4-O6 (defensa en profundidad): una empresa de pruebas no envia nunca al entorno real, aunque el
  // candado este abierto. Ninguna ruta deja un registro de PRODUCCION en una empresa de pruebas; si lo hay
  // (alguien ha tocado la base a mano), no sale.
  if (c.entorno === 'PRODUCCION') {
    const empresa = await prisma.company.findUnique({ where: { id: c.companyId }, select: { pruebasVerifactuDe: true } });
    if (empresa?.pruebasVerifactuDe != null) {
      logger.warn(`[verifactu] envío: la empresa ${c.companyId} es una empresa de pruebas y tiene registros de PRODUCCION sin enviar; no se envían.`);
      return { tipo: 'OMITIDA', motivo: 'EMPRESA_DE_PRUEBAS' };
    }
  }
  const cert = await prisma.verifactuCertificado.findUnique({ where: { companyId: c.companyId }, select: { caducaEn: true, tipoCertificado: true } });
  if (!cert) return { tipo: 'OMITIDA', motivo: 'SIN_CERTIFICADO' };
  if (cert.caducaEn.getTime() <= ahora.getTime()) return { tipo: 'OMITIDA', motivo: 'CERTIFICADO_CADUCADO' };
  if (restanteMs() < MARGEN_PRESUPUESTO_MS + TIMEOUT_MINIMO_MS) return { tipo: 'SIN_TIEMPO' };
  const { obligado, representante } = await obligadoDe(c.companyId);
  // Descifrado, fuera de transaccion.
  let certificado: Awaited<ReturnType<typeof certificadoParaConexion>>;
  try {
    certificado = await certificadoParaConexion(c.companyId);
  } catch {
    return { tipo: 'OMITIDA', motivo: 'CERTIFICADO_ILEGIBLE' };
  }

  // 3. Reclamo (UPDATE condicional): sin envio en vuelo y con el tiempo de espera cumplido, o con 1000 o mas.
  const muchos = (await prisma.verifactuRegistro.count({ where: { ...base, ...whereEnviable(ahora) } })) >= UMBRAL_SIN_ESPERA;
  const claimHasta = new Date(ahora.getTime() + BLOQUEO_ENVIO_MS);
  const reclamo = await prisma.verifactuCadena.updateMany({
    where: {
      ...base,
      AND: [
        { OR: [{ enviandoHasta: null }, { enviandoHasta: { lt: ahora } }] },
        ...(muchos ? [] : [{ OR: [{ proximoEnvioDesde: null }, { proximoEnvioDesde: { lte: ahora } }] }]),
      ],
    },
    data: { enviandoHasta: claimHasta },
  });
  if (reclamo.count !== 1) return { tipo: 'NADA' };

  try {
    // 4. Lote, leido despues del reclamo. Con los BLOQUEADO: si uno ha aparecido despues de
    // contarlos (otro trabajador guardo un Fault), elegirLote corta en el y no sale nada detras.
    const candidatos = await prisma.verifactuRegistro.findMany({
      where: { ...base, estadoEnvio: { in: [...ESTADOS_SIN_ENVIAR, BLOQUEADO] } },
      orderBy: { numeroEnCadena: 'asc' },
      take: MAX_REGISTROS_ENVIO,
      select: {
        id: true,
        estadoEnvio: true,
        proximoIntento: true,
        bloqueadoHasta: true,
        tipo: true,
        xml: true,
        idEmisor: true,
        numSerie: true,
        fechaExpedicion: true,
        tipoFactura: true,
        cuotaTotal: true,
        importeTotal: true,
        fechaHoraHuso: true,
        huella: true,
        subsanacion: true,
        rechazoPrevio: true,
        sinRegistroPrevio: true,
        contenido: true,
      },
    });
    const lote = elegirLote(candidatos, ahora);
    if (!lote.length) {
      await soltarCadena(c, claimHasta);
      return { tipo: 'NADA' };
    }
    const filaCadena = await prisma.verifactuCadena.findUniqueOrThrow({ where: { companyId_entorno: base }, select: { incidenciaDesde: true } });
    const incidencia = filaCadena.incidenciaDesde !== null;
    const sobre = sobreSoap(
      cuerpoRegFactu({ obligado, representante, ...(incidencia ? { remisionVoluntaria: { incidencia: true } } : {}), registros: lote.map((r) => xmlDeRegistro(r)) }),
    );
    const l = await prisma.verifactuLote.create({ data: { ...base, numRegistros: lote.length, incidencia, peticionXml: sobre, iniciadoEn: ahora }, select: { id: true } });
    const ids = lote.map((r) => r.id);
    const marca = await prisma.verifactuRegistro.updateMany({
      where: { id: { in: ids }, ...base, ...whereEnviable(ahora) },
      data: { estadoEnvio: ENVIANDO, bloqueadoHasta: claimHasta, loteId: l.id, enviadoEn: ahora },
    });
    if (marca.count !== ids.length) {
      // No deberia pasar con la cadena reclamada. Los marcados se recuperan solos al vencer su bloqueo.
      logger.warn(`[verifactu] envío: el lote ha cambiado al marcarlo (empresa ${c.companyId}, ${c.entorno}, ${marca.count} de ${ids.length}); no se envía.`);
      await prisma.verifactuLote.update({ where: { id: l.id }, data: { faultString: 'No enviado: el lote cambió al marcarlo.', terminadoEn: reloj() } });
      await soltarCadena(c, claimHasta);
      return { tipo: 'NADA' };
    }

    // 5. Envio, fuera de transaccion.
    const timeoutMs = Math.max(TIMEOUT_MINIMO_MS, Math.min(TIMEOUT_ENVIO_MS, restanteMs() - MARGEN_PRESUPUESTO_MS));
    const url = urlServicio(c.entorno, { sello: cert.tipoCertificado === 'SELLO' });
    const inicio = Date.now();
    let respuesta: RespuestaSoap | null = null;
    let resultado: ResultadoEnvio;
    try {
      respuesta = await enviarSoap({ url, pfx: certificado.pfx, passphrase: certificado.passphrase, sobre, timeoutMs });
      resultado = clasificarEnvio({ respuesta });
    } catch (e) {
      resultado = clasificarEnvio({ error: e });
    }
    const ms = Date.now() - inicio;

    // 6. Respuesta, en una transaccion corta (repetida si hay un interbloqueo).
    const alResponder = reloj();
    const guardado = await enTransaccion((tx) => guardarResultado(tx, { cadena: c, loteId: l.id, claimHasta, resultado, respuesta, ahora: alResponder }));

    // Las facturas, en otra transaccion. Si falla, los registros ya estan bien: solo queda el estado de la factura atrasado.
    if (guardado.altas.length) {
      try {
        await enTransaccion((tx) => actualizarFacturas(tx, c.companyId, guardado.altas));
      } catch (e) {
        logger.error(`[verifactu] envío: no se ha podido poner el estado de ${guardado.altas.length} facturas (empresa ${c.companyId})`, { detalle: String((e as Error)?.message ?? e) });
      }
    }

    // Bitacora despues de la transaccion (tiene clave ajena a Company: nunca con la cadena bloqueada).
    for (const b of guardado.bitacora) {
      try {
        await prisma.verifactuBitacora.create({ data: { companyId: c.companyId, tipo: b.tipo, detalle: b.detalle as Prisma.InputJsonValue } });
      } catch (e) {
        logger.error(`[verifactu] envío: no se ha podido anotar ${b.tipo} en la bitácora (empresa ${c.companyId})`, { detalle: String((e as Error)?.message ?? e) });
      }
    }

    const codigo = resultado.tipo === 'RESPUESTA' ? '-' : (resultado.codigo ?? '-');
    const que = resultado.tipo === 'RESPUESTA' ? `RESPUESTA ${resultado.respuesta.estadoEnvio}` : resultado.tipo === 'TEMPORAL' ? `TEMPORAL ${resultado.motivo}` : 'BLOQUEADO';
    const linea = `[verifactu] envío: empresa ${c.companyId}, ${c.entorno}, ${lote.length} registros, ${que}, HTTP ${respuesta?.status ?? '-'}, código ${codigo}, ${ms} ms`;
    if (resultado.tipo === 'BLOQUEADO' && resultado.falloApp) logger.error(`${linea} (fallo del XML de la app)`);
    else if (resultado.tipo === 'RESPUESTA') logger.info(linea);
    else logger.warn(linea);
    return { tipo: 'ENVIADO', registros: lote.length, contador: guardado.contador };
  } catch (e) {
    // Si los registros ya estaban marcados, siguen ENVIANDO hasta que venza su bloqueo y se recuperan.
    await soltarCadena(c, claimHasta);
    throw e;
  }
}

/** Cadenas con algo por enviar (sin mirar todavia el turno ni el control de flujo). */
async function cadenasPorEnviar(companyId: string | undefined, ahora: Date): Promise<Cadena[]> {
  const filas = await prisma.verifactuRegistro.groupBy({
    by: ['companyId', 'entorno'],
    where: {
      ...(companyId ? { companyId } : {}),
      OR: [{ estadoEnvio: { in: [...ESTADOS_POR_ENVIAR] } }, { estadoEnvio: ENVIANDO, OR: [{ bloqueadoHasta: null }, { bloqueadoHasta: { lt: ahora } }] }],
    },
    orderBy: [{ companyId: 'asc' }, { entorno: 'asc' }],
  });
  return filas.filter((f) => f.entorno === 'PRUEBAS' || f.entorno === 'PRODUCCION').map((f) => ({ companyId: f.companyId, entorno: f.entorno as EntornoVerifactu }));
}

/**
 * Envia lo que toque mientras quede presupuesto. Sin esperas: lo que no se
 * puede enviar ya (control de flujo, reintentos) lo recoge el siguiente disparo.
 */
export async function enviarPendientes(o: OpcionesEnvio): Promise<ResumenEnvio> {
  const inicio = Date.now();
  const reloj = () => o.ahora ?? new Date();
  const restanteMs = () => o.presupuestoMs - (Date.now() - inicio);
  const resumen: ResumenEnvio = { cadenas: 0, lotes: 0, registros: 0, aceptados: 0, conErrores: 0, rechazados: 0, temporales: 0, bloqueados: 0, omitidas: [] };
  const conLote = new Set<string>();
  const omitidas = new Map<string, ResumenEnvio['omitidas'][number]>();

  let cadenas: Cadena[];
  try {
    cadenas = await cadenasPorEnviar(o.companyId, reloj());
  } catch (e) {
    logger.error('[verifactu] envío: no se han podido leer las cadenas pendientes', { detalle: String((e as Error)?.message ?? e) });
    return { ...resumen, sinBaseDeDatos: true };
  }

  vueltas: for (let vuelta = 0; vuelta < MAX_VUELTAS && cadenas.length; vuelta++) {
    const siguen: Cadena[] = [];
    for (const c of cadenas) {
      const clave = `${c.companyId}|${c.entorno}`;
      let r: ResultadoCadena;
      try {
        r = await enviarCadena(c, reloj, restanteMs);
      } catch (e) {
        logger.error(`[verifactu] envío: fallo con la empresa ${c.companyId} (${c.entorno})`, { detalle: String((e as Error)?.message ?? e) });
        omitidas.set(clave, { ...c, motivo: 'ERROR' });
        continue;
      }
      if (r.tipo === 'SIN_TIEMPO') break vueltas;
      if (r.tipo === 'OMITIDA') omitidas.set(clave, { ...c, motivo: r.motivo });
      if (r.tipo !== 'ENVIADO') continue;
      conLote.add(clave);
      resumen.lotes++;
      resumen.registros += r.registros;
      resumen.aceptados += r.contador.aceptados;
      resumen.conErrores += r.contador.conErrores;
      resumen.rechazados += r.contador.rechazados;
      resumen.temporales += r.contador.temporales;
      resumen.bloqueados += r.contador.bloqueados;
      // Puede que quede mas (1000 o mas, o lo que no cupo): se vuelve a mirar en la siguiente vuelta.
      siguen.push(c);
    }
    cadenas = siguen;
  }
  resumen.cadenas = conLote.size;
  resumen.omitidas = [...omitidas.values()];
  return resumen;
}
