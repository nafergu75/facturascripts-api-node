import { randomUUID } from 'crypto';
import { Prisma } from '@prisma/client';
import { prisma, type ClienteBD, type TransaccionBD } from '../config/database';
import { logger } from '../config/logger';
import { listarCuentasBancarias } from './bancos.service';
import { fichaModelo } from './impuestosTextos';
import { generarPdfA } from '../utils/pdf-a';
import { getObject, putObject } from '../utils/storage';
import { nombreSeguro } from '../utils/nombre-seguro';
import { casillasParaPantalla, enmascararIban, enmascararIbanEnTexto, esIbanTapado } from '../utils/iban';
import { borrarFicheroSuelto } from '../utils/fichero-suelto';
import { conReintento, conReintentoConflicto } from '../utils/reintento';
import {
  EstadoModeloImpuesto,
  ModeloImpuestoDetalle,
  ModeloImpuestoResumen,
} from '../domain/impuestosModulo.model';
import {
  DatosModelo111,
  DatosModelo115,
  DatosModelo303,
  PeriodoFiscal,
} from '../domain/impuestos.model';
import { DatosModelo200 } from '../domain/impuesto-sociedades.model';
import {
  calcularModelo111,
  calcularModelo115,
  calcularModelo303,
  calcularModelo347,
  calcularModelo390,
  esEmpresaEspanolaFiscal,
  MENSAJE_SIN_MODELOS,
} from './impuestosCalculo.service';
import { calcularModelo190 } from './nominas/fiscal';
import {
  casillasAGuardadas,
  casillasDeDatos111,
  casillasDeDatos115,
  declaracionDeGuardadas,
  esOpcion,
  ficheroDeclaracion,
  tieneCasillasGuardadas,
  type DeclaracionRetenciones,
} from './aeatRetenciones/declaracion';
import { PERIODO_111_115 } from './aeatRetenciones/diseno';
import { calcularBorrador349, ficheroModelo349 } from './borradoresAeat/borrador349.service';
import { calcularBorrador180, ficheroModelo180 } from './borradoresAeat/borrador180.service';
import { calcularBorrador202, ficheroModelo202 } from './borradoresAeat/borrador202.service';
import { conservarOpciones } from './borradoresAeat/comun';
import { borrador200, fichero200, fichero347, fichero390 } from './borradoresAeat.service';
import {
  Borrador303,
  casillasOficiales303De,
  ContextoEmpresa303,
  esUltimoPeriodo303,
  ficheroBorrador303,
  montarBorrador303,
} from './modelo303.service';
import { badRequest, conflict, forbidden, notFound } from '../utils/http-errors';
import {
  antesDelInicio,
  calendarioConVigencias,
  calendarioEjercicio,
  filasQueFaltan,
  planCambioCalendario,
  rangoPeriodo,
  regimenDe,
  regimenEn,
  type EntradaCalendario,
  type OpcionesCalendario,
  type RegimenFiscal,
  type VigenciaRegimen,
} from '../domain/calendarioFiscal';
import { ajustesFiscalesDeFila, type AjustesFiscales } from '../domain/ajustes.model';
import { contextoDeclaracion, type Justificante } from './declaracionesAeat/declaraciones.service';
import { anioEspana, hoyEspana } from '../utils/fechas';
import { inicioDeducido, inicioLlevanzaApp } from '../utils/anios';
import { plazoAeat, plazoDomiciliacion, ultimoDiaFebrero } from '../domain/plazosAeat';
import { llevanzaExterna } from './periodos.service';
import { registrarAuditoriaEnTransaccion } from './auditoria.service';
import { datosFiscalesArrastrados } from './arranque/seguimiento.service';
import { listaNumeros, ventasEmitidasSinAsiento } from './ventasSinAsiento.service';


/**
 * LOS GET NO ESCRIBEN (B6, igual en todos los modelos de la AEAT): el detalle,
 * el TXT y el PDF de un modelo, los GET de /tax-models, los de los borradores
 * (/impuestos/borradores, /tax-models/349|180|202), el del historial de
 * declaraciones y el fichero del 190 calculan al momento y no guardan casillas,
 * datos, opciones ni numeros. Solo guardan las rutas POST, PUT y DELETE con
 * impuestos:write (o nominas:write en el 190).
 * Una sola excepcion, a proposito: la lista del calendario
 * (GET /impuestos/modelos) crea las filas vacias que faltan del ejercicio
 * (sin importes), porque el cambio de periodicidad (ajustes fiscales) decide
 * desde cuando aplica mirando esas filas. Ningun importe se guarda al leer.
 * Un id de fila que aun no existe ("cal-<codigo>-<ejercicio>-<periodo>") se
 * lee sin crearla; la crea la primera operacion de escritura.
 *
 * Modulo "Impuestos" estilo Quipu:
 *  - Calendario fiscal por ejercicio (303/111/115/349 trimestrales; 390/347/200 anuales).
 *  - Estados: vigente (verde) / expirado (naranja) / omitido / presentado.
 *  - "Recalcular importes" = autorrelleno desde contabilidad + config (NIF/IBAN),
 *    SE GUARDA AUTOMATICAMENTE y PISA cualquier edicion manual previa.
 *  - "Guardar" = conserva la edicion manual (origen 'manual-mixto'); los totales
 *    dependientes NO se recalculan (el usuario los ajusta a mano, como en el video).
 * Persistencia Prisma (tabla ModeloImpuesto). Sin almacen en memoria (CAL-14).
 *
 * D37: las operaciones que cambian un modelo reciben al final `actor` (la persona que lo pide) y
 * graban su rastro en la misma transaccion, tambien con la fila que se crea al vuelo: o queda todo
 * o nada. Sin `actor` (procesos internos), el mismo cambio sin rastro. Si no cambia nada, no hay fila.
 */

type Casillas = Record<string, number | string | null>;

interface FilaModelo {
  id: string;
  companyId: string;
  codigo: string;
  ejercicio: number;
  periodo: string;
  estado: string;
  casillas: Casillas | null;
  datos: unknown | null;
  origen: string | null;
  /** Justificante PDF del presentado fuera de la app (ARI-11): referencia del storage y nombre saneado. */
  justificanteRef?: string | null;
  justificanteNombre?: string | null;
}


// --- Calendario fiscal (plazos AEAT) ---

const DESCRIPCIONES: Record<string, string> = {
  '303': 'IVA — autoliquidación trimestral',
  '111': 'Retenciones IRPF (trabajo y profesionales)',
  '115': 'Retenciones por alquileres',
  '349': 'Operaciones intracomunitarias',
  '390': 'IVA — resumen anual',
  '347': 'Operaciones con terceros (> 3.005,06)',
  '200': 'Impuesto sobre Sociedades',
  '130': 'Pago fraccionado del IRPF (autónomos)',
  '190': 'Retenciones: resumen anual (trabajo y profesionales)',
  '180': 'Retenciones por alquileres: resumen anual',
  '202': 'Pago fraccionado del Impuesto sobre Sociedades',
};

/**
 * Ultimo dia de presentacion que marca la norma para el modelo y periodo, sin
 * mover por fines de semana ni festivos (plazos generales de la AEAT).
 */
function fechaOrdinariaModelo(codigo: string, ejercicio: number, periodo: string): string {
  const TRIM: Record<string, string> = { '1T': `${ejercicio}-04-20`, '2T': `${ejercicio}-07-20`, '3T': `${ejercicio}-10-20` };
  if (periodo in TRIM) return TRIM[periodo];
  // 202: del 1 al 20 de abril, octubre y diciembre.
  const PAGO: Record<string, string> = { '1P': `${ejercicio}-04-20`, '2P': `${ejercicio}-10-20`, '3P': `${ejercicio}-12-20` };
  if (periodo in PAGO) return PAGO[periodo];
  if (/^(0[1-9]|1[0-2])$/.test(periodo)) {
    const mes = Number(periodo);
    const siguiente = String(mes + 1).padStart(2, '0');
    if (codigo === '303') {
      // IVA mensual: solo lo presentan las empresas en el SII (gran empresa,
      // REDEME o SII voluntario), que tienen los 30 primeros dias naturales del
      // mes siguiente (art. 71.4 RIVA); el de enero, hasta el ultimo dia de
      // febrero, y el de diciembre, hasta el 30 de enero.
      if (mes === 1) return ultimoDiaFebrero(ejercicio);
      if (mes === 12) return `${ejercicio + 1}-01-30`;
      return `${ejercicio}-${siguiente}-30`;
    }
    // 349 mensual (art. 81 RIVA): el de julio, hasta el 20 de septiembre; el de
    // diciembre, hasta el 30 de enero.
    if (codigo === '349' && mes === 7) return `${ejercicio}-09-20`;
    if (codigo === '349' && mes === 12) return `${ejercicio + 1}-01-30`;
    // 111 y 115 mensuales (gran empresa): hasta el dia 20 del mes siguiente;
    // el de diciembre, hasta el 20 de enero.
    if (mes === 12) return `${ejercicio + 1}-01-20`;
    return `${ejercicio}-${siguiente}-20`;
  }
  if (periodo === '4T') {
    // 111/115: 20 de enero; 303/349: 30 de enero
    return codigo === '111' || codigo === '115' ? `${ejercicio + 1}-01-20` : `${ejercicio + 1}-01-30`;
  }
  // anuales
  if (codigo === '390') return `${ejercicio + 1}-01-30`;
  // 347: todo febrero (el 29 en los bisiestos).
  if (codigo === '347') return ultimoDiaFebrero(ejercicio + 1);
  if (codigo === '200') return `${ejercicio + 1}-07-25`;
  if (codigo === '190' || codigo === '180') return `${ejercicio + 1}-01-31`;
  return `${ejercicio + 1}-01-30`;
}

/**
 * Fecha limite de presentacion del modelo y periodo: la de la norma o, si cae
 * en sabado, domingo o fiesta nacional, el siguiente dia habil (plazoAeat).
 * Asi el 390 de 2026 (sabado 30-1-2027) vence el lunes 1-2-2027.
 */
export function fechaVencimientoModelo(codigo: string, ejercicio: number, periodo: string): string {
  return plazoAeat(fechaOrdinariaModelo(codigo, ejercicio, periodo));
}

/** Modelos con pago que se pueden domiciliar (los informativos no tienen). */
const MODELOS_DOMICILIABLES = new Set(['303', '111', '115', '130', '202', '200']);

/**
 * Ultimo dia para domiciliar el pago del modelo y periodo (FIS-18): 5 dias
 * naturales antes del fin del plazo de la norma. null en los informativos y
 * si la fecha es dudosa (plazoDomiciliacion).
 */
export function fechaDomiciliacionModelo(codigo: string, ejercicio: number, periodo: string): string | null {
  if (!MODELOS_DOMICILIABLES.has(codigo)) return null;
  return plazoDomiciliacion(fechaOrdinariaModelo(codigo, ejercicio, periodo));
}

/** El 130 no se calcula todavia: se rellena a mano. */
export const MENSAJE_130_MANUAL = 'La app todavía no calcula el modelo 130: rellena sus casillas a mano y guárdalo.';
const RELLENO_MANUAL = new Set(['130']);

/** Lo que decide el calendario de la empresa, leido de una vez. */
export interface DatosCalendarioEmpresa {
  /** Ajustes guardados ahora (Configuracion > Impuestos; sin fila, los de por defecto). */
  ajustes: AjustesFiscales;
  /** Regimen por fecha de efecto, de la mas antigua a la mas reciente. */
  vigencias: VigenciaRegimen[];
  /** Forma juridica AUTONOMO: 130 en lugar del 200. */
  autonomo: boolean;
  /**
   * Primer dia que la empresa lleva sus impuestos con la app (null = sin
   * limite): el indicado en Configuracion > Impuestos o, si no hay, el que se
   * deduce (inicioImplicito).
   */
  inicioEnApp: string | null;
  /** true si inicioEnApp lo indico la empresa; false si se ha deducido. */
  inicioIndicado: boolean;
}

/**
 * Esquema sin aplicar (tabla o columna que falta: P2021/P2022). Es la misma
 * condicion que consultaNominas (nominas/fiscal.ts): si cambia una, cambiar la otra.
 */
const esquemaSinAplicar = (e: unknown): e is Prisma.PrismaClientKnownRequestError =>
  e instanceof Prisma.PrismaClientKnownRequestError && (e.code === 'P2021' || e.code === 'P2022');

const avisarEsquemaSinAplicar = (companyId: string, e: Prisma.PrismaClientKnownRequestError): void =>
  logger.warn('Esquema sin aplicar: se usa el valor de antes de esa tabla', { companyId, codigo: e.code, meta: e.meta });

/**
 * Con el esquema sin aplicar, el valor de antes de esa tabla (con aviso en el
 * log); cualquier otro fallo (conexion, permisos...) sube al middleware: un
 * valor por defecto falsearia el calendario o la declaracion (CAL-05).
 */
const sinTablaComo = <T>(companyId: string, valor: T) => (e: unknown): T => {
  if (!esquemaSinAplicar(e)) throw e;
  avisarEsquemaSinAplicar(companyId, e);
  return valor;
};

/** Modelos que lee inicioDeducido (utils/anios.ts). */
const MODELOS_INICIO = ['company', 'fiscalYear', 'incomeInvoice', 'expenseInvoice', 'journalEntry', 'bankMovement', 'nomina'];

/**
 * Ajustes, regimen por fecha de efecto, forma juridica e inicio en la app.
 *
 * El regimen de cada fecha sale de AjustesFiscalesVigencia (spec
 * arranque-2027, B.7). Una empresa que guardo sus ajustes antes de existir esa
 * tabla tiene una sola vigencia implicita: desde el 1 de enero del año en que
 * los guardo (la regla de antes, que no cambia nada de lo ya creado); la
 * primera vez que vuelva a guardarlos se apunta como vigencia de verdad.
 */
/**
 * Inicio en la app cuando la empresa no lo ha indicado: el primer dia con
 * algo suyo en la app (ejercicio, factura, asiento, banco o nomina) y, si no
 * tiene nada, el dia en que se dio de alta (hora de España). Asi una empresa
 * que empieza hoy, o que empieza en 2027, no ve como vencidos los modelos de
 * periodos en los que todavia no estaba en la app.
 */
export async function inicioImplicito(companyId: string): Promise<string | null> {
  // Sin BD (tests con Prisma simulado sin estos modelos): sin limite, como antes.
  if (!MODELOS_INICIO.every((m) => typeof (prisma as unknown as Record<string, unknown>)[m] === 'object')) return null;
  try {
    return await inicioDeducido(companyId);
  } catch (e) {
    // Solo la tabla de nominas sin crear (P2021/P2022 de Nomina): sin limite,
    // como antes de que existiera. Cualquier otro fallo sube: con null se
    // crearian filas del calendario anteriores a la entrada en la app.
    if (esquemaSinAplicar(e) && (e.meta as { modelName?: unknown } | undefined)?.modelName === 'Nomina') {
      avisarEsquemaSinAplicar(companyId, e);
      return null;
    }
    throw e;
  }
}

export async function datosCalendarioEmpresa(
  companyId: string,
  opciones: { sinInicio?: boolean } = {},
  /** Dentro de una transaccion, su `tx`, y siempre con sinInicio: el inicio deducido lee con el cliente global. */
  db: ClienteBD | TransaccionBD = prisma,
): Promise<DatosCalendarioEmpresa> {
  const [fila, cfg, guardadas] = await Promise.all([
    db.ajustesFiscales.findUnique({ where: { companyId } }),
    db.legalConfig.findUnique({ where: { companyId }, select: { tipoSociedad: true } }),
    // Sin la tabla de vigencias (esquema sin aplicar): la vigencia implicita de antes.
    db.ajustesFiscalesVigencia.findMany({ where: { companyId }, orderBy: { desde: 'asc' } }).catch(sinTablaComo(companyId, [])),
  ]);
  const ajustes = ajustesFiscalesDeFila(fila);
  const vigencias: VigenciaRegimen[] = guardadas.length
    ? guardadas.map((v) => ({ desde: v.desde, ...regimenDe(v as unknown as RegimenFiscal) }))
    : fila
      ? [{ desde: `${anioEspana(fila.updatedAt)}-01-01`, ...regimenDe(ajustes) }]
      : [];
  const indicado = fila?.inicioEnApp || null;
  // El inicio deducido solo hace falta para el calendario (sinInicio: solo el regimen).
  const inicioEnApp = indicado ?? (!opciones.sinInicio ? await inicioImplicito(companyId) : null);
  return { ajustes, vigencias, autonomo: cfg?.tipoSociedad === 'AUTONOMO', inicioEnApp, inicioIndicado: !!indicado };
}

/**
 * Lo que decide el calendario de la empresa: sus ajustes fiscales y si es
 * autonomo. Sin `ejercicio`, los ajustes guardados ahora; con `ejercicio`, el
 * regimen vigente el 1 de enero de ese año (un cambio de regimen no reescribe
 * años pasados). Dentro de una transaccion, con su `tx`.
 */
export async function opcionesCalendarioEmpresa(companyId: string, ejercicio?: number, tx?: TransaccionBD): Promise<OpcionesCalendario> {
  const d = await datosCalendarioEmpresa(companyId, { sinInicio: true }, tx);
  if (ejercicio === undefined) return { ajustes: d.ajustes, autonomo: d.autonomo };
  return { ajustes: { ...d.ajustes, ...regimenEn(d.vigencias, `${ejercicio}-01-01`) }, autonomo: d.autonomo };
}

/**
 * Modelos que tocan a la empresa en un ejercicio: cada periodo con el regimen
 * vigente cuando empieza (calendarioConVigencias). Por defecto, sin los
 * periodos que acaban antes del inicio en la app (los presento otro).
 */
export async function calendarioDeEmpresa(
  companyId: string,
  ejercicio: number,
  opciones: { respetarInicio?: boolean; datos?: DatosCalendarioEmpresa } = {},
): Promise<EntradaCalendario[]> {
  const d = opciones.datos ?? (await datosCalendarioEmpresa(companyId));
  const todas = calendarioConVigencias(ejercicio, d.vigencias, d.autonomo);
  return opciones.respetarInicio === false ? todas : todas.filter((e) => !antesDelInicio(ejercicio, e.periodo, d.inicioEnApp));
}

/**
 * Crea (si faltan) las filas vacias del calendario del ejercicio, sin importes,
 * con el regimen de cada periodo y sin los anteriores al inicio en la app.
 * Una empresa no establecida en Espana no presenta modelos de la AEAT: no se
 * le crea nada.
 */
async function asegurarCalendario(companyId: string, ejercicio: number): Promise<void> {
  if (!(await esEmpresaEspanolaFiscal(companyId))) return;
  // Sin los periodos anteriores al inicio en la app: esos los presento otro.
  const deseado = await calendarioDeEmpresa(companyId, ejercicio);
  // Solo se anaden las que faltan y no se solapan con otra fila del mismo modelo
  // (p. ej. el 1T trimestral que ya existia cuando se paso a IVA mensual).
  const existentes = await prisma.modeloImpuesto.findMany({ where: { companyId, ejercicio }, select: { codigo: true, periodo: true } });
  const faltan = filasQueFaltan(ejercicio, deseado, existentes);
  if (faltan.length) {
    await prisma.modeloImpuesto.createMany({
      data: faltan.map(({ codigo, periodo }) => ({ companyId, codigo, ejercicio, periodo, estado: 'vigente' })),
      skipDuplicates: true,
    });
  }
}

/** Un modelo del calendario (de la BD o el que se crearia), para Configuracion > Impuestos. */
export interface ModeloPrevisto {
  codigo: string;
  periodo: string;
  periodoEtiqueta: string;
  descripcion: string;
  fechaVencimiento: string;
  rellenoManual: boolean;
  /** vigente/expirado (segun hoy), presentado u omitido. */
  estado: EstadoModeloImpuesto;
}

const FILA_VACIA = { id: '', companyId: '', estado: 'vigente', casillas: null, datos: null, origen: null };

function aPrevisto(f: Pick<FilaModelo, 'codigo' | 'ejercicio' | 'periodo' | 'estado'>, hoy: string): ModeloPrevisto {
  const r = aResumen({ ...FILA_VACIA, ...f }, hoy);
  return {
    codigo: f.codigo,
    periodo: f.periodo,
    periodoEtiqueta: r.periodoEtiqueta,
    descripcion: r.descripcion,
    fechaVencimiento: r.fechaVencimiento,
    rellenoManual: RELLENO_MANUAL.has(f.codigo),
    estado: r.estado,
  };
}

const porVencimiento = (a: ModeloPrevisto, b: ModeloPrevisto) => a.fechaVencimiento.localeCompare(b.fechaVencimiento) || a.codigo.localeCompare(b.codigo);

/** Calendario teorico del ejercicio con esas opciones, entero (no escribe nada). */
export function vistaCalendario(ejercicio: number, opciones: OpcionesCalendario, hoy = `${ejercicio}-01-01`): ModeloPrevisto[] {
  return calendarioEjercicio(ejercicio, opciones)
    .map(({ codigo, periodo }) => aPrevisto({ codigo, ejercicio, periodo, estado: 'vigente' }, hoy))
    .sort(porVencimiento);
}

/** Resultado de aplicar unos ajustes fiscales nuevos al calendario de un ejercicio. */
export interface CambioCalendario {
  ejercicio: number;
  /** Primer dia al que se aplican; null = el ejercicio ya no los admite (se aplican desde el siguiente). */
  aplicadoDesde: string | null;
  borradas: number;
  creadas: number;
  /** De las borradas, las de periodos ya vencidos (solo con aplicarDesde hacia atras). */
  borradasVencidas: number;
}

type FilaPlan = { id: string; codigo: string; ejercicio: number; periodo: string; estado: string; origen: string | null };

/** El plan del cambio de un ejercicio: desde hoy, o desde `aplicarDesde` en el año en curso. */
function planDelEjercicio(ejercicio: number, existentes: FilaPlan[], opciones: OpcionesCalendario, hoy: string, aplicarDesde?: string) {
  const anio = Number(hoy.slice(0, 4));
  return planCambioCalendario(ejercicio, existentes, calendarioEjercicio(ejercicio, opciones), {
    hoy,
    aplicarDesde: ejercicio === anio ? aplicarDesde : undefined,
  });
}

const vencidas = (filas: FilaPlan[], ids: string[], hoy: string) => {
  const set = new Set(ids);
  return filas.filter((f) => set.has(f.id) && fechaVencimientoModelo(f.codigo, f.ejercicio, f.periodo) < hoy).length;
};

/**
 * Calendario de un ejercicio tal como quedaria con esas opciones, a partir de
 * las filas que ya existen (no escribe nada): las presentadas, omitidas o
 * editadas a mano y las de periodos ya empezados se quedan como estan; se
 * quitan y se añaden las que cambiarian (planCambioCalendario). Sin filas, el
 * calendario entero (se creara asi al abrir el ejercicio). Un año pasado no cambia.
 */
export async function calendarioResultante(
  companyId: string,
  ejercicio: number,
  opciones: OpcionesCalendario,
  hoy: string,
  aplicarDesde?: string,
): Promise<{ modelos: ModeloPrevisto[] } & Omit<CambioCalendario, 'ejercicio'>> {
  const anio = Number(hoy.slice(0, 4));
  const filas: FilaPlan[] = await prisma.modeloImpuesto.findMany({
    where: { companyId, ejercicio },
    select: { id: true, codigo: true, ejercicio: true, periodo: true, estado: true, origen: true },
  });
  // Lo pendiente de periodos que acaban antes del inicio en la app (indicado o
  // deducido) no sale: no se creara ni cuenta como pendiente.
  const { inicioEnApp } = await datosCalendarioEmpresa(companyId);
  const sinAnteriores = (m: ModeloPrevisto) => !pendienteAntesDelInicio({ ejercicio, periodo: m.periodo, estado: m.estado }, inicioEnApp);
  if (!filas.length) {
    const aplicadoDesde = ejercicio >= anio ? `${ejercicio}-01-01` : null;
    return { aplicadoDesde, modelos: vistaCalendario(ejercicio, opciones, hoy).filter(sinAnteriores), borradas: 0, creadas: 0, borradasVencidas: 0 };
  }
  const plan = ejercicio >= anio ? planDelEjercicio(ejercicio, filas, opciones, hoy, aplicarDesde) : { aplicadoDesde: null, borrar: [], crear: [] };
  const borrar = new Set(plan.borrar);
  const modelos = [
    ...filas.filter((f) => !borrar.has(f.id)).map((f) => aPrevisto(f, hoy)),
    ...plan.crear.map(({ codigo, periodo }) => aPrevisto({ codigo, ejercicio, periodo, estado: 'vigente' }, hoy)),
  ]
    .filter(sinAnteriores)
    .sort(porVencimiento);
  return {
    aplicadoDesde: plan.aplicadoDesde,
    modelos,
    borradas: plan.borrar.length,
    creadas: plan.crear.length,
    borradasVencidas: vencidas(filas, plan.borrar, hoy),
  };
}

/**
 * Aplica las opciones del calendario a los ejercicios del año en curso en
 * adelante que ya tienen filas. Las presentadas, omitidas o editadas a mano no
 * se tocan, ni los periodos que ya han empezado (salvo `aplicarDesde`, solo en
 * el año en curso); el cambio empieza en el primer trimestre libre
 * (domain/calendarioFiscal, planCambioCalendario). Los años pasados no cambian.
 * Devuelve el cambio del año en curso y de los siguientes que tengan filas.
 * Con `tx`, todo va en esa transaccion; sin el, cada ejercicio en la suya.
 */
export async function aplicarCambioCalendario(
  companyId: string,
  opciones: OpcionesCalendario,
  hoy: string,
  aplicarDesde?: string,
  tx?: TransaccionBD,
): Promise<CambioCalendario[]> {
  const anio = Number(hoy.slice(0, 4));
  const filas = await (tx ?? prisma).modeloImpuesto.findMany({
    where: { companyId, ejercicio: { gte: anio } },
    select: { id: true, codigo: true, ejercicio: true, periodo: true, estado: true, origen: true },
  });
  const ejercicios = [...new Set([anio, ...filas.map((f) => f.ejercicio)])].sort((a, b) => a - b);
  const out: CambioCalendario[] = [];
  for (const ejercicio of ejercicios) {
    const existentes = filas.filter((f) => f.ejercicio === ejercicio);
    if (!existentes.length) {
      // Sin filas todavia: se crearan con los ajustes nuevos al abrir el ejercicio.
      out.push({ ejercicio, aplicadoDesde: `${ejercicio}-01-01`, borradas: 0, creadas: 0, borradasVencidas: 0 });
      continue;
    }
    const plan = planDelEjercicio(ejercicio, existentes, opciones, hoy, aplicarDesde);
    if (plan.borrar.length || plan.crear.length) {
      // Solo las que siguen sin presentar, sin omitir y sin editar a mano.
      const borrar = {
        where: { companyId, id: { in: plan.borrar }, estado: 'vigente', OR: [{ origen: null }, { origen: { not: 'manual-mixto' } }] },
      };
      const crear = {
        data: plan.crear.map(({ codigo, periodo }: EntradaCalendario) => ({ companyId, codigo, ejercicio, periodo, estado: 'vigente' })),
        skipDuplicates: true,
      };
      if (tx) {
        await tx.modeloImpuesto.deleteMany(borrar);
        await tx.modeloImpuesto.createMany(crear);
      } else {
        await prisma.$transaction([prisma.modeloImpuesto.deleteMany(borrar), prisma.modeloImpuesto.createMany(crear)]);
      }
    }
    out.push({
      ejercicio,
      aplicadoDesde: plan.aplicadoDesde,
      borradas: plan.borrar.length,
      creadas: plan.crear.length,
      borradasVencidas: vencidas(existentes, plan.borrar, hoy),
    });
  }
  return out;
}

const PREFIJO_VIRTUAL = 'cal-';

/** Id de una fila del calendario que aun no existe. */
export const idVirtual = (codigo: string, ejercicio: number, periodo: string) => `${PREFIJO_VIRTUAL}${codigo}-${ejercicio}-${periodo}`;

function filaVirtual(companyId: string, codigo: string, ejercicio: number, periodo: string): FilaModelo {
  return { id: idVirtual(codigo, ejercicio, periodo), companyId, codigo, ejercicio, periodo, estado: 'vigente', casillas: null, datos: null, origen: null };
}

/** Modelo, ejercicio y periodo de un id virtual (null si no lo es o no esta en el calendario de la empresa). */
async function deIdVirtual(companyId: string, modeloId: string): Promise<{ codigo: string; ejercicio: number; periodo: string } | null> {
  const m = /^cal-(\d{3})-(\d{4})-([0-9A-Z]{2})$/.exec(modeloId);
  if (!m) return null;
  const [, codigo, ej, periodo] = m;
  const ejercicio = Number(ej);
  if (!(await esEmpresaEspanolaFiscal(companyId))) return null;
  // Tambien los anteriores al inicio en la app: se pueden abrir, solo que no se crean ni cuentan como pendientes.
  const deseado = await calendarioDeEmpresa(companyId, ejercicio, { respetarInicio: false });
  return deseado.some((d) => d.codigo === codigo && d.periodo === periodo) ? { codigo, ejercicio, periodo } : null;
}

const filaDeBD = <T extends { casillas: unknown; datos: unknown }>(f: T) => ({ ...f, casillas: (f.casillas as Casillas | null) ?? null, datos: f.datos ?? null });

/** Fila de un modelo por su id. Solo lee: un id virtual sin fila se devuelve vacio, sin crearla. */
async function cargarFila(companyId: string, modeloId: string): Promise<FilaModelo> {
  if (modeloId.startsWith(PREFIJO_VIRTUAL)) {
    const v = await deIdVirtual(companyId, modeloId);
    if (!v) throw notFound('Modelo de impuesto no encontrado.');
    const f = await prisma.modeloImpuesto.findUnique({ where: { companyId_codigo_ejercicio_periodo: { companyId, ...v } } });
    return f ? filaDeBD(f) : filaVirtual(companyId, v.codigo, v.ejercicio, v.periodo);
  }
  const f = await prisma.modeloImpuesto.findUnique({ where: { id: modeloId } });
  if (!f || f.companyId !== companyId) throw notFound('Modelo de impuesto no encontrado.');
  return filaDeBD(f);
}

/**
 * Transaccion que cambia filas de ModeloImpuesto (tambien la de los ajustes fiscales). READ COMMITTED: tras esperar el bloqueo de la
 * fila se relee lo ultimo confirmado (en TiDB una lectura normal veria la foto del inicio). Se repite
 * entera si otra peticion a la vez ha creado la misma fila o la base la aborta para dejar pasar a otra.
 */
export const enTransaccion = <T>(fn: (tx: TransaccionBD) => Promise<T>): Promise<T> =>
  conReintentoConflicto(() => conReintento(() => prisma.$transaction(fn, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted })));

/**
 * La fila leida antes con cargarFila, bloqueada y releida para cambiarla; si aun no existia (id
 * virtual), se crea vigente aqui, en la misma transaccion que el cambio.
 */
async function filaParaCambiar(tx: TransaccionBD, leida: FilaModelo): Promise<FilaModelo> {
  const { companyId, codigo, ejercicio, periodo } = leida;
  await tx.$queryRaw`SELECT id FROM ModeloImpuesto WHERE companyId = ${companyId} AND codigo = ${codigo} AND ejercicio = ${ejercicio} AND periodo = ${periodo} FOR UPDATE`;
  const f = await tx.modeloImpuesto.findUnique({ where: { companyId_codigo_ejercicio_periodo: { companyId, codigo, ejercicio, periodo } } });
  if (f) return filaDeBD(f);
  if (!leida.id.startsWith(PREFIJO_VIRTUAL)) throw notFound('Modelo de impuesto no encontrado.');
  return filaDeBD(await tx.modeloImpuesto.create({ data: { companyId, codigo, ejercicio, periodo, estado: 'vigente' } }));
}

async function guardarFila(tx: TransaccionBD, fila: FilaModelo): Promise<void> {
  await tx.modeloImpuesto.update({
    where: { id: fila.id },
    data: {
      estado: fila.estado,
      casillas: (fila.casillas ?? undefined) as never,
      datos: (fila.datos ?? undefined) as never,
      origen: fila.origen,
      // undefined no toca la columna; null la vacía.
      justificanteRef: fila.justificanteRef,
      justificanteNombre: fila.justificanteNombre,
    },
  });
}

/** D37: el rastro de un cambio en un modelo, en su misma transaccion (sin `actor`, un proceso interno, no se deja). */
async function rastroModelo(tx: TransaccionBD, actor: string | undefined, companyId: string, action: string, resourceId: string, meta: Record<string, unknown>): Promise<void> {
  if (!actor) return;
  await registrarAuditoriaEnTransaccion(tx, { userId: actor, companyId, action, resourceType: 'MODELO_IMPUESTO', resourceId, meta });
}

/** B9-5-08: valor de una casilla para la auditoria (un IBAN escrito en una casilla va tapado). */
const valorDeRastro = (v: unknown): unknown => (typeof v === 'string' ? enmascararIbanEnTexto(v) : v ?? null);

/**
 * B9-5-08: casillas de `claves` que no valen lo mismo antes que despues, con los dos valores.
 * D20: se comparan las guardadas (con el IBAN entero: dos cuentas pueden verse igual tapadas)
 * y se tapan solo al escribirlas.
 */
function casillasCambiadas(claves: string[], antes: Record<string, unknown>, despues: Record<string, unknown>): Record<string, { antes: unknown; despues: unknown }> {
  const cambios: Record<string, { antes: unknown; despues: unknown }> = {};
  const a = casillasParaPantalla(antes);
  const d = casillasParaPantalla(despues);
  for (const k of claves) {
    if ((antes[k] ?? null) !== (despues[k] ?? null)) cambios[k] = { antes: valorDeRastro(a[k]), despues: valorDeRastro(d[k]) };
  }
  return cambios;
}

/** Las casillas de una fila tal como han quedado guardadas, para el rastro. */
const casillasEnBD = async (tx: TransaccionBD, id: string): Promise<Casillas> =>
  ((await tx.modeloImpuesto.findUniqueOrThrow({ where: { id }, select: { casillas: true } })).casillas as Casillas | null) ?? {};

/** Fila sin presentar ni omitir de un periodo que acaba antes del inicio en la app. */
function pendienteAntesDelInicio(f: Pick<FilaModelo, 'ejercicio' | 'periodo' | 'estado'>, inicioEnApp: string | null): boolean {
  return (f.estado === 'vigente' || f.estado === 'expirado') && antesDelInicio(f.ejercicio, f.periodo, inicioEnApp);
}

function aResumen(f: FilaModelo, hoy: string): ModeloImpuestoResumen {
  const fechaVencimiento = fechaVencimientoModelo(f.codigo, f.ejercicio, f.periodo);
  const fechaDomiciliacion = fechaDomiciliacionModelo(f.codigo, f.ejercicio, f.periodo);
  const dias = Math.round((new Date(fechaVencimiento).getTime() - new Date(hoy).getTime()) / 86400000);
  // estado derivado: 'vigente'/'expirado' se calculan por fecha; omitido/presentado son pegajosos
  let estado = f.estado as EstadoModeloImpuesto;
  if (estado === 'vigente' || estado === 'expirado') estado = dias >= 0 ? 'vigente' : 'expirado';
  // 2026 (anual), 2026Q1 (trimestre) o 2026-05 (mes).
  const etiqueta =
    f.periodo === '0A' ? String(f.ejercicio) : /^\d{2}$/.test(f.periodo) || /^[1-3]P$/.test(f.periodo) ? `${f.ejercicio}-${f.periodo}` : `${f.ejercicio}Q${f.periodo[0]}`;
  return {
    id: f.id,
    companyId: f.companyId,
    codigo: f.codigo,
    descripcion:
      f.codigo === '303' && /^\d{2}$/.test(f.periodo) ? 'IVA — autoliquidación mensual' : DESCRIPCIONES[f.codigo] ?? `Modelo ${f.codigo}`,
    ejercicio: f.ejercicio,
    periodo: f.periodo,
    periodoEtiqueta: etiqueta,
    estado,
    fechaVencimiento,
    ...(fechaDomiciliacion ? { fechaDomiciliacion } : {}),
    diasHastaVencimiento: dias >= 0 ? dias : undefined,
    diasDesdeVencimiento: dias < 0 ? -dias : undefined,
    tieneBorrador: !!f.casillas,
    tieneJustificante: !!f.justificanteRef,
    origen: (f.origen as 'autorrelleno' | 'manual-mixto' | 'fuera-app' | null) ?? undefined,
    ...(RELLENO_MANUAL.has(f.codigo) ? { rellenoManual: true } : {}),
  };
}

// --- 1) Lista y estados ---

export async function listarModelosImpuesto(
  companyId: string,
  ejercicio: number,
  tab: 'activos' | 'omitidos' | 'presentados' = 'activos',
  hoy: string = hoyEspana(),
): Promise<ModeloImpuestoResumen[]> {
  // Empresa no establecida en Espana: sin modelos de la AEAT ni calendario.
  if (!(await esEmpresaEspanolaFiscal(companyId))) return [];
  // La excepcion de B6 (ver arriba): las filas vacias del calendario.
  await asegurarCalendario(companyId, ejercicio);
  const rows = await prisma.modeloImpuesto.findMany({ where: { companyId, ejercicio } });
  const filas: FilaModelo[] = rows.map((f) => ({ ...f, casillas: (f.casillas as Casillas | null) ?? null, datos: f.datos ?? null }));
  // Lo que acaba antes del inicio en la app y sigue sin presentar no cuenta
  // como pendiente: lo presento otro (la gestoria) antes de usar la app.
  const { inicioEnApp } = await datosCalendarioEmpresa(companyId);
  const resumenes = filas.filter((f) => !pendienteAntesDelInicio(f, inicioEnApp)).map((f) => aResumen(f, hoy));
  const filtro: Record<typeof tab, (r: ModeloImpuestoResumen) => boolean> = {
    activos: (r) => r.estado === 'vigente' || r.estado === 'expirado',
    omitidos: (r) => r.estado === 'omitido',
    presentados: (r) => r.estado === 'presentado',
  };
  return resumenes.filter(filtro[tab]).sort((a, b) => a.fechaVencimiento.localeCompare(b.fechaVencimiento) || a.codigo.localeCompare(b.codigo));
}

/** Graba (o no) el rastro de un cambio de estado en su transaccion, segun lo que habia antes. */
type RastroEstado = (tx: TransaccionBD, r: ModeloImpuestoResumen, antes: Pick<FilaModelo, 'estado' | 'origen'>) => Promise<void>;

async function cambiarEstado(
  companyId: string,
  modeloId: string,
  estado: EstadoModeloImpuesto,
  rastro: RastroEstado,
): Promise<ModeloImpuestoResumen> {
  const leida = await cargarFila(companyId, modeloId);
  return enTransaccion(async (tx) => {
    const fila = await filaParaCambiar(tx, leida);
    const antes = { estado: fila.estado, origen: fila.origen };
    fila.estado = estado;
    // Deshacer «presentado fuera de la app» lo deja como estaba: sin origen ni
    // justificante (ARI-11). El fichero no se borra del almacenamiento.
    if (estado === 'vigente' && fila.origen === ORIGEN_FUERA_APP) {
      fila.origen = null;
      fila.justificanteRef = null;
      fila.justificanteNombre = null;
    }
    await guardarFila(tx, fila);
    const r = aResumen(fila, hoyEspana());
    await rastro(tx, r, antes);
    return r;
  });
}

/** Rastro de omitir o recuperar: solo si el estado cambia (repetirlo no deja otra fila). */
const rastroSiCambia = (action: string, estado: EstadoModeloImpuesto, actor?: string): RastroEstado => async (tx, r, antes) => {
  if (antes.estado === estado) return;
  await rastroModelo(tx, actor, r.companyId, action, r.id, { codigo: r.codigo, ejercicio: r.ejercicio, periodo: r.periodo, estadoAntes: antes.estado });
};

export const omitirModelo = (companyId: string, modeloId: string, actor?: string) =>
  cambiarEstado(companyId, modeloId, 'omitido', rastroSiCambia('MODELO_OMITIR', 'omitido', actor));
/** Recupera un omitido: vuelve a vigente/expirado (se deriva por fecha). */
export const recuperarModeloOmitido = (companyId: string, modeloId: string, actor?: string) =>
  cambiarEstado(companyId, modeloId, 'vigente', rastroSiCambia('MODELO_RECUPERAR', 'vigente', actor));
/**
 * Marca como presentado sin historial: solo para los modelos que no lo tienen
 * (130) o sin la tabla de declaraciones (tests). Los demas pasan por
 * declaracionesAeat/presentar (congelan su instantanea). El justificante solo queda
 * en el rastro: por eso repetirlo (p. ej. con el numero corregido) deja otra fila.
 */
export const marcarModeloListoParaPresentar = (companyId: string, modeloId: string, justificante?: Justificante, actor?: string) =>
  cambiarEstado(companyId, modeloId, 'presentado', (tx, r) =>
    rastroModelo(tx, actor, companyId, 'MODELO_LISTO_PRESENTAR', modeloId, { codigo: r.codigo, periodo: r.periodoEtiqueta, justificante }),
  );

/** Modelo, ejercicio, periodo, estado y origen de una fila por su id (tambien virtual). Solo lee. */
export async function filaPorId(
  companyId: string,
  modeloId: string,
): Promise<Pick<FilaModelo, 'id' | 'codigo' | 'ejercicio' | 'periodo' | 'estado' | 'origen'>> {
  const f = await cargarFila(companyId, modeloId);
  return { id: f.id, codigo: f.codigo, ejercicio: f.ejercicio, periodo: f.periodo, estado: f.estado, origen: f.origen };
}

// --- Presentado fuera de la app (spec arranque-2027, B.8) ---

/** Origen de las filas que se marcaron como presentadas fuera de la app. */
export const ORIGEN_FUERA_APP = 'fuera-app';

/** Tamaño máximo del justificante: el límite de una petición en Vercel. */
export const MAX_JUSTIFICANTE_FUERA_APP = 4 * 1024 * 1024;

/** Justificante que llega con «presentado fuera de la app» (ARI-11). */
export interface JustificanteFueraApp {
  buffer: Buffer;
  /** Nombre que manda el cliente: se sanea antes de usarlo. */
  nombre: string;
}

/** El justificante tiene que ser un PDF (cabecera %PDF-) de 4 MB como mucho. */
function comprobarJustificantePdf(buf: Buffer): void {
  if (buf.length > MAX_JUSTIFICANTE_FUERA_APP) throw badRequest('El justificante ocupa más de 4 MB.', { campo: 'justificante' });
  if (buf.length < 5 || buf.subarray(0, 5).toString('latin1') !== '%PDF-') {
    throw badRequest('El justificante tiene que ser un PDF.', { campo: 'justificante' });
  }
}

/**
 * Marca un modelo como presentado fuera de la app (por la gestoría o en la
 * sede, sin pasar por la app): deja de contar como pendiente. No guarda
 * historial ni instantánea, y no toca sus casillas: el 390, el 190 y el 303
 * siguiente, al no tener lo presentado, lo calculan como siempre. Se puede
 * adjuntar, de forma opcional, el justificante en PDF (ARI-11); se comprueba
 * antes de cambiar nada. «No presentado» lo deshace. 409 si ya está presentado.
 * El fichero se sube antes de la transacción, con nombre propio de esta petición:
 * si el cambio no se guarda (D37: tampoco si falla su rastro), se borra.
 */
export async function marcarPresentadoFueraApp(
  companyId: string,
  modeloId: string,
  justificante?: JustificanteFueraApp,
  actor?: string,
): Promise<ModeloImpuestoResumen> {
  if (justificante) comprobarJustificantePdf(justificante.buffer);
  const leida = await cargarFila(companyId, modeloId);
  const exigirSinPresentar = (f: FilaModelo) => {
    if (f.estado === 'presentado') throw conflict(`El ${f.codigo} de ${aResumen(f, hoyEspana()).periodoEtiqueta} ya está marcado como presentado.`);
  };
  exigirSinPresentar(leida);
  let ref: string | null = null;
  let nombre: string | null = null;
  if (justificante) {
    nombre = nombreSeguro(justificante.nombre);
    const key = `impuestos/justificantes/${nombreSeguro(companyId)}/${leida.ejercicio}/${leida.codigo}-${leida.periodo}/${randomUUID()}-${nombre}`;
    ref = await putObject(key, justificante.buffer, 'application/pdf');
  }
  try {
    return await enTransaccion(async (tx) => {
      const fila = await filaParaCambiar(tx, leida);
      // Dos a la vez: se vuelve a mirar con la fila bloqueada.
      exigirSinPresentar(fila);
      fila.justificanteRef = ref;
      fila.justificanteNombre = nombre;
      fila.estado = 'presentado';
      fila.origen = ORIGEN_FUERA_APP;
      await guardarFila(tx, fila);
      const r = aResumen(fila, hoyEspana());
      await rastroModelo(tx, actor, companyId, 'MODELO_PRESENTADO_FUERA_APP', r.id, { codigo: r.codigo, periodo: r.periodoEtiqueta, justificante: !!r.tieneJustificante });
      return r;
    });
  } catch (e) {
    if (ref) {
      const subido = ref;
      await borrarFicheroSuelto(subido, () => prisma.modeloImpuesto.count({ where: { companyId, justificanteRef: subido } }));
    }
    throw e;
  }
}

/**
 * Justificante adjuntado al marcar el modelo como presentado fuera de la app
 * (ARI-11). 404 si el modelo es de otra empresa o no tiene justificante.
 */
export async function descargarJustificanteFueraApp(companyId: string, modeloId: string): Promise<{ nombre: string; contenido: Buffer }> {
  const fila = await cargarFila(companyId, modeloId);
  if (fila.origen !== ORIGEN_FUERA_APP || !fila.justificanteRef) throw notFound('Este modelo no tiene justificante adjunto.');
  return { nombre: fila.justificanteNombre || 'justificante.pdf', contenido: await getObject(fila.justificanteRef) };
}

/**
 * Marca como presentados fuera de la app todos los modelos del ejercicio cuyo
 * periodo ya ha terminado y siguen sin presentar ni omitir (también los
 * anteriores al inicio en la app). Los que aún no tienen fila se crean ya
 * presentados. Los periodos sin terminar no se tocan: todavía no se pueden
 * presentar. Devuelve los que ha marcado (si no queda ninguno por marcar, no hay
 * cambio ni rastro).
 */
export async function marcarEjercicioPresentadoFueraApp(
  companyId: string,
  ejercicio: number,
  hoy: string = hoyEspana(),
  actor?: string,
): Promise<{ ejercicio: number; marcados: ModeloImpuestoResumen[] }> {
  if (!(await esEmpresaEspanolaFiscal(companyId))) throw conflict(MENSAJE_SIN_MODELOS);
  const terminado = (periodo: string) => (rangoPeriodo(ejercicio, periodo)?.fin ?? '9999-12-31') < hoy;
  const deseado = (await calendarioDeEmpresa(companyId, ejercicio, { respetarInicio: false })).filter((e) => terminado(e.periodo));
  const marcados = await enTransaccion(async (tx) => {
    // Bloqueadas: dos peticiones a la vez no marcan (ni anotan) dos veces lo mismo.
    await tx.$queryRaw`SELECT id FROM ModeloImpuesto WHERE companyId = ${companyId} AND ejercicio = ${ejercicio} FOR UPDATE`;
    const existentes = await tx.modeloImpuesto.findMany({ where: { companyId, ejercicio }, select: { id: true, codigo: true, periodo: true, estado: true } });
    const pendientes = existentes.filter((f) => f.estado === 'vigente' && terminado(f.periodo)).map((f) => f.id);
    if (pendientes.length) {
      await tx.modeloImpuesto.updateMany({ where: { companyId, id: { in: pendientes }, estado: 'vigente' }, data: { estado: 'presentado', origen: ORIGEN_FUERA_APP } });
    }
    const nuevos = filasQueFaltan(ejercicio, deseado, existentes);
    const creados: string[] = [];
    for (const { codigo, periodo } of nuevos) {
      const f = await tx.modeloImpuesto.create({ data: { companyId, codigo, ejercicio, periodo, estado: 'presentado', origen: ORIGEN_FUERA_APP } });
      creados.push(f.id);
    }
    const ids = [...pendientes, ...creados];
    if (!ids.length) return [];
    const filas = await tx.modeloImpuesto.findMany({ where: { companyId, id: { in: ids } } });
    const hechos = filas
      .map((f) => aResumen(filaDeBD(f), hoy))
      .sort((a, b) => a.fechaVencimiento.localeCompare(b.fechaVencimiento) || a.codigo.localeCompare(b.codigo));
    await rastroModelo(tx, actor, companyId, 'EJERCICIO_PRESENTADO_FUERA_APP', String(ejercicio), { ejercicio, modelos: hechos.map((m) => `${m.codigo} ${m.periodoEtiqueta}`) });
    return hechos;
  });
  return { ejercicio, marcados };
}

/** true si la BD tiene la tabla del historial de declaraciones (no en los tests que la simulan). */
export const hayHistorialDeclaraciones = (): boolean => typeof (prisma as { declaracionAeat?: { findMany?: unknown } }).declaracionAeat?.findMany === 'function';
/**
 * "No presentado": vuelve a la lista principal (vigente/expirado por fecha). Deja rastro si estaba
 * marcado como presentado fuera de la app; con historial, lo anula declaraciones.service.
 */
export const marcarModeloNoPresentado = (companyId: string, modeloId: string, actor?: string) =>
  cambiarEstado(companyId, modeloId, 'vigente', async (tx, r, antes) => {
    if (antes.origen !== ORIGEN_FUERA_APP) return;
    await rastroModelo(tx, actor, companyId, 'MODELO_NO_PRESENTADO_FUERA_APP', r.id, { codigo: r.codigo, periodo: r.periodoEtiqueta });
  });

// --- 2) Detalle, autorrelleno y guardado manual ---

/**
 * Periodo fiscal de una fila del calendario: '0A' (anual), '1T'..'4T'
 * (trimestral) o '01'..'12' (mensual: 303 de quien esta en REDEME o el SII, y
 * 111/115 de las grandes empresas). Antes solo entendia '0A' y los trimestres:
 * una fila mensual rompia el detalle del modelo con un 500.
 */
export function periodoFiscalDe(fila: Pick<FilaModelo, 'ejercicio' | 'periodo'>): PeriodoFiscal {
  const ej = fila.ejercicio;
  const periodo = String(fila.periodo ?? '').toUpperCase();
  if (periodo === '0A') {
    return { ejercicio: ej, periodo: '0A', tipo: 'anual', fechaInicio: `${ej}-01-01`, fechaFin: `${ej}-12-31` };
  }
  const T: Record<string, [string, string]> = { '1T': ['01-01', '03-31'], '2T': ['04-01', '06-30'], '3T': ['07-01', '09-30'], '4T': ['10-01', '12-31'] };
  if (T[periodo]) {
    const [ini, fin] = T[periodo];
    return { ejercicio: ej, periodo, tipo: 'trimestral', fechaInicio: `${ej}-${ini}`, fechaFin: `${ej}-${fin}` };
  }
  if (/^(0[1-9]|1[0-2])$/.test(periodo)) {
    const mes = Number(periodo);
    const ultimo = new Date(Date.UTC(ej, mes, 0)).getUTCDate(); // dia 0 del mes siguiente = ultimo de este
    return { ejercicio: ej, periodo, tipo: 'mensual', fechaInicio: `${ej}-${periodo}-01`, fechaFin: `${ej}-${periodo}-${String(ultimo).padStart(2, '0')}` };
  }
  // Pagos fraccionados del 202: acumulados desde el 1 de enero.
  const P: Record<string, string> = { '1P': '03-31', '2P': '09-30', '3P': '11-30' };
  if (P[periodo]) return { ejercicio: ej, periodo, tipo: 'trimestral', fechaInicio: `${ej}-01-01`, fechaFin: `${ej}-${P[periodo]}` };
  throw badRequest(`Periodo no válido: "${fila.periodo}". Usa 0A (anual), 1T a 4T (trimestres), 01 a 12 (meses) o 1P a 3P (pagos fraccionados).`);
}

/** Configuracion de la empresa para el autorrelleno (NIF, razon social, IBAN). */
export async function configuracionEmpresa(companyId: string): Promise<Casillas> {
  const out: Casillas = {};
  // Los datos de la sociedad que guarda la app (Registro Mercantil > Datos para
  // la memoria). SOB-03: ya no hay respaldo en FacturaScripts.
  const legal = await prisma.legalConfig.findUnique({ where: { companyId } });
  out.config_nif = legal?.nif ?? null;
  out.config_razon_social = legal?.denominacion ?? null;
  const cuentas = await listarCuentasBancarias(companyId);
  out.config_iban = cuentas.find((c) => c.activa)?.iban ?? null;
  // TODO: VAT intracomunitario (ROI), recargo de equivalencia y OSS desde la
  // configuracion fiscal de la empresa cuando se modele.
  return out;
}

/**
 * Calcula las CASILLAS OFICIALES de un modelo para un periodo, sin necesidad de
 * fila en BD (reutilizado por autorrellenar y por GET /impuestos/calculate).
 */
export async function calcularCasillasModelo(
  companyId: string,
  codigo: string,
  ejercicio: number,
  periodoStr: string,
): Promise<{ casillas: Casillas; datos: unknown }> {
  const fila: FilaModelo = { id: '', companyId, codigo, ejercicio, periodo: periodoStr, estado: 'vigente', casillas: null, datos: null, origen: null };
  return calcularCasillas(companyId, fila);
}

/** Mapea el calculo de cada modelo a casillas planas + guarda los datos para el TXT. */
async function calcularCasillas(companyId: string, fila: FilaModelo): Promise<{ casillas: Casillas; datos: unknown }> {
  const periodo = periodoFiscalDe(fila);
  // Los de IVA (303/349/390/347) lo comprueban por periodo en impuestosCalculo.
  // El 190 (resumen anual de retenciones, de nominas) tampoco.
  if (['111', '115', '190', '200'].includes(fila.codigo) && !(await esEmpresaEspanolaFiscal(companyId))) {
    throw badRequest(MENSAJE_SIN_MODELOS);
  }
  switch (fila.codigo) {
    case '303': {
      // Mismo calculo que la pantalla del 303 y el fichero: las cuotas a
      // compensar salen del 303 del periodo anterior.
      const { importe } = await cuotasACompensar303(companyId, periodo);
      const d = await calcularModelo303(companyId, periodo, importe);
      return { casillas: casillasGuardadas303(d), datos: datosGuardados303(d) };
    }
    case '390': {
      const d = await calcularModelo390(companyId, fila.ejercicio);
      const v = d.volumen;
      return {
        casillas: {
          cuota_devengada: d.totalCuotaDevengada,
          cuota_deducible: d.totalCuotaDeducible,
          resultado_anual: d.resultadoAnual,
          volumen_operaciones: d.volumenOperaciones,
          '103_entregas_intracomunitarias': v?.intracomunitarias ?? 0,
          '104_exportaciones_exentas_con_deduccion': v?.exportacionesYExentasConDeduccion ?? 0,
          '105_exentas_sin_deduccion': v?.exentasSinDeduccion ?? 0,
          '110_no_sujetas_localizacion': v?.noSujetas ?? 0,
          '125_inversion_sujeto_pasivo': v?.isp ?? 0,
          '108_total_volumen': v?.total ?? d.volumenOperaciones,
          ...(d.advertencias?.length ? { advertencias: d.advertencias.join(' · ') } : {}),
        },
        datos: d,
      };
    }
    case '347': {
      const d = await calcularModelo347(companyId, fila.ejercicio);
      return {
        casillas: {
          num_declarados: d.operaciones.length,
          importe_total: d.operaciones.reduce((a, o) => a + o.baseAnual, 0),
        },
        datos: d,
      };
    }
    case '349': {
      // Borrador con el diseno oficial: las mismas cifras que el fichero.
      const b = await calcularBorrador349(companyId, fila.ejercicio, fila.periodo);
      const leido = Object.fromEntries((b.pantalla?.declarante ?? []).map((c) => [c.id, c.valor]));
      return {
        casillas: {
          num_operadores: b.entrada.operadores.length,
          total_base: Number(leido.importeOperaciones ?? 0),
          num_rectificaciones: b.entrada.rectificaciones?.length ?? 0,
          importe_rectificaciones: Number(leido.importeRectificaciones ?? 0),
          ...(b.errores.length || b.avisos.length ? { advertencias: [...b.errores, ...b.avisos].join(' · ') } : {}),
        },
        datos: { entrada: b.entrada },
      };
    }
    case '180': {
      const b = await calcularBorrador180(companyId, fila.ejercicio);
      return {
        casillas: {
          num_perceptores: b.entrada.perceptores.length,
          base_retenciones: b.cuadre.base180,
          retenciones: b.cuadre.retenciones180,
          ...(b.errores.length || b.avisos.length ? { advertencias: [...b.errores, ...b.avisos].join(' · ') } : {}),
        },
        datos: { entrada: b.entrada },
      };
    }
    case '202': {
      const b = await calcularBorrador202(companyId, fila.ejercicio, fila.periodo);
      return {
        casillas: {
          '01': b.entrada.casillas['01'] ?? 0,
          '02': b.entrada.casillas['02'] ?? 0,
          '03': b.entrada.casillas['03'] ?? 0,
          ...(b.errores.length || b.avisos.length ? { advertencias: [...b.errores, ...b.avisos].join(' · ') } : {}),
        },
        datos: { entrada: b.entrada },
      };
    }
    case '111': {
      // Las 30 casillas del formulario oficial (las que la app no calcula, a 0).
      const d = await calcularModelo111(companyId, periodo);
      return { casillas: casillasAGuardadas('111', casillasDeDatos111(d)), datos: d };
    }
    case '115': {
      const d = await calcularModelo115(companyId, periodo);
      return { casillas: casillasAGuardadas('115', casillasDeDatos115(d)), datos: d };
    }
    case '190': {
      // Solo totales: el detalle por perceptor lleva datos de los trabajadores y
      // se ve en Nominas (nominas:read). Misma fuente que el 111.
      const m = await calcularModelo190(companyId, fila.ejercicio);
      return {
        casillas: {
          num_percepciones: m.totales.registros,
          num_perceptores: m.totales.perceptores,
          importe_percepciones: m.totales.percepciones,
          retenciones_ingresos_cuenta: m.totales.retenciones,
          suma_111_del_ano: m.cuadre111.total,
          cuadra_con_111: m.cuadre111.coincide ? 'si' : 'no',
        },
        // El desglose por trimestres son totales (sin datos de cada perceptor).
        datos: { ejercicio: m.ejercicio, totales: m.totales, cuadre111: m.cuadre111, desglose: m.desglose, avisos: m.avisos },
      };
    }
    case '200': {
      // Mismo cálculo que el borrador oficial (/impuestos/borradores/200) y el
      // fichero: tipo por la cifra de negocios del año anterior, BIN y pagos a
      // cuenta (FIS-09). Antes salía de calcularModelo200, con un 25 % fijo.
      const b = await borrador200(companyId, fila.ejercicio);
      const l = b.liquidacion;
      return {
        casillas: {
          resultado_contable: l.resultadoAntesImpuestos,
          base_imponible: l.baseImponible,
          tipo_gravamen: l.tipo.tramos.map((t) => t.tipo).join('/'),
          cuota_integra: l.cuotaIntegra,
          cuota_liquida: l.cuotaLiquida,
          cuota_a_depositar: l.resultado,
          ...(b.errores.length || b.advertencias.length ? { advertencias: [...b.errores, ...b.advertencias].join(' · ') } : {}),
        },
        datos: { liquidacion: l, cifraNegociosAnterior: b.cifraNegociosAnterior ?? null },
      };
    }
    case '130':
      throw badRequest(MENSAJE_130_MANUAL);
    default:
      throw badRequest(`Autorrelleno no soportado para el modelo ${fila.codigo}.`);
  }
}

export async function obtenerDetalleModelo(companyId: string, modeloId: string): Promise<ModeloImpuestoDetalle> {
  const fila = await cargarFila(companyId, modeloId);
  return {
    resumen: aResumen(fila, hoyEspana()),
    ficha: fichaModelo(fila.codigo),
    // D20: es lo que se ENSEÑA (pantalla y copia PDF informativa): el IBAN de la empresa, tapado.
    // Lo guardado y los ficheros oficiales (que leen la fila, no este detalle) lo llevan entero.
    casillas: casillasParaPantalla(fila.casillas ?? {}),
    origen: (fila.origen as 'autorrelleno' | 'manual-mixto' | null) ?? 'autorrelleno',
  };
}

/**
 * "RECALCULAR IMPORTES" (video): autorrellena las casillas desde la contabilidad
 * + configuracion (NIF/IBAN) y GUARDA AUTOMATICAMENTE. PISA cualquier edicion
 * manual previa (origen vuelve a 'autorrelleno'): entonces queda en el rastro
 * que casillas han cambiado (B9-5-08). Se calcula antes de la transaccion.
 */
export async function autorrellenarModelo(companyId: string, modeloId: string, actor?: string): Promise<ModeloImpuestoDetalle> {
  const leida = await cargarFila(companyId, modeloId);
  const exigirAbierto = (f: FilaModelo) => {
    if (f.estado === 'presentado' || f.estado === 'omitido') throw forbidden(`No puedes recalcular un modelo ${f.estado}. Contacta administración.`);
  };
  exigirAbierto(leida);

  const [{ casillas, datos }, config] = await Promise.all([calcularCasillas(companyId, leida), configuracionEmpresa(companyId)]);
  const id = await enTransaccion(async (tx) => {
    const fila = await filaParaCambiar(tx, leida);
    exigirAbierto(fila);
    const antes = { origen: fila.origen, casillas: fila.casillas ?? {} };
    // Las opciones del borrador no son importes y se conservan: las del 111, 115
    // y 190 (opcion_*: forma de pago, complementaria) y las del 349, 180 y 202
    // (opc_*: complementaria, base a mano...).
    const opciones = Object.fromEntries(Object.entries(fila.casillas ?? {}).filter(([k]) => esOpcion(k)));
    fila.casillas = { ...conservarOpciones(fila.casillas), ...casillas, ...config, ...opciones };
    fila.datos = datos;
    fila.origen = 'autorrelleno';
    await guardarFila(tx, fila); // guardado automatico del autorrelleno
    if (antes.origen === 'manual-mixto') {
      const despues = await casillasEnBD(tx, fila.id);
      await rastroModelo(tx, actor, companyId, 'MODELO_RECALCULAR', fila.id, {
        codigo: fila.codigo,
        ejercicio: fila.ejercicio,
        periodo: fila.periodo,
        origenAntes: antes.origen,
        casillas: casillasCambiadas([...new Set([...Object.keys(antes.casillas), ...Object.keys(despues)])], antes.casillas, despues),
      });
    }
    return fila.id;
  });
  return obtenerDetalleModelo(companyId, id);
}

/**
 * "GUARDAR" (video): aplica cambios manuales sobre las casillas actuales y los
 * conserva (origen 'manual-mixto'). NO recalcula totales dependientes: si el
 * usuario cambia una casilla que suma en otra, debe ajustar el total a mano.
 * Un "Recalcular importes" posterior PIERDE estos cambios.
 */
export async function guardarModeloManual(
  companyId: string,
  modeloId: string,
  casillasParciales: Casillas,
  actor?: string,
): Promise<ModeloImpuestoDetalle> {
  const leida = await cargarFila(companyId, modeloId);
  const id = await enTransaccion(async (tx) => {
    const fila = await filaParaCambiar(tx, leida);
    await aplicarCasillasManuales(tx, fila, casillasParciales, actor);
    return fila.id;
  });
  return obtenerDetalleModelo(companyId, id);
}

async function aplicarCasillasManuales(tx: TransaccionBD, fila: FilaModelo, pedidas: Casillas, actor?: string): Promise<void> {
  if (fila.estado === 'presentado') {
    throw forbidden('Este modelo está presentado y sus casillas quedan como se presentaron: para cambiarlo, prepara una complementaria o una sustitutiva.');
  }
  const antes = { origen: fila.origen, casillas: fila.casillas ?? {} };
  let nuevas = pedidas;
  // D20: un IBAN tapado (el que enseña la pantalla) nunca se graba. Si es el del guardado
  // (un guardar de ida y vuelta), se conserva el guardado; si es otro, no se sabe cual es.
  if (esIbanTapado(pedidas.config_iban)) {
    const guardadoIban = antes.casillas.config_iban;
    if (enmascararIban(String(pedidas.config_iban)) !== enmascararIban(guardadoIban ? String(guardadoIban) : '')) {
      throw badRequest('El IBAN llega tapado y no es el de la cuenta guardada en el modelo: escribe el IBAN completo o elige la cuenta en Tesorería > Cuentas bancarias.', {
        codigo: 'IBAN_TAPADO',
        campo: 'config_iban',
      });
    }
    const { config_iban: _tapado, ...sinIban } = pedidas;
    void _tapado;
    // G2-04: si no llega nada más, no hay nada que cambiar: el modelo no pasa a editado a mano.
    if (!Object.keys(sinIban).length) return;
    nuevas = sinIban;
  }
  fila.casillas = { ...antes.casillas, ...nuevas };
  // Elegir la forma de pago o marcar la complementaria no es editar importes:
  // el modelo se sigue recalculando con la contabilidad.
  const soloOpciones = Object.keys(nuevas).length > 0 && Object.keys(nuevas).every(esOpcion);
  if (!soloOpciones) fila.origen = 'manual-mixto';
  await guardarFila(tx, fila);
  // B9-5-08: queda dicho que casillas han cambiado. Guardar lo mismo que ya habia no deja fila.
  const casillas = casillasCambiadas(Object.keys(pedidas), antes.casillas, await casillasEnBD(tx, fila.id));
  if (!Object.keys(casillas).length && antes.origen === fila.origen) return;
  await rastroModelo(tx, actor, fila.companyId, 'MODELO_EDITAR_CASILLAS', fila.id, {
    codigo: fila.codigo,
    ejercicio: fila.ejercicio,
    periodo: fila.periodo,
    origen: fila.origen ?? 'autorrelleno',
    casillas,
  });
}

// --- 3) TXT (diseno AEAT) y PDF ---

/**
 * Genera el TXT AEAT del modelo desde los DATOS del ultimo autorrelleno (si no
 * hay, recalcula al vuelo). OJO (documentado): las ediciones MANUALES de
 * casillas NO viajan al TXT — TODO mapear casillas->datos por modelo; hoy el
 * TXT refleja el autorrelleno, como indica la advertencia del propio video.
 */
// --- Modelo 303: borrador con el diseno oficial 2026 (pantalla y fichero) ---

/** Opciones del borrador del 303 que elige la persona en la pantalla. */
export interface OpcionesBorrador303 {
  /** Tipo de declaracion (I, U, C, D, N); sin el, el que toca por el resultado. */
  tipoDeclaracion?: string | null;
  /** Cuotas a compensar de periodos anteriores [110]; sin el, las del 303 anterior. */
  aCompensar?: number | null;
  /** Cuenta bancaria para domiciliar o para la devolucion; sin ella, la primera activa. */
  cuentaBancariaId?: string | null;
}

/**
 * Opciones del borrador desde la query (?tipoDeclaracion=D&aCompensar=120,50&cuentaBancariaId=...).
 * Lo vacio no cuenta; un importe a compensar que no es un numero positivo, 400.
 */
export function opcionesBorrador303DeQuery(q: Record<string, unknown>): OpcionesBorrador303 {
  const texto = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
  const compensar = texto(q.aCompensar);
  let aCompensar: number | null = null;
  if (compensar !== null) {
    aCompensar = Number(compensar.replace(',', '.'));
    if (!Number.isFinite(aCompensar) || aCompensar < 0) {
      throw badRequest('Las cuotas a compensar de periodos anteriores son un importe positivo o cero.', { campo: 'aCompensar' });
    }
  }
  return { tipoDeclaracion: texto(q.tipoDeclaracion), aCompensar, cuentaBancariaId: texto(q.cuentaBancariaId) };
}

/** Casillas que se guardan en la fila del 303 (Impuestos y Carmen las leen por nombre). */
export function casillasGuardadas303(d: DatosModelo303): Casillas {
  return {
    ...d.casillas,
    // Informacion adicional (pagina 3): por tipo de operacion.
    '59_entregas_intracomunitarias': d.entregasIntracomunitarias ?? 0,
    '60_exportaciones': d.exportaciones ?? 0,
    '120_no_sujetas_localizacion': d.noSujetasLocalizacion ?? 0,
    '122_inversion_sujeto_pasivo': d.inversionSujetoPasivo ?? 0,
    ...(d.advertencias?.length ? { advertencias: d.advertencias.join(' · ') } : {}),
  };
}

/**
 * Datos que se guardan en la fila del 303: los del calculo (con las casillas
 * oficiales, que usa el fichero) y los totales con los nombres que lee el 390
 * de Modelos fiscales. Asi las dos pantallas guardan lo mismo.
 */
export function datosGuardados303(d: DatosModelo303, extra: Record<string, unknown> = {}): DatosModelo303 & Record<string, unknown> {
  return {
    ...d,
    ivaRepercutido: d.totalCuotaDevengada,
    ivaSoportado: d.totalCuotaDeducible,
    baseRepercutido: d.totalBaseDevengada,
    baseSoportado: d.totalBaseDeducible,
    ...extra,
  };
}

/** Periodo anterior del 303: 1T -> 4T del ano anterior, 01 -> 12 del ano anterior. */
export function periodoAnterior303(periodo: Pick<PeriodoFiscal, 'ejercicio' | 'periodo'>): { ejercicio: number; periodo: string } | null {
  const p = periodo.periodo;
  const t = /^([1-4])T$/.exec(p);
  if (t) return t[1] === '1' ? { ejercicio: periodo.ejercicio - 1, periodo: '4T' } : { ejercicio: periodo.ejercicio, periodo: `${Number(t[1]) - 1}T` };
  if (/^(0[1-9]|1[0-2])$/.test(p)) {
    const mes = Number(p);
    return mes === 1 ? { ejercicio: periodo.ejercicio - 1, periodo: '12' } : { ejercicio: periodo.ejercicio, periodo: String(mes - 1).padStart(2, '0') };
  }
  return null;
}

async function fila303Guardada(companyId: string, ejercicio: number, periodo: string): Promise<FilaModelo | null> {
  const f = await prisma.modeloImpuesto.findUnique({ where: { companyId_codigo_ejercicio_periodo: { companyId, codigo: '303', ejercicio, periodo } } });
  return f ? { ...f, casillas: (f.casillas as Casillas | null) ?? null, datos: f.datos ?? null } : null;
}

/**
 * Periodo anterior con la OTRA periodicidad, cuando la empresa cambia de
 * trimestral a mensual o al reves y los dos periodos acaban el mismo dia:
 * 01 -> 4T del ano anterior, 04 -> 1T, 07 -> 2T, 10 -> 3T; y al reves,
 * 1T -> 12 del ano anterior, 2T -> 03, 3T -> 06, 4T -> 09. En los demas
 * meses no hay (el trimestre anterior acabo antes del mes anterior).
 */
export function periodoAnteriorOtraPeriodicidad303(periodo: Pick<PeriodoFiscal, 'ejercicio' | 'periodo'>): { ejercicio: number; periodo: string } | null {
  const p = periodo.periodo;
  const t = /^([1-4])T$/.exec(p);
  if (t) {
    const trimestre = Number(t[1]);
    return trimestre === 1 ? { ejercicio: periodo.ejercicio - 1, periodo: '12' } : { ejercicio: periodo.ejercicio, periodo: String((trimestre - 1) * 3).padStart(2, '0') };
  }
  if (/^(01|04|07|10)$/.test(p)) {
    const mes = Number(p);
    return mes === 1 ? { ejercicio: periodo.ejercicio - 1, periodo: '4T' } : { ejercicio: periodo.ejercicio, periodo: `${(mes - 1) / 3}T` };
  }
  return null;
}

/**
 * Cuotas a compensar [110] del periodo: lo que dejo pendiente el 303 del
 * periodo anterior guardado (su [87]) mas su resultado negativo, salvo que se
 * pidiera la devolucion (tipo D). Sin 303 anterior guardado, 0: la pantalla
 * deja ponerlo a mano. Si ese 303 anterior, calculado al vuelo, sale a
 * compensar, va como propuesta con aviso ('calculado-sin-guardar'), nunca
 * sumada a [110]: pudo presentarse fuera de la app (FIS-11).
 *
 * Si la empresa cambio de periodicidad (trimestral <-> mensual), el periodo
 * anterior es el de la otra: se mira el de la misma periodicidad y el de la
 * otra que acaba el dia antes, y manda el presentado; si ninguno lo esta, el
 * primero que tenga importes guardados. Asi el arrastre no depende de con que
 * periodicidad se abrio la pantalla.
 */
export async function cuotasACompensar303(
  companyId: string,
  periodo: Pick<PeriodoFiscal, 'ejercicio' | 'periodo'>,
): Promise<ACompensar303> {
  const candidatos = [periodoAnterior303(periodo), periodoAnteriorOtraPeriodicidad303(periodo)].filter((p): p is { ejercicio: number; periodo: string } => p !== null);
  const filas: Array<{ anterior: { ejercicio: number; periodo: string }; fila: FilaModelo }> = [];
  for (const anterior of candidatos) {
    const fila = await fila303Guardada(companyId, anterior.ejercicio, anterior.periodo);
    if (fila && fila.estado !== 'omitido' && (fila.datos || fila.casillas)) filas.push({ anterior, fila });
  }
  const elegida = filas.find((f) => f.fila.estado === 'presentado') ?? filas[0];
  if (!elegida) {
    // Primer periodo despues de un año que llevo la gestoria: las cuotas a compensar
    // que se escribieron al traer su contabilidad (303 del 4T).
    const primero = periodo.periodo === '1T' || periodo.periodo === '01';
    if (primero && (await llevanzaExterna(companyId, periodo.ejercicio - 1))) {
      const fiscales = await datosFiscalesArrastrados(companyId, periodo.ejercicio);
      if (fiscales?.cuotasIvaACompensar) return { importe: fiscales.cuotasIvaACompensar, origen: 'arranque', periodo: `4T de ${periodo.ejercicio - 1}` };
    }
    return (await propuestaSinGuardar303(companyId, periodo)) ?? { importe: 0, origen: 'sin-dato' };
  }
  const { anterior, fila } = elegida;
  const datos = (fila.datos ?? {}) as Partial<DatosModelo303> & { tipoDeclaracion?: string };
  const cas = fila.casillas ?? {};
  let pendiente: number;
  let resultado: number;
  if (datos.casillasOficiales) {
    pendiente = Number(datos.casillasOficiales['87'] ?? 0) || 0;
    resultado = Number(datos.casillasOficiales['71'] ?? 0) || 0;
  } else {
    pendiente = Number(cas['87_pendientes_periodos_posteriores'] ?? datos.cuotasPendientesPosteriores ?? 0) || 0;
    resultado = Number(cas['71_resultado'] ?? datos.resultadoFinal ?? datos.resultado ?? 0) || 0;
  }
  const compensa = resultado < 0 && datos.tipoDeclaracion !== 'D';
  const centimos = Math.round(pendiente * 100) + (compensa ? Math.round(-resultado * 100) : 0);
  return { importe: Math.max(centimos, 0) / 100, origen: 'periodo-anterior', periodo: `${anterior.periodo} de ${anterior.ejercicio}`, estado: fila.estado };
}

/** Cuotas a compensar [110] y de dónde salen. `propuesta` y `aviso`, solo con 'calculado-sin-guardar' (importe 0). */
export interface ACompensar303 {
  importe: number;
  origen: 'periodo-anterior' | 'arranque' | 'calculado-sin-guardar' | 'sin-dato';
  periodo?: string;
  estado?: string;
  propuesta?: number;
  aviso?: string;
}

/**
 * FIS-11: el 303 anterior (misma periodicidad) sin guardar, calculado al
 * vuelo. Si sale a compensar, propuesta con aviso e importe 0; si no, o si
 * ese periodo es de antes de llevar la empresa en la app, null.
 */
async function propuestaSinGuardar303(companyId: string, periodo: Pick<PeriodoFiscal, 'ejercicio' | 'periodo'>): Promise<ACompensar303 | null> {
  const anterior = periodoAnterior303(periodo);
  if (!anterior) return null;
  const { inicioEnApp } = await datosCalendarioEmpresa(companyId);
  if (antesDelInicio(anterior.ejercicio, anterior.periodo, inicioEnApp)) return null;
  // Solo es un aviso: si el 303 anterior no se puede calcular (p. ej. 400 «sin
  // modelos» de una empresa extranjera sin ventas españolas ese periodo), se
  // queda en «sin-dato» y nunca bloquea el 303 del periodo actual.
  let d: Awaited<ReturnType<typeof calcularModelo303>>;
  try {
    d = await calcularModelo303(companyId, periodoFiscalDe(anterior), 0);
  } catch (e) {
    logger.warn('303 anterior sin guardar: no se pudo calcular la propuesta de [110]', { companyId, periodo: `${anterior.periodo}/${anterior.ejercicio}`, error: e instanceof Error ? e.message : String(e) });
    return null;
  }
  const resultado = Number(d.casillasOficiales?.['71'] ?? d.resultadoFinal ?? d.resultado ?? 0) || 0;
  if (resultado >= 0) return null;
  const propuesta = Math.round(-resultado * 100) / 100;
  const etiqueta = `${anterior.periodo} de ${anterior.ejercicio}`;
  return {
    importe: 0,
    origen: 'calculado-sin-guardar',
    periodo: etiqueta,
    propuesta,
    aviso: `El 303 del ${etiqueta} sale a compensar ${eurosTexto(propuesta)} y no consta guardado ni presentado. Si se presentó así y no se pidió la devolución, escribe ese importe en [110].`,
  };
}

/** Cuenta bancaria de la empresa para la pantalla (IBAN tapado). */
export interface CuentaBorrador303 {
  id: string;
  iban: string;
  banco: string | null;
}

/**
 * Ajustes fiscales que usa el 303 (REDEME, SII, criterio de caja): el regimen
 * vigente el primer dia del periodo (B.7, por fecha de efecto), no el de hoy.
 * Sin periodo, el del 1 de enero del ejercicio.
 */
async function ajustesFiscales303(companyId: string, ejercicio: number, periodo?: string): Promise<AjustesFiscales> {
  const d = await datosCalendarioEmpresa(companyId, { sinInicio: true });
  const fecha = (periodo && rangoPeriodo(ejercicio, periodo)?.inicio) || `${ejercicio}-01-01`;
  return { ...d.ajustes, ...regimenEn(d.vigencias, fecha) };
}

/** NIF, razon social, ajustes fiscales (REDEME, SII, criterio de caja) e IBAN de la empresa. */
async function contextoEmpresa303(
  companyId: string,
  ejercicio: number,
  cuentaBancariaId?: string | null,
  periodo?: string,
): Promise<{ ctx: ContextoEmpresa303; cuentas: CuentaBorrador303[]; cuentaBancariaId: string | null; mensual: boolean }> {
  const [cfg, ajustes, todas] = await Promise.all([
    configuracionEmpresa(companyId),
    ajustesFiscales303(companyId, ejercicio, periodo),
    listarCuentasBancarias(companyId),
  ]);
  // Campo 24 de la página 1: en el último periodo, quien está exonerado del 390
  // (SII) dice si su volumen del año es distinto de cero (art. 121 LIVA).
  let volumenAnual: number | null = null;
  if (periodo && esUltimoPeriodo303(periodo) && ajustes.sii) {
    const anual = await calcularModelo390(companyId, ejercicio);
    volumenAnual = anual.volumen?.total ?? anual.volumenOperaciones;
  }
  const activas = todas.filter((c) => c.activa && c.iban);
  const elegida = cuentaBancariaId ? activas.find((c) => c.id === cuentaBancariaId) : activas[0];
  if (cuentaBancariaId && !elegida) throw badRequest('Esa cuenta bancaria no es de la empresa o no está activa.', { campo: 'cuentaBancariaId' });
  return {
    ctx: {
      nif: String(cfg.config_nif ?? '').trim(),
      razonSocial: String(cfg.config_razon_social ?? '').trim(),
      redeme: ajustes.redeme,
      sii: ajustes.sii,
      granEmpresa: ajustes.granEmpresa,
      volumenAnual,
      criterioCaja: ajustes.criterioCaja,
      iban: elegida?.iban ?? null,
    },
    cuentas: activas.map((c) => ({ id: c.id, iban: enmascararIban(c.iban), banco: c.bancoNombre ?? null })),
    cuentaBancariaId: elegida?.id ?? null,
    // Liquidacion mensual (art. 71.3 RIVA): REDEME, SII, gran empresa o asi elegida en los ajustes.
    mensual: ajustes.periodicidadIva === 'MENSUAL' || ajustes.redeme || ajustes.sii || ajustes.granEmpresa,
  };
}

export interface ResultadoBorrador303 {
  borrador: Borrador303;
  aCompensar: Omit<ACompensar303, 'origen'> & { origen: ACompensar303['origen'] | 'manual' | 'presentado' };
  cuentas: CuentaBorrador303[];
  cuentaBancariaId: string | null;
  /** El borrador es el del 303 presentado (casillas guardadas), no un calculo de hoy. */
  presentado: boolean;
  /** La empresa presenta el 303 cada mes (REDEME, SII, gran empresa o periodicidad mensual en los ajustes). */
  mensual: boolean;
}

/** Periodo del 303: trimestre (1T-4T) o mes (01-12). Admite 1-4 como trimestre y 1-12 con "M" (M5 -> 05). */
export function periodo303De(valor: unknown): string {
  const t = String(valor ?? '').trim().toUpperCase();
  if (/^[1-4]$/.test(t)) return `${t}T`;
  if (/^[1-4]T$/.test(t)) return t;
  const mes = /^M?(\d{1,2})$/.exec(t);
  if (mes && Number(mes[1]) >= 1 && Number(mes[1]) <= 12 && (t.startsWith('M') || mes[1].length === 2)) return mes[1].padStart(2, '0');
  throw badRequest('El periodo del 303 es un trimestre (1T a 4T) o un mes (01 a 12).', { campo: 'periodo', valor: valor ?? null });
}

/** Lo que se guarda con el 303 presentado además del cálculo: tipo, IBAN de la DID y rectificativa. */
type Guardado303 = DatosModelo303 & {
  tipoDeclaracion?: string;
  ibanPresentado?: string | null;
  rectificativa?: { justificanteAnterior: string } | null;
  /** Indicadores de la página 1 con que se presentó (SII voluntario, volumen...). */
  indicadores?: Record<number, string | null> | null;
  /** NIF y razón social con que se presentó (los config_* de las casillas de la fila). */
  empresaPresentada?: { nif: string | null; razonSocial: string | null };
};

/** Datos guardados del 303 presentado de un periodo (con sus casillas oficiales), o null. */
async function presentado303(companyId: string, periodo: PeriodoFiscal): Promise<Guardado303 | null> {
  const fila = await fila303Guardada(companyId, periodo.ejercicio, periodo.periodo);
  if (fila?.estado !== 'presentado') return null;
  const datos = fila.datos as Guardado303 | null;
  // Los guardados antes del diseño 2026 sin desglose no sirven para el fichero.
  if (!datos?.casillasOficiales && !datos?.ivaDevengado) return null;
  const cas = (fila.casillas ?? {}) as Record<string, unknown>;
  const texto = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  return { ...datos, periodo, empresaPresentada: { nif: texto(cas.config_nif), razonSocial: texto(cas.config_razon_social) } };
}

/**
 * Borrador del 303 de un periodo: el que enseña la pantalla y el que va al
 * fichero (una sola fuente para los dos). Si el 303 del periodo está
 * presentado, sale de las casillas guardadas (las que se presentaron) con el
 * tipo de declaración que se presentó, aunque después cambien las facturas;
 * si no, se calcula al momento. Lleva el aviso de los abonos registrados
 * después de presentarlo (avisosAbonosTrasPresentar). Sin presentar, avisa de
 * las ventas del periodo emitidas sin asiento (CAL-02): solo un aviso, las
 * casillas salen de las facturas y no cambian (ni va al fichero).
 */
export async function calcularBorrador303(companyId: string, periodo: PeriodoFiscal, opciones: OpcionesBorrador303 = {}): Promise<ResultadoBorrador303> {
  const [r, avisos, sinAsiento] = await Promise.all([
    borrador303DelPeriodo(companyId, periodo, opciones),
    avisosAbonosTrasPresentar(companyId, periodo),
    ventasEmitidasSinAsiento(companyId, { desde: periodo.fechaInicio, hasta: periodo.fechaFin }),
  ]);
  if (avisos.length) r.borrador.advertencias.unshift(...avisos);
  // El presentado es una foto congelada: sin el aviso.
  if (!r.presentado && sinAsiento.total) {
    r.borrador.advertencias.push(
      `${sinAsiento.total} factura(s) de venta del periodo (${listaNumeros(sinAsiento)}) están en este 303 pero no tienen asiento: la cuenta 477 de la contabilidad no cuadrará con el IVA devengado hasta que las contabilices desde la ficha de cada factura.`,
    );
  }
  return r;
}

const eurosTexto = (n: number) => `${n.toLocaleString('es-ES', { minimumFractionDigits: 2, maximumFractionDigits: 2, useGrouping: true })} €`;

/**
 * Abonos de proveedor que reducen el IVA de este periodo y se registraron
 * con el 303 ya presentado («Registrar y avisarme de rectificar el 303»,
 * seccion 11 de la especificacion de abonos): el 303 presentado no los lleva
 * y hay que presentar una autoliquidación rectificativa. Se miran por la
 * fecha de su IVA (fechaIvaGasto: la de la original en una ERROR_IVA).
 *
 * Solo si este 303 esta presentado (en la app o fuera, o es de antes de
 * llevar la contabilidad en la app): sin presentar, su borrador ya lleva el
 * abono. Y solo los confirmados despues de la ultima declaracion presentada
 * desde la app: la autoliquidacion rectificativa ya los recoge.
 *
 * Con el mismo criterio, las rectificativas de venta R4 que suben el IVA de
 * este periodo (van al de la original) emitidas despues de presentarlo.
 */
export async function avisosAbonosTrasPresentar(companyId: string, periodo: PeriodoFiscal): Promise<string[]> {
  // Sin la tabla (en los tests que la simulan): sin avisos.
  if (typeof (prisma as unknown as { expenseInvoice?: { findMany?: unknown } }).expenseInvoice?.findMany !== 'function') return [];
  const presentado = await prisma.modeloImpuesto.findFirst({
    where: { companyId, codigo: '303', ejercicio: periodo.ejercicio, periodo: periodo.periodo, estado: 'presentado' },
    select: { id: true },
  });
  if (!presentado && !antesDelInicio(periodo.ejercicio, periodo.periodo, await inicioLlevanzaApp(companyId))) return [];
  const ultima = hayHistorialDeclaraciones()
    ? await prisma.declaracionAeat.findFirst({
        where: { companyId, codigo: '303', ejercicio: periodo.ejercicio, periodo: periodo.periodo, estado: 'presentada', presentadoEn: { not: null } },
        orderBy: { presentadoEn: 'desc' },
        select: { presentadoEn: true },
      })
    : null;
  const rango = { gte: periodo.fechaInicio, lte: periodo.fechaFin };
  const abonos = await prisma.expenseInvoice.findMany({
    where: {
      companyId,
      esRectificativa: true,
      rectificar303ConfirmadoEn: { not: null },
      estado: { notIn: ['ANULADA', 'DRAFT'] },
      OR: [{ fechaImputacionIva: rango }, { fechaImputacionIva: null, fechaRegistro: rango }, { fechaImputacionIva: null, fechaRegistro: null, fechaEmision: rango }],
    },
    select: { numeroCompleto: true, numeroFacturaProveedor: true, ivaTotal: true, rectificar303ConfirmadoEn: true },
    orderBy: { numero: 'asc' },
  });
  const desde = ultima?.presentadoEn?.getTime() ?? null;
  const deCompras = abonos.filter((a) => desde === null || Date.parse(a.rectificar303ConfirmadoEn ?? '') >= desde).map(
    (a) =>
      `La rectificativa ${a.numeroFacturaProveedor ?? a.numeroCompleto} (registro ${a.numeroCompleto}) se registró después de presentar este 303 y reduce el IVA deducido en ${eurosTexto(Math.abs(Number(a.ivaTotal)))}: ` +
      'prepara la autoliquidación rectificativa de este periodo. En la contabilidad, apunta a mano la regularización del IVA (472 y 4750), el recargo (678) y los intereses de demora (669) cuando los pagues.',
  );
  // Ventas: la R4 que sube el IVA va al 303 de la original (fechaOperacion en este
  // periodo, emitida despues de que acabara). Se emitio con la confirmacion
  // (409 DEVENGO_FUERA_APP): el 303 presentado no la lleva.
  const conVentas = typeof (prisma as unknown as { incomeInvoice?: { findMany?: unknown } }).incomeInvoice?.findMany === 'function';
  const ventas = conVentas
    ? await prisma.incomeInvoice.findMany({
        where: { companyId, esRectificativa: true, estadoDocumento: 'FINAL', fechaOperacion: rango, fechaEmision: { gt: periodo.fechaFin } },
        select: { numeroCompleto: true, ivaTotal: true, finalizadaEn: true, enlacesRectifica: { select: { cuotaRectificada: true } } },
        orderBy: { numero: 'asc' },
      })
    : [];
  const deVentas = ventas
    .filter((v) => desde === null || (v.finalizadaEn?.getTime() ?? 0) >= desde)
    .map((v) => {
      // En una sustitucion, la diferencia (la parte de sus enlaces); si no, su IVA.
      const partes = v.enlacesRectifica.filter((e) => e.cuotaRectificada !== null);
      const cuota = partes.length ? partes.reduce((s, e) => s + Number(e.cuotaRectificada), 0) : Number(v.ivaTotal);
      return (
        `La rectificativa de venta ${v.numeroCompleto ?? ''} se emitió después de presentar este 303 y sube el IVA repercutido en ${eurosTexto(Math.abs(cuota))}: ` +
        'prepara la autoliquidación complementaria de este periodo. En la contabilidad, apunta a mano el recargo y los intereses de demora cuando los pagues.'
      );
    });
  return [...deCompras, ...deVentas];
}

async function borrador303DelPeriodo(companyId: string, periodo: PeriodoFiscal, opciones: OpcionesBorrador303): Promise<ResultadoBorrador303> {
  const guardado = await presentado303(companyId, periodo);
  if (guardado) {
    const empresa = await contextoEmpresa303(companyId, periodo.ejercicio, opciones.cuentaBancariaId, guardado.indicadores ? undefined : periodo.periodo);
    // Congelado: también el NIF y la razón social, el IBAN de la página DID y la
    // marca de rectificativa con que se presentó. Si después cambian los datos
    // de la empresa, la pantalla y el fichero siguen siendo los presentados.
    const presentada = guardado.empresaPresentada;
    const ctxPresentado = {
      ...empresa.ctx,
      nif: presentada?.nif ?? empresa.ctx.nif,
      razonSocial: presentada?.razonSocial ?? empresa.ctx.razonSocial,
      ...(guardado.ibanPresentado !== undefined ? { iban: guardado.ibanPresentado } : {}),
    };
    const borrador = montarBorrador303(
      { ...guardado, casillasOficiales: casillasOficiales303De(guardado) },
      ctxPresentado,
      guardado.tipoDeclaracion,
      {
        comoSePresento: true,
        indicadores: guardado.indicadores ?? null,
        rectificativa: guardado.rectificativa ? { ...guardado.rectificativa, resultadoAnterior: 0 } : null,
      },
    );
    borrador.advertencias.unshift('Modelo presentado: se muestran las casillas tal como se presentaron, aunque después hayan cambiado las facturas. El fichero sale de esas mismas casillas.');
    return {
      borrador,
      aCompensar: { importe: borrador.casillas['110'] ?? 0, origen: 'presentado', estado: 'presentado' },
      cuentas: empresa.cuentas,
      cuentaBancariaId: empresa.cuentaBancariaId,
      presentado: true,
      mensual: empresa.mensual,
    };
  }
  const manual = opciones.aCompensar !== undefined && opciones.aCompensar !== null;
  if (manual && (!Number.isFinite(opciones.aCompensar) || (opciones.aCompensar as number) < 0)) {
    throw badRequest('Las cuotas a compensar de periodos anteriores son un importe positivo o cero.', { campo: 'aCompensar' });
  }
  const aCompensar = manual
    ? { importe: Math.round((opciones.aCompensar as number) * 100) / 100, origen: 'manual' as const }
    : await cuotasACompensar303(companyId, periodo);
  const [datos, empresa, decl] = await Promise.all([
    calcularModelo303(companyId, periodo, aCompensar.importe),
    contextoEmpresa303(companyId, periodo.ejercicio, opciones.cuentaBancariaId, periodo.periodo),
    contextoDeclaracion(companyId, '303', periodo.ejercicio, periodo.periodo),
  ]);
  // Rectificativa en preparación (B4): [70] con el [69] de la anterior y su justificante.
  const rectificativa =
    decl.enCurso?.tipo === 'C' ? { justificanteAnterior: decl.justificanteAnterior ?? '', resultadoAnterior: decl.resultadoAnterior, devolucionAcordada: decl.devolucionAcordada } : null;
  return {
    borrador: montarBorrador303(datos, empresa.ctx, opciones.tipoDeclaracion, { rectificativa }),
    aCompensar,
    cuentas: empresa.cuentas,
    cuentaBancariaId: empresa.cuentaBancariaId,
    presentado: false,
    mensual: empresa.mensual,
  };
}

/**
 * Fichero oficial del 303 de un trimestre (1T-4T) o de un mes (01-12) con el
 * diseno de registro del ejercicio (diseno303De): lo que descarga el boton de
 * la pantalla del 303.
 * Sale del mismo borrador que la pantalla (si esta presentado, de las casillas
 * guardadas). Sin NIF ni razon social no se genera: la sede lo rechazaria.
 */
export async function generarTxt303(companyId: string, ejercicio: number, periodo303: string, opciones: OpcionesBorrador303 = {}) {
  const periodo = periodoFiscalDe({ ejercicio, periodo: periodo303De(periodo303) });
  const { borrador } = await calcularBorrador303(companyId, periodo, opciones);
  return {
    nombre: `303_${ejercicio}_${periodo.periodo}.txt`,
    contenido: ficheroBorrador303(borrador),
    advertencias: borrador.advertencias,
  };
}

/** Fichero oficial del 303 de un trimestre (ver generarTxt303). */
export function generarTxt303Trimestre(companyId: string, ejercicio: number, trimestre: 1 | 2 | 3 | 4, opciones: OpcionesBorrador303 = {}) {
  return generarTxt303(companyId, ejercicio, `${trimestre}T`, opciones);
}

/** Declaracion del 111 o del 115 de un periodo y de donde salen sus cifras. */
export interface DeclaracionRetencionesPeriodo {
  /** La fila de ModeloImpuesto (id '' si aun no existe: no se crea al leer). */
  fila: FilaModelo;
  declaracion: DeclaracionRetenciones;
  /** Datos del calculo: los de ahora si se calcula; si no, los guardados (o los de ahora si no hay). */
  datos: DatosModelo111 | DatosModelo115;
  /**
   * 'calculado': sin presentar, calculado con la contabilidad de hoy (no se guarda).
   * 'guardado': presentado, omitido o editado a mano (lo guardado manda).
   * 'guardado-antiguo': presentado antes de que se guardaran las casillas: se rehacen con los datos guardados.
   * 'calculado-sin-guardar': presentado sin casillas ni datos guardados: solo queda el calculo de hoy.
   */
  fuente: 'calculado' | 'guardado' | 'guardado-antiguo' | 'calculado-sin-guardar';
}

const datosDeRetenciones = (codigo: '111' | '115', d: unknown): DatosModelo111 | DatosModelo115 | null => {
  if (!d || typeof d !== 'object') return null;
  const x = d as Record<string, unknown>;
  if (codigo === '111') return typeof x.totalRetenciones === 'number' && typeof x.resultadoIngresar === 'number' ? (d as DatosModelo111) : null;
  return typeof x.retenciones === 'number' && typeof x.resultadoIngresar === 'number' ? (d as DatosModelo115) : null;
};

/** Fila de ModeloImpuesto de un modelo y periodo, sin crearla: si no existe, una vigente sin id. */
async function filaDePeriodoSoloLectura(companyId: string, codigo: string, ejercicio: number, periodo: string): Promise<FilaModelo> {
  const f = await prisma.modeloImpuesto.findUnique({ where: { companyId_codigo_ejercicio_periodo: { companyId, codigo, ejercicio, periodo } } });
  if (f) return { ...f, casillas: (f.casillas as Casillas | null) ?? null, datos: f.datos ?? null };
  return { id: '', companyId, codigo, ejercicio, periodo, estado: 'vigente', casillas: null, datos: null, origen: null };
}

/** Periodo para los textos: «1T» -> «del 1T»; «05» -> «de mayo». */
function delPeriodo(p: string): string {
  const MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
  return /^\d{2}$/.test(p) ? `de ${MESES[Number(p) - 1]}` : `del ${p}`;
}

/**
 * LA fuente del 111 y del 115: la pantalla (tax-models) y el fichero (TXT del
 * modulo Impuestos) salen de aqui, tambien con filas antiguas o presentadas.
 * Solo lee (B6): nunca crea ni guarda la fila; «Recalcular importes» (POST) es
 * quien guarda.
 *  - Presentado (u omitido): lo guardado, con los datos de la empresa con que
 *    se guardo. Una fila presentada de antes del formato actual se rehace con
 *    sus datos guardados; si no los tiene, con el calculo de hoy (fuente
 *    'calculado-sin-guardar', con aviso).
 *  - Editado a mano (manual-mixto): sus casillas, con los datos de la empresa de hoy.
 *  - Si no: el calculo con la contabilidad de hoy y las opciones guardadas.
 * Si se esta preparando una complementaria (historial de declaraciones), lleva
 * la marca, el justificante de la anterior y lo ya ingresado en [29] o [04].
 */
export async function declaracionRetenciones(
  companyId: string,
  codigo: '111' | '115',
  ejercicio: number,
  periodo: string,
): Promise<DeclaracionRetencionesPeriodo> {
  const p = String(periodo ?? '').toUpperCase();
  if (!PERIODO_111_115.test(p)) throw badRequest(`El ${codigo} es mensual (01 a 12) o trimestral (1T a 4T): el periodo "${periodo}" no es válido.`);
  if (!(await esEmpresaEspanolaFiscal(companyId))) throw badRequest(MENSAJE_SIN_MODELOS);
  const [fila, config, decl] = await Promise.all([
    filaDePeriodoSoloLectura(companyId, codigo, ejercicio, p),
    configuracionEmpresa(companyId),
    contextoDeclaracion(companyId, codigo, ejercicio, p),
  ]);
  const guardadas = (fila.casillas ?? {}) as Record<string, unknown>;
  const calculadasDe = (d: DatosModelo111 | DatosModelo115) => (codigo === '111' ? casillasDeDatos111(d as DatosModelo111) : casillasDeDatos115(d as DatosModelo115));
  const cerrado = fila.estado === 'presentado' || fila.estado === 'omitido';
  const complementaria = decl.enCurso?.tipo === 'C' ? { justificanteAnterior: decl.justificanteAnterior ?? '', resultadoAnterior: decl.resultadoAnterior } : null;

  if (cerrado) {
    const guardados = datosDeRetenciones(codigo, fila.datos);
    if (tieneCasillasGuardadas(codigo, guardadas) || guardados) {
      const datos = guardados ?? ((await calcularCasillas(companyId, fila)).datos as DatosModelo111 | DatosModelo115);
      const fuente = tieneCasillasGuardadas(codigo, guardadas) ? 'guardado' : 'guardado-antiguo';
      // Los datos de la empresa con que se presento mandan (los de hoy solo si no se guardaron).
      return { fila, datos, fuente, declaracion: declaracionDeGuardadas(codigo, { ...config, ...guardadas }, ejercicio, p, calculadasDe(datos)) };
    }
    // Presentado sin casillas ni datos guardados: la pantalla enseña el cálculo
    // de hoy con aviso, pero el fichero NO se inventa con esas cifras (podrían
    // no ser las presentadas): es un error que impide descargarlo.
    const datos = (await calcularCasillas(companyId, fila)).datos as DatosModelo111 | DatosModelo115;
    const declaracion = declaracionDeGuardadas(codigo, { ...config, ...guardadas }, ejercicio, p, calculadasDe(datos));
    declaracion.errores.push(
      `El ${codigo} ${delPeriodo(p)} de ${ejercicio} consta como presentado, pero la app no guardó lo que se presentó. No se rehace el fichero con las cifras de hoy porque podrían no coincidir. La copia está en la sede de la AEAT (justificante de la presentación); si hay que corregirlo, prepara una complementaria.`,
    );
    return { fila, datos, fuente: 'calculado-sin-guardar', declaracion };
  }

  if (fila.origen === 'manual-mixto' && tieneCasillasGuardadas(codigo, guardadas)) {
    const datos = datosDeRetenciones(codigo, fila.datos) ?? ((await calcularCasillas(companyId, fila)).datos as DatosModelo111 | DatosModelo115);
    return { fila, datos, fuente: 'guardado', declaracion: declaracionDeGuardadas(codigo, { ...guardadas, ...config }, ejercicio, p, calculadasDe(datos), complementaria) };
  }

  // Sin presentar: el calculo de hoy, con las opciones guardadas (no se guarda nada).
  const { casillas, datos } = await calcularCasillas(companyId, fila);
  const opciones = Object.fromEntries(Object.entries(guardadas).filter(([k]) => esOpcion(k)));
  const actuales = { ...casillas, ...config, ...opciones } as Record<string, unknown>;
  const d = datos as DatosModelo111 | DatosModelo115;
  return {
    fila: { ...fila, casillas: actuales as Casillas, datos },
    datos: d,
    fuente: 'calculado',
    declaracion: declaracionDeGuardadas(codigo, actuales, ejercicio, p, calculadasDe(d), complementaria),
  };
}

export async function generarTxtModelo(companyId: string, modeloId: string): Promise<{ nombre: string; contenido: string }> {
  const fila = await cargarFila(companyId, modeloId);
  if (fila.codigo === '111' || fila.codigo === '115') {
    // La misma funcion que la pantalla: presentado = lo guardado; sin presentar, recalculado.
    const r = await declaracionRetenciones(companyId, fila.codigo, fila.ejercicio, fila.periodo);
    return { nombre: `${fila.codigo}_${fila.ejercicio}_${fila.periodo}.txt`, contenido: ficheroDeclaracion(r.declaracion) };
  }
  // El 347, el 390 y el 200 salen siempre al momento con el diseño oficial
  // (borradoresAeat.service), igual que su pantalla, nunca del JSON guardado:
  // /tax-models lo escribía con otra forma y el TXT fallaba o salía en blanco.
  if (fila.codigo === '347') return fichero347(companyId, fila.ejercicio);
  if (fila.codigo === '390') return fichero390(companyId, fila.ejercicio);
  if (fila.codigo === '200') return fichero200(companyId, fila.ejercicio);
  // El 303, del mismo borrador que su pantalla (presentado: lo guardado).
  if (fila.codigo === '303') {
    const t = await generarTxt303(companyId, fila.ejercicio, fila.periodo);
    return { nombre: t.nombre, contenido: t.contenido };
  }
  // Solo lee (B6): cada modelo calcula su fichero al momento (o sale de lo presentado).
  const refrescada = fila;
  switch (refrescada.codigo) {
    // 349, 180 y 202: el fichero con el diseno oficial, calculado al momento.
    case '349':
      return ficheroModelo349(companyId, refrescada.ejercicio, refrescada.periodo);
    case '180':
      return ficheroModelo180(companyId, refrescada.ejercicio);
    case '202':
      return ficheroModelo202(companyId, refrescada.ejercicio, refrescada.periodo);
    case '130':
      throw badRequest('La app todavía no genera el fichero del modelo 130: preséntalo con el formulario de la sede de la AEAT.');
    case '190':
      throw badRequest('El fichero del 190 lleva los datos de cada trabajador: descárgalo en Nóminas > Modelo 190 (solo administración y contabilidad).');
    default:
      throw badRequest(`TXT no soportado para el modelo ${refrescada.codigo}.`);
  }
}

/** Copia en PDF del modelo: titulo + casillas guardadas (autorrelleno o manual). */
export async function generarPdfModelo(companyId: string, modeloId: string): Promise<{ nombre: string; contenido: Buffer }> {
  const fila = await cargarFila(companyId, modeloId);
  const detalle = await obtenerDetalleModelo(companyId, modeloId);
  const lineas: string[] = [
    `${detalle.ficha.titulo}`,
    `Periodo: ${detalle.resumen.periodoEtiqueta}    Vence: ${detalle.resumen.fechaVencimiento}    Estado: ${detalle.resumen.estado}`,
    `Origen de los datos: ${detalle.origen}`,
    ''.padEnd(90, '-'),
  ];
  const entradas = Object.entries(detalle.casillas);
  if (!entradas.length) lineas.push('(sin casillas: pulsa "Recalcular importes" para autorrellenar)');
  for (const [k, v] of entradas) {
    const valor = typeof v === 'number' ? v.toFixed(2) : String(v ?? '');
    lineas.push(`${k.padEnd(40, '.')} ${valor}`);
  }
  lineas.push(''.padEnd(90, '-'), 'Documento generado por la API (copia informativa, no valida para presentacion).');
  return {
    nombre: `${fila.codigo}_${fila.ejercicio}_${fila.periodo}.pdf`,
    contenido: await generarPdfA(`Modelo ${fila.codigo} - ${fila.ejercicio} ${fila.periodo}`, lineas),
  };
}

// Localiza un modelo por codigo y periodo (lo usan los tests).
export async function buscarModelo(companyId: string, ejercicio: number, codigo: string, periodo: string): Promise<ModeloImpuestoResumen | undefined> {
  const todos = [
    ...(await listarModelosImpuesto(companyId, ejercicio, 'activos')),
    ...(await listarModelosImpuesto(companyId, ejercicio, 'omitidos')),
    ...(await listarModelosImpuesto(companyId, ejercicio, 'presentados')),
  ];
  return todos.find((m) => m.codigo === codigo && m.periodo === periodo);
}

// --- Solo lectura (Carmen) ---

/** Modelo del calendario con su estado, aunque la fila todavía no exista en la BD. */
export interface ModeloCalendarioLectura extends ModeloImpuestoResumen {
  /** false: la fila no existe todavía (nadie ha abierto ese ejercicio en la pantalla). */
  guardado: boolean;
}

/**
 * Calendario fiscal del ejercicio en curso y del anterior SIN escribir nada:
 * a diferencia de listarModelosImpuesto, no crea las filas que faltan
 * (asegurarCalendario); una fila que no existe cuenta como 'vigente' sin
 * borrador, que es como nacería al abrir la pantalla. Lo usa Carmen (INT-30).
 */
export async function calendarioFiscalSoloLectura(companyId: string, hoy: string): Promise<ModeloCalendarioLectura[]> {
  // Como listarModelosImpuesto: una empresa no establecida en Espana no tiene calendario de la AEAT.
  if (!(await esEmpresaEspanolaFiscal(companyId))) return [];
  const anio = Number(hoy.slice(0, 4));
  const ejercicios = [anio - 1, anio];
  const rows = await prisma.modeloImpuesto.findMany({
    where: { companyId, ejercicio: { in: ejercicios } },
    select: { id: true, companyId: true, codigo: true, ejercicio: true, periodo: true, estado: true, casillas: true, origen: true },
  });
  const filas: FilaModelo[] = rows.map((f) => ({ ...f, casillas: (f.casillas as Casillas | null) ?? null, datos: null }));
  const out: ModeloCalendarioLectura[] = [];
  const datos = await datosCalendarioEmpresa(companyId);
  for (const ejercicio of ejercicios) {
    // Las filas que ya hay y las que se crearian al abrir el ejercicio en la
    // pantalla; las pendientes de antes del inicio en la app no cuentan.
    const delAnio = filas.filter((f) => f.ejercicio === ejercicio);
    for (const fila of delAnio) {
      if (pendienteAntesDelInicio(fila, datos.inicioEnApp)) continue;
      out.push({ ...aResumen(fila, hoy), guardado: true });
    }
    for (const { codigo, periodo } of filasQueFaltan(ejercicio, await calendarioDeEmpresa(companyId, ejercicio, { datos }), delAnio)) {
      const base: FilaModelo = { id: '', companyId, codigo, ejercicio, periodo, estado: 'vigente', casillas: null, datos: null, origen: null };
      out.push({ ...aResumen(base, hoy), guardado: false });
    }
  }
  return out.sort((a, b) => a.fechaVencimiento.localeCompare(b.fechaVencimiento) || a.codigo.localeCompare(b.codigo));
}

/** Un modelo guardado (estado y casillas) sin crearlo si no existe. Solo lee. */
export async function modeloGuardadoSoloLectura(
  companyId: string,
  codigo: string,
  ejercicio: number,
  periodo: string,
): Promise<{ id: string; estado: string; casillas: Casillas | null; origen: string | null } | null> {
  const f = await prisma.modeloImpuesto.findUnique({
    where: { companyId_codigo_ejercicio_periodo: { companyId, codigo, ejercicio, periodo } },
    select: { id: true, estado: true, casillas: true, origen: true },
  });
  return f ? { ...f, casillas: (f.casillas as Casillas | null) ?? null } : null;
}
