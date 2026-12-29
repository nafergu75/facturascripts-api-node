import { Prisma, type InvoiceSeries } from '@prisma/client';
import { prisma, type TransaccionBD as Tx } from '../config/database';
import { SerieDocumento, TipoDocumentoSerie, TIPOS_DOCUMENTO_SERIE, esTipoDocumentoSerie } from '../domain/series.model';
import { badRequest, conflict, notFound } from '../utils/http-errors';
import { conReintentoConflicto, esClaveRepetida } from '../utils/reintento';
import { registrarAuditoriaEnTransaccion } from './auditoria.service';
import { esEmpresaEspanola } from './perfilEmpresa.service';
import { leerAjustesFacturacion } from './ajustesFacturacion.service';
import { esSerieHistorica, sembrarSeries, tieneFacturasDeLaApp, type CasillasSeries } from './seriesSemilla.service';
import {
  admiteCeramica,
  admiteDescuento,
  admiteEnvases,
  esPlantillaVenta,
  motivoPlantillaSerie,
  normalizarPlantillaId,
  plantillaDisenada,
  plantillaDisponible,
  plantillaEfectivaSerie,
  PLANTILLAS_VENTA,
  serieFacturaDeProforma,
  type ContextoPlantillas,
} from '../domain/plantillasFactura';

/**
 * Series de documentos por empresa, guardadas en la tabla InvoiceSeries.
 * Cada serie lleva su ultimo numero emitido: la numeracion de las facturas
 * finales sale de aqui, en orden y sin huecos (ver siguienteNumero).
 *
 * Reglas que se mantienen siempre:
 *  - la serie predeterminada de cada tipo esta activa;
 *  - las facturas y las rectificativas tienen al menos una serie activa;
 *  - una serie no se crea sola por teclear un codigo: solo las del lector o
 *    de una importacion (con su numero original), y desactivadas.
 */

/** Tipos que siempre necesitan una serie activa (las proformas no son facturas). */
const TIPOS_CON_SERIE_OBLIGATORIA: readonly TipoDocumentoSerie[] = ['FACTURA', 'RECTIFICATIVA'];

const NOMBRE_TIPO: Record<TipoDocumentoSerie, string> = {
  FACTURA: 'facturas',
  RECTIFICATIVA: 'rectificativas',
  RECTIFICATIVA_SIMPLIFICADA: 'rectificativas de tickets',
  PROFORMA: 'proformas',
};

const CODIGO_RE = /^[A-Z0-9-]{1,10}$/;

/** Mayor numero inicial que se admite (la columna es un entero de 32 bits). */
export const NUMERO_INICIAL_MAX = 999_999_999;

/**
 * Numero inicial de una serie (para seguir la numeracion de otro programa):
 * entero desde 1. undefined si no se indica.
 */
function validarNumeroInicial(valor: unknown): number | undefined {
  if (valor === undefined || valor === null || valor === '') return undefined;
  const n = typeof valor === 'number' ? valor : Number(valor);
  if (!Number.isInteger(n) || n < 1 || n > NUMERO_INICIAL_MAX) {
    throw badRequest('El número inicial es un número entero desde 1 (sin letras ni decimales).', { campo: 'numeroInicial' });
  }
  return n;
}

/** Documentos ya numerados en la serie (los borradores aun no tienen numero). */
function contarDocumentos(db: Tx | typeof prisma, companyId: string, codigo: string): Promise<number> {
  return db.incomeInvoice.count({ where: { companyId, serie: codigo, numero: { not: null } } });
}

/**
 * Lo que decide la plantilla automatica de las series A y B: si la empresa es
 * espanola, si repercute el IEEPNR y si vende ceramica (Configuracion >
 * Facturacion). Sin configuracion legal, espanola; con un prisma simulado sin
 * LegalConfig (tests sin BD), tambien (y sin ajustes, ni repercute ni vende
 * ceramica). Solo lee.
 */
export async function contextoPlantillas(companyId: string): Promise<ContextoPlantillas> {
  const conLegal = typeof (prisma as unknown as { legalConfig?: { findUnique?: unknown } }).legalConfig?.findUnique === 'function';
  const [espanola, ajustes] = await Promise.all([conLegal ? esEmpresaEspanola(companyId) : Promise.resolve(true), leerAjustesFacturacion(companyId)]);
  return { espanola, repercuteIeepnr: ajustes.ieepnrRepercute, vendeCeramica: ajustes.vendeCeramica };
}

/**
 * Plantilla elegida para una serie: undefined = no se toca; null o '' = la
 * automatica; si no, un id del catalogo (400 PLANTILLA_NO_VALIDA) con su
 * diseno (400 PLANTILLA_SIN_DISENO) que la empresa pueda usar (la A y la B,
 * solo en Espana: 400 PLANTILLA_SOLO_ESPANA).
 */
function validarPlantilla(valor: unknown, espanola: boolean): string | null | undefined {
  if (valor === undefined) return undefined;
  if (valor === null || valor === '') return null;
  if (!esPlantillaVenta(valor)) {
    throw badRequest('La plantilla no es válida. Elige una de la lista: ' + PLANTILLAS_VENTA.map((p) => (p === 'default' ? 'Estándar' : p)).join(', ') + '.', {
      codigo: 'PLANTILLA_NO_VALIDA',
      campo: 'plantilla',
    });
  }
  if (!plantillaDisenada(valor)) {
    throw badRequest(`La plantilla ${valor} aún no tiene diseño, así que todavía no se puede elegir. De momento usa otra.`, {
      codigo: 'PLANTILLA_SIN_DISENO',
      campo: 'plantilla',
    });
  }
  if (!plantillaDisponible(valor, espanola)) {
    throw badRequest(
      valor === 'A'
        ? 'La plantilla A (envases e IEEPNR) solo se puede usar en empresas españolas.'
        : `La plantilla ${valor} solo se puede usar en empresas españolas: su factura va en español y en euros.`,
      { codigo: 'PLANTILLA_SOLO_ESPANA', campo: 'plantilla' },
    );
  }
  return valor;
}

/** Largo maximo de las observaciones por defecto de una serie. */
export const OBSERVACIONES_DEFECTO_MAX = 2000;

/**
 * Observaciones por defecto de una serie: undefined = no se tocan; null o
 * vacio = ninguna; si no, un texto de 2.000 caracteres como mucho (400 con el
 * campo observacionesDefecto).
 */
function validarObservacionesDefecto(valor: unknown): string | null | undefined {
  if (valor === undefined) return undefined;
  if (valor === null) return null;
  if (typeof valor !== 'string') throw badRequest('Las observaciones por defecto son un texto.', { campo: 'observacionesDefecto' });
  const texto = valor.replace(/\r\n?/g, '\n').trim();
  if (texto.length > OBSERVACIONES_DEFECTO_MAX) {
    throw badRequest('Las observaciones por defecto admiten 2.000 caracteres como mucho.', { campo: 'observacionesDefecto' });
  }
  return texto || null;
}

/** Serie de la BD -> dominio, con la plantilla que usa (depende de la empresa: ver contextoPlantillas). */
function aDominio(s: InvoiceSeries, ctx: ContextoPlantillas): SerieDocumento {
  return {
    id: s.id,
    companyId: s.companyId,
    codigo: s.codigo,
    descripcion: s.descripcion,
    tipoDocumento: s.tipoDocumento as TipoDocumentoSerie,
    activa: s.activa,
    porDefecto: s.porDefecto,
    ultimoNumero: s.ultimoNumero,
    ultimaFecha: s.ultimaFecha ?? undefined,
    plantilla: plantillaEfectivaSerie(s, ctx),
    plantillaElegida: s.plantilla ?? null,
    motivoPlantilla: motivoPlantillaSerie(s, ctx),
    observacionesDefecto: s.observacionesDefecto ?? null,
    creadoEn: s.createdAt.toISOString(),
    actualizadoEn: s.updatedAt.toISOString(),
  };
}

/**
 * contextoPlantillas leido una sola vez, y solo cuando alguien lo pide. Una
 * lectura de series lo necesita dos veces: la semilla, para saber que
 * casillas crean series, y la lista, para la plantilla de cada serie. Asi los
 * ajustes y la configuracion legal se consultan una vez, no dos.
 */
function contextoUnaVez(companyId: string): () => Promise<ContextoPlantillas> {
  let ctx: Promise<ContextoPlantillas> | undefined;
  return () => (ctx ??= contextoPlantillas(companyId));
}

/**
 * Crea las series por defecto que le falten a la empresa (idempotente; ver
 * seriesSemilla.service): A, R, PC y C; la B y la PB si la empresa es
 * espanola y vende ceramica, y la PA si repercute el IEEPNR (Configuracion >
 * Facturacion). En una empresa de antes, la PC junto a su P. Las casillas
 * salen de `ctx` (el de la misma lectura), y solo si falta la B, la PB o la PA.
 */
async function asegurarSemilla(companyId: string, ctx: () => Promise<ContextoPlantillas>): Promise<void> {
  await sembrarSeries(companyId, async () => casillasDeContexto(await ctx()));
}

/**
 * Lo que Configuracion > Facturacion dice de la empresa para crear series: si
 * vende ceramica y si repercute el IEEPNR, solo en una empresa espanola (las
 * plantillas A y B solo valen en Espana). Con un prisma simulado sin
 * LegalConfig (tests sin BD), las dos a falso: ahi no se crean
 * (contextoPlantillas, en cambio, da entonces la empresa por espanola).
 */
function casillasDeContexto(ctx: ContextoPlantillas): CasillasSeries {
  const conLegal = typeof (prisma as unknown as { legalConfig?: { findUnique?: unknown } }).legalConfig?.findUnique === 'function';
  const espanola = conLegal && ctx.espanola;
  return { vendeCeramica: espanola && ctx.vendeCeramica === true, repercuteIeepnr: espanola && ctx.repercuteIeepnr };
}

/**
 * Lista para la pantalla (GET /series): cada serie con el proximo numero y
 * cuantos documentos numerados tiene (el numero inicial solo se cambia sin ellos).
 */
export async function listarSeriesConUso(companyId: string, tipoDocumento?: TipoDocumentoSerie): Promise<SerieDocumento[]> {
  const series = await listarSeries(companyId, tipoDocumento);
  const usos = await prisma.incomeInvoice.groupBy({
    by: ['serie'],
    where: { companyId, numero: { not: null }, serie: { in: series.map((s) => s.codigo) } },
    _count: { _all: true },
  });
  const porSerie = new Map(usos.map((u) => [u.serie, u._count._all]));
  return series.map((s) => ({ ...s, numeroSiguiente: (s.ultimoNumero ?? 0) + 1, documentos: porSerie.get(s.codigo) ?? 0 }));
}

export async function listarSeries(companyId: string, tipoDocumento?: TipoDocumentoSerie): Promise<SerieDocumento[]> {
  const contexto = contextoUnaVez(companyId);
  await asegurarSemilla(companyId, contexto);
  const series = await prisma.invoiceSeries.findMany({
    where: { companyId, ...(tipoDocumento ? { tipoDocumento } : {}) },
    orderBy: [{ tipoDocumento: 'asc' }, { codigo: 'asc' }],
  });
  const ctx = await contexto();
  return series.map((s) => aDominio(s, ctx));
}

/** Si una serie pasa a ser la por defecto, el resto del mismo tipo deja de serlo. */
async function desmarcarOtrasPorDefecto(db: Tx | typeof prisma, companyId: string, tipoDocumento: string, exceptoId?: string): Promise<void> {
  await db.invoiceSeries.updateMany({
    where: { companyId, tipoDocumento, porDefecto: true, ...(exceptoId ? { NOT: { id: exceptoId } } : {}) },
    data: { porDefecto: false },
  });
}

const esP2002 = (e: unknown) => e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002';
/**
 * Aislamiento de la transaccion que bloquea las series del tipo y despues comprueba con
 * lecturas normales «una sola predeterminada» y «alguna activa» (B8-TIDB-05): en TiDB esas
 * lecturas ven la foto del inicio de la transaccion salvo en READ COMMITTED.
 */
export const AISLAMIENTO_SERIES = { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted };

/** D37: quien crea o cambia la serie. Sin el (puesta en marcha y otros usos internos) no se deja rastro. */
export interface ActorSerie {
  userId: string;
}

/**
 * D37: para crear o cambiar series dentro de la transaccion de quien llama («Crear series 2027»).
 * Quien llama la abre con AISLAMIENTO_SERIES, la repite si choca con otra y lee el contexto antes de
 * abrirla (contextoPlantillas consulta con el cliente global).
 */
export interface SeriesEnTransaccion {
  tx: Tx;
  contexto: ContextoPlantillas;
}

/** B9-5-07: lo que se compara de una serie para dejar en la auditoria el antes y el despues. */
const fotoSerie = (s: InvoiceSeries): Record<string, unknown> => ({
  numeroSiguiente: s.ultimoNumero + 1,
  activa: s.activa,
  porDefecto: s.porDefecto,
  plantilla: s.plantilla ?? null,
  descripcion: s.descripcion,
  observacionesDefecto: s.observacionesDefecto ?? null,
});

function cambiosDeSerie(antes: InvoiceSeries, despues: InvoiceSeries): Record<string, { antes: unknown; despues: unknown }> {
  const a = fotoSerie(antes);
  const d = fotoSerie(despues);
  const cambios: Record<string, { antes: unknown; despues: unknown }> = {};
  for (const campo of Object.keys(d)) {
    if (a[campo] !== d[campo]) cambios[campo] = { antes: a[campo], despues: d[campo] };
  }
  return cambios;
}

/**
 * D37: con `actor`, el rastro (CREAR_SERIE) va en la misma transaccion que el alta. Con `dentro`,
 * todo se hace en la transaccion de quien llama.
 */
export async function crearSerie(
  companyId: string,
  data: Pick<SerieDocumento, 'codigo' | 'descripcion' | 'tipoDocumento' | 'activa' | 'porDefecto'> & {
    numeroInicial?: unknown;
    plantilla?: unknown;
    observacionesDefecto?: unknown;
  },
  actor?: ActorSerie,
  dentro?: SeriesEnTransaccion,
): Promise<SerieDocumento> {
  const codigo = data.codigo?.trim().toUpperCase();
  if (!codigo) throw badRequest('El código de la serie es obligatorio.', { campo: 'codigo' });
  if (!CODIGO_RE.test(codigo)) {
    throw badRequest('El código de la serie solo admite letras sin acentos ni ñ, números y guiones (máximo 10).', { campo: 'codigo' });
  }
  if (!esTipoDocumentoSerie(data.tipoDocumento)) {
    throw badRequest(`Tipo de documento no válido. Usa: ${TIPOS_DOCUMENTO_SERIE.join(', ')}.`, { campo: 'tipoDocumento' });
  }
  const activa = data.activa ?? true;
  const porDefecto = data.porDefecto ?? false;
  if (typeof activa !== 'boolean' || typeof porDefecto !== 'boolean') throw badRequest('activa y porDefecto son sí o no (true/false).');
  if (porDefecto && !activa) {
    throw badRequest('Una serie desactivada no puede ser la predeterminada: créala activa.', { campo: 'porDefecto' });
  }
  // Numero inicial: el primer documento de la serie llevara ese numero.
  const numeroInicial = validarNumeroInicial(data.numeroInicial);
  const ctx = dentro?.contexto ?? (await contextoPlantillas(companyId));
  const plantilla = validarPlantilla(data.plantilla, ctx.espanola);
  const observacionesDefecto = validarObservacionesDefecto(data.observacionesDefecto);
  const dup = await (dentro?.tx ?? prisma).invoiceSeries.findUnique({ where: { companyId_codigo: { companyId, codigo } } });
  if (dup) throw conflict(`Ya existe la serie ${codigo}.`, { campo: 'codigo' });

  const crear = async (db: Tx | typeof prisma): Promise<InvoiceSeries> => {
    if (porDefecto) await desmarcarOtrasPorDefecto(db, companyId, data.tipoDocumento);
    return db.invoiceSeries.create({
      data: {
        companyId,
        codigo,
        descripcion: String(data.descripcion ?? ''),
        tipoDocumento: data.tipoDocumento,
        activa,
        porDefecto,
        ...(numeroInicial ? { ultimoNumero: numeroInicial - 1 } : {}),
        ...(plantilla ? { plantilla } : {}),
        ...(observacionesDefecto ? { observacionesDefecto } : {}),
      },
    });
  };
  const crearConRastro = async (tx: Tx): Promise<InvoiceSeries> => {
    const creada = await crear(tx);
    if (actor) {
      await registrarAuditoriaEnTransaccion(tx, {
        userId: actor.userId,
        companyId,
        action: 'CREAR_SERIE',
        resourceType: 'SERIE',
        resourceId: creada.id,
        meta: {
          codigo: creada.codigo,
          tipoDocumento: creada.tipoDocumento,
          numeroInicial: creada.ultimoNumero + 1,
          activa: creada.activa,
          porDefecto: creada.porDefecto,
          plantilla: creada.plantilla ?? null,
        },
      });
    }
    return creada;
  };
  try {
    if (dentro) return aDominio(await crearConRastro(dentro.tx), ctx);
    if (!actor) return aDominio(await crear(prisma), ctx);
    // Dos altas predeterminadas a la vez pueden chocar al desmarcar las otras: se repite entera.
    return aDominio(await conReintentoConflicto(() => prisma.$transaction(crearConRastro, AISLAMIENTO_SERIES)), ctx);
  } catch (e) {
    if (esP2002(e)) throw conflict(`Ya existe la serie ${codigo}.`, { campo: 'codigo' });
    throw e;
  }
}

/**
 * Cambia la descripcion, si esta activa, si es la predeterminada y el numero
 * inicial (solo mientras la serie no tiene documentos numerados: sirve para
 * seguir la numeracion de otro programa). El codigo y el tipo no se tocan:
 * cambiarlos romperia la correlatividad de las facturas ya emitidas. Las
 * reglas se comprueban dentro de una transaccion, con las series del mismo
 * tipo bloqueadas: dos cambios a la vez no pueden dejar un tipo sin serie
 * activa ni sin predeterminada.
 *
 * La plantilla (null = automatica) y las observaciones por defecto solo valen
 * para lo que se cree o se guarde despues: las facturas emitidas conservan lo suyo.
 *
 * D37: con `actor`, el rastro (EDITAR_SERIE, con el antes y el despues) va en la misma transaccion.
 * Con `dentro`, todo se hace en la transaccion de quien llama.
 */
export async function actualizarSerie(
  companyId: string,
  serieId: string,
  data: Partial<Pick<SerieDocumento, 'descripcion' | 'activa' | 'porDefecto'>> & {
    numeroInicial?: unknown;
    plantilla?: unknown;
    observacionesDefecto?: unknown;
  },
  actor?: ActorSerie,
  dentro?: SeriesEnTransaccion,
): Promise<SerieDocumento> {
  for (const campo of ['activa', 'porDefecto'] as const) {
    if (data[campo] !== undefined && typeof data[campo] !== 'boolean') {
      throw badRequest(`${campo} es sí o no (true/false).`, { campo });
    }
  }
  if (data.descripcion !== undefined && data.descripcion !== null && String(data.descripcion).length > 191) {
    throw badRequest('La descripción admite como máximo 191 caracteres.', { campo: 'descripcion' });
  }
  const numeroInicial = validarNumeroInicial(data.numeroInicial);
  const ctx = dentro?.contexto ?? (await contextoPlantillas(companyId));
  const plantilla = validarPlantilla(data.plantilla, ctx.espanola);
  const observacionesDefecto = validarObservacionesDefecto(data.observacionesDefecto);
  const previa = await (dentro?.tx ?? prisma).invoiceSeries.findFirst({ where: { id: serieId, companyId } });
  if (!previa) throw notFound('Serie no encontrada.');

  const cambiar = async (tx: Tx): Promise<InvoiceSeries> => {
    await tx.$queryRaw`SELECT id FROM InvoiceSeries WHERE companyId = ${companyId} AND tipoDocumento = ${previa.tipoDocumento} FOR UPDATE`;
    const actual = await tx.invoiceSeries.findFirst({ where: { id: serieId, companyId } });
    if (!actual) throw notFound('Serie no encontrada.');
    const tipo = (esTipoDocumentoSerie(actual.tipoDocumento) ? NOMBRE_TIPO[actual.tipoDocumento] : actual.tipoDocumento.toLowerCase());
    const activa = data.activa ?? actual.activa;

    // (a) La predeterminada tiene que estar activa.
    if (data.porDefecto === true && !activa) {
      throw conflict(`La serie ${actual.codigo} está desactivada: actívala antes de marcarla como predeterminada.`, { campo: 'porDefecto' });
    }
    // (b) La predeterminada no se desactiva ni se desmarca sin mas: hay que elegir otra.
    if (actual.porDefecto && data.activa === false) {
      throw conflict(`La serie ${actual.codigo} es la predeterminada de ${tipo}. Marca antes otra serie como predeterminada.`, { campo: 'activa' });
    }
    if (actual.porDefecto && data.porDefecto === false) {
      throw conflict(`Para cambiar la serie predeterminada de ${tipo}, marca como predeterminada la otra serie: esta dejará de serlo sola.`, {
        campo: 'porDefecto',
      });
    }
    // (c) Facturas y rectificativas siempre con alguna serie activa.
    if (actual.activa && data.activa === false && (TIPOS_CON_SERIE_OBLIGATORIA as readonly string[]).includes(actual.tipoDocumento)) {
      const otrasActivas = await tx.invoiceSeries.count({
        where: { companyId, tipoDocumento: actual.tipoDocumento, activa: true, NOT: { id: actual.id } },
      });
      if (otrasActivas === 0) {
        throw conflict(`No puede quedar ninguna serie de ${tipo} activa: crea o activa otra antes de desactivar la ${actual.codigo}.`, { campo: 'activa' });
      }
    }

    // (d) El numero inicial solo mientras no haya documentos numerados en la serie.
    if (numeroInicial !== undefined && (await contarDocumentos(tx, companyId, actual.codigo)) > 0) {
      throw conflict(
        `La serie ${actual.codigo} ya tiene documentos numerados: su numeración sigue desde el último y el número inicial ya no se puede cambiar.`,
        { campo: 'numeroInicial' },
      );
    }

    // (e) B9-4-06: al activar una serie historica del lector (solo facturas de otro
    // programa), la app sigue esa numeracion: el contador y la fecha se ponen en los
    // de su factura de numero mas alto, para que la siguiente no pueda llevar una
    // fecha anterior (asignarNumero solo controla el orden si hay ultimaFecha).
    let trasHistorica: { ultimoNumero: number; ultimaFecha: string } | null = null;
    if (!actual.activa && data.activa === true && !(await tieneFacturasDeLaApp(companyId, actual.codigo, tx))) {
      const ultima = await tx.incomeInvoice.findFirst({
        where: { companyId, serie: actual.codigo, numero: { not: null } },
        orderBy: { numero: 'desc' },
        select: { numero: true, fechaEmision: true },
      });
      if (ultima?.numero != null) trasHistorica = { ultimoNumero: Math.max(actual.ultimoNumero, ultima.numero), ultimaFecha: ultima.fechaEmision };
    }

    if (data.porDefecto === true) await desmarcarOtrasPorDefecto(tx, companyId, actual.tipoDocumento, actual.id);
    const cambiada = await tx.invoiceSeries.update({
      where: { id: serieId },
      data: {
        ...(numeroInicial !== undefined ? { ultimoNumero: numeroInicial - 1, ultimaFecha: null } : {}),
        ...(trasHistorica ?? {}),
        ...(data.descripcion !== undefined ? { descripcion: String(data.descripcion ?? '') } : {}),
        ...(data.activa !== undefined ? { activa: data.activa } : {}),
        ...(data.porDefecto !== undefined ? { porDefecto: data.porDefecto } : {}),
        ...(plantilla !== undefined ? { plantilla } : {}),
        ...(observacionesDefecto !== undefined ? { observacionesDefecto } : {}),
      },
    });
    if (actor) {
      await registrarAuditoriaEnTransaccion(tx, {
        userId: actor.userId,
        companyId,
        action: 'EDITAR_SERIE',
        resourceType: 'SERIE',
        resourceId: cambiada.id,
        meta: { codigo: cambiada.codigo, tipoDocumento: cambiada.tipoDocumento, cambios: cambiosDeSerie(actual, cambiada) },
      });
    }
    return cambiada;
  };
  return aDominio(dentro ? await cambiar(dentro.tx) : await prisma.$transaction(cambiar, AISLAMIENTO_SERIES), ctx);
}

export async function obtenerSeriePorDefecto(
  companyId: string,
  tipoDocumento: TipoDocumentoSerie,
): Promise<SerieDocumento | null> {
  const series = (await listarSeries(companyId, tipoDocumento)).filter((s) => s.activa);
  return series.find((s) => s.porDefecto) ?? series[0] ?? null;
}

/** Codigos que se prueban, en orden, para la serie de rectificativas de tickets. */
const CODIGOS_TICKETS = ['RT', 'RTK'];

/** La primera serie de rectificativas de tickets de la empresa desactivada (sin contar las historicas del lector), o null. */
async function serieTicketsDesactivada(companyId: string): Promise<{ codigo: string } | null> {
  const series = await prisma.invoiceSeries.findMany({ where: { companyId, tipoDocumento: 'RECTIFICATIVA_SIMPLIFICADA', activa: false }, orderBy: { codigo: 'asc' } });
  for (const s of series) if (!(await esSerieHistorica(companyId, s))) return { codigo: s.codigo };
  return null;
}

/**
 * upsert de una serie que aguanta a dos peticiones a la vez: en MySQL el upsert de
 * Prisma lee y después inserta, y la que pierde recibe P2002. Esa devuelve la serie
 * que acaba de crear la otra.
 */
async function crearSerieSiFalta(args: Prisma.InvoiceSeriesUpsertArgs): Promise<InvoiceSeries> {
  try {
    return await prisma.invoiceSeries.upsert(args);
  } catch (e) {
    if (!esClaveRepetida(e)) throw e;
    const ya = await prisma.invoiceSeries.findUnique({ where: args.where });
    if (!ya) throw e;
    return ya;
  }
}

/**
 * Serie de rectificativas de tickets para la pantalla: la que ya existe y esta
 * activa; la de la empresa que existe pero esta desactivada (`desactivada`: no
 * se crea otra, hay que activarla en Configuracion > Series); o la que se
 * crearia al guardar la primera R5 (RT o, si esta ocupada, RTK; `existe` false).
 */
export async function codigoSerieTickets(companyId: string): Promise<{ codigo: string; existe: boolean; desactivada: boolean }> {
  const def = await obtenerSeriePorDefecto(companyId, 'RECTIFICATIVA_SIMPLIFICADA');
  if (def) return { codigo: def.codigo, existe: true, desactivada: false };
  const desactivada = await serieTicketsDesactivada(companyId);
  if (desactivada) return { codigo: desactivada.codigo, existe: true, desactivada: true };
  const ocupados = new Set((await prisma.invoiceSeries.findMany({ where: { companyId, codigo: { in: CODIGOS_TICKETS } }, select: { codigo: true } })).map((s) => s.codigo));
  return { codigo: CODIGOS_TICKETS.find((c) => !ocupados.has(c)) ?? CODIGOS_TICKETS[0], existe: false, desactivada: false };
}

/**
 * Serie de las rectificativas de tickets (R5): la predeterminada de su tipo o,
 * la primera vez que se guarda una R5, la RT (o RTK si RT ya es otra serie),
 * activa y predeterminada. La ley pide que vayan aparte de la R (art. 7.1.a RD
 * 1619/2012). Si la empresa ya tiene series de este tipo pero todas
 * desactivadas, 400 SERIE_TICKETS_DESACTIVADA: no se crea otra a sus espaldas.
 * Las historicas del lector (numeracion de otro programa) no cuentan: con ellas
 * se crea la RT igual, y su codigo no se reutiliza.
 */
export async function obtenerOCrearSerieTickets(companyId: string): Promise<SerieDocumento> {
  const def = await obtenerSeriePorDefecto(companyId, 'RECTIFICATIVA_SIMPLIFICADA');
  if (def) return def;
  if (await serieTicketsDesactivada(companyId)) {
    throw badRequest('Las series de rectificativas de tickets están desactivadas. Activa una en Configuración > Series para rectificar tickets.', {
      codigo: 'SERIE_TICKETS_DESACTIVADA',
      campo: 'serie',
    });
  }
  for (const codigo of CODIGOS_TICKETS) {
    // Dos R5 a la vez no chocan con el unico (empresa, codigo): crearSerieSiFalta.
    const s = await crearSerieSiFalta({
      where: { companyId_codigo: { companyId, codigo } },
      create: { companyId, codigo, descripcion: 'Rectificativas de tickets', tipoDocumento: 'RECTIFICATIVA_SIMPLIFICADA', activa: true, porDefecto: true },
      update: {},
    });
    // Una historica del lector con ese codigo (desactivada) no sirve: se prueba el siguiente.
    if (s.tipoDocumento === 'RECTIFICATIVA_SIMPLIFICADA' && s.activa) return aDominio(s, await contextoPlantillas(companyId));
  }
  throw conflict('Las series RT y RTK ya existen y son de otro tipo: crea en Configuración > Series una serie de rectificativas de tickets.', {
    codigo: 'SERIE_TICKETS_OCUPADA',
    campo: 'serie',
  });
}

/**
 * Resuelve la serie a usar al crear una factura a partir del DTO:
 *  - serieId     -> esa serie (de la empresa y de tipo FACTURA)
 *  - serieCodigo -> busca por codigo
 *  - si nada     -> serie por defecto de FACTURA
 * Devuelve el codigo de la serie.
 */
export async function resolverCodSerieFactura(
  companyId: string,
  dto: { serieId?: string; serieCodigo?: string },
): Promise<string> {
  if (dto.serieId) {
    const s = await prisma.invoiceSeries.findFirst({ where: { id: dto.serieId, companyId } });
    if (!s || s.tipoDocumento !== 'FACTURA') throw badRequest('serieId no valido para esta empresa.');
    return s.codigo;
  }
  if (dto.serieCodigo) {
    const series = await listarSeries(companyId, 'FACTURA');
    const s = series.find((x) => x.codigo === dto.serieCodigo);
    if (!s) throw badRequest(`serieCodigo '${dto.serieCodigo}' no existe para FACTURA.`);
    return s.codigo;
  }
  const def = await obtenerSeriePorDefecto(companyId, 'FACTURA');
  if (!def) throw badRequest('No hay serie por defecto de FACTURA configurada.');
  return def.codigo;
}

/**
 * Serie de la empresa por su codigo (tal cual o en mayusculas), o null. No crea
 * nada: una errata al teclear la serie ya no crea una serie nueva y activa.
 */
export async function buscarSeriePorCodigo(companyId: string, codigo: string): Promise<SerieDocumento | null> {
  const contexto = contextoUnaVez(companyId);
  await asegurarSemilla(companyId, contexto);
  const limpio = String(codigo ?? '').trim();
  if (!limpio) return null;
  const candidatos = [...new Set([limpio, limpio.toUpperCase()])];
  for (const c of candidatos) {
    const s = await prisma.invoiceSeries.findUnique({ where: { companyId_codigo: { companyId, codigo: c } } });
    if (s) return aDominio(s, await contexto());
  }
  return null;
}

/**
 * Lo que un documento copiado necesita de la plantilla de su serie: 'envases'
 * (lleva packs, kg, IEEPNR, texto adicional o peso bruto: la A), 'ceramica'
 * (lleva palets, cajas, m2, piezas, formato, calidad, unidad del precio, obra
 * o pesos: la B) o 'descuento' (lleva descuento por linea: una que lo admita,
 * porque la A y la B no).
 */
export type NecesidadPlantilla = 'envases' | 'ceramica' | 'descuento';

/**
 * Serie para un documento que se copia (duplicar, o pasar una proforma a
 * factura) cuya plantilla tiene que admitir lo que trae (ver
 * NecesidadPlantilla): la `preferida` (la que se usaria sin mirar esto) o la
 * predeterminada de su tipo, si su plantilla vale; si no, la primera serie
 * activa de ese tipo que valga. Sin ninguna, 400 SIN_SERIE_ENVASES,
 * SIN_SERIE_CERAMICA o SIN_SERIE_DESCUENTO. Solo lee. Devuelve el codigo.
 */
export async function serieCompatible(
  companyId: string,
  tipo: 'FACTURA' | 'PROFORMA',
  preferida: string | null | undefined,
  necesita: NecesidadPlantilla,
): Promise<string> {
  const series = (await listarSeries(companyId, tipo)).filter((s) => s.activa);
  const candidatas = [preferida ? series.find((s) => s.codigo === preferida) : undefined, series.find((s) => s.porDefecto), ...series];
  const elegida = candidatas.find((s): s is SerieDocumento => !!s && plantillaAdmite(s.plantilla, necesita));
  if (elegida) return elegida.codigo;
  const [doc, plural] = tipo === 'PROFORMA' ? ['proforma', 'proformas'] : ['factura', 'facturas'];
  if (necesita === 'envases') {
    throw badRequest(
      `Esta ${doc} lleva datos de la plantilla A (packs, kg de plástico, IEEPNR, texto adicional o peso bruto) y ninguna serie de ${plural} activa usa la plantilla A. Elige la plantilla A en una serie (Configuración > Series) o quita esos datos.`,
      { codigo: 'SIN_SERIE_ENVASES', campo: 'serie' },
    );
  }
  if (necesita === 'ceramica') {
    throw badRequest(
      `Esta ${doc} lleva datos de la plantilla B (como palets, cajas, m², piezas, obra o pesos) y ninguna serie de ${plural} activa usa la plantilla B. Elige la plantilla B en una serie (Configuración > Series) o quita esos datos.`,
      { codigo: 'SIN_SERIE_CERAMICA', campo: 'serie' },
    );
  }
  throw badRequest(
    `Esta ${doc} lleva descuento por línea y todas las series de ${plural} activas usan la plantilla A o la B, que no lo admiten. Pon otra plantilla en alguna serie (Configuración > Series) o quita el descuento.`,
    { codigo: 'SIN_SERIE_DESCUENTO', campo: 'serie' },
  );
}

/** Serie de facturas para un documento con envases (serieCompatible con 'envases'). */
export function serieParaEnvases(companyId: string, preferida?: string | null): Promise<string> {
  return serieCompatible(companyId, 'FACTURA', preferida, 'envases');
}

/** La plantilla admite lo que trae un documento copiado (ver NecesidadPlantilla). */
export function plantillaAdmite(plantilla: unknown, necesita: NecesidadPlantilla): boolean {
  return necesita === 'envases' ? admiteEnvases(plantilla) : necesita === 'ceramica' ? admiteCeramica(plantilla) : admiteDescuento(plantilla);
}

/** Codigo del 400 cuando falta la serie de facturas de una proforma PA, PB o PC. */
const SIN_SERIE_DESTINO: Record<'A' | 'B' | 'C', string> = { A: 'SIN_SERIE_ENVASES', B: 'SIN_SERIE_CERAMICA', C: 'SIN_SERIE_SERVICIOS' };

/** Codigo del 400 cuando la serie de destino existe pero su plantilla no admite lo que trae la proforma. */
const SIN_PLANTILLA_DESTINO: Record<NecesidadPlantilla, string> = {
  envases: 'SIN_SERIE_ENVASES',
  ceramica: 'SIN_SERIE_CERAMICA',
  descuento: 'SIN_SERIE_DESCUENTO',
};

const NOMBRE_PLANTILLA: Record<string, string> = {
  default: 'plantilla Estándar',
  A: 'plantilla A (envases)',
  B: 'plantilla B (cerámica)',
  C: 'plantilla C (servicios)',
};

/**
 * Serie de facturas a la que pasa una proforma («Pasar a factura»). Solo lee
 * (salvo la semilla de las series, como cualquier lectura). Devuelve el codigo.
 *
 *  - PA, PB y PC van a la A, la B y la C (serieFacturaDeProforma), sin buscar
 *    otra. Si esa serie no existe, no es de facturas, esta desactivada o
 *    guarda facturas de otro programa: 400 SIN_SERIE_ENVASES (PA),
 *    SIN_SERIE_CERAMICA (PB) o SIN_SERIE_SERVICIOS (PC). Si la plantilla de la
 *    serie es la misma que la de la proforma, vale sin mas; si no, y no admite
 *    lo que trae la proforma (`necesita`): 400 SIN_SERIE_ENVASES,
 *    SIN_SERIE_CERAMICA o SIN_SERIE_DESCUENTO. Los dos llevan `campo: 'serie'`
 *    y `serieDestino`.
 *  - Las demas (la P de las empresas de antes, la PF o una creada a mano), como
 *    siempre: la predeterminada de facturas si su plantilla admite lo que trae
 *    la proforma; si no, la primera que lo admita (serieCompatible).
 */
export async function serieFacturaParaProforma(
  companyId: string,
  proforma: { serie: string; numeroCompleto: string | null; plantillaId: string | null },
  necesita: NecesidadPlantilla | null,
): Promise<string> {
  const destino = serieFacturaDeProforma(proforma.serie);
  if (!destino) {
    const porDefecto = await resolverCodSerieFactura(companyId, {});
    return necesita ? serieCompatible(companyId, 'FACTURA', porDefecto, necesita) : porDefecto;
  }
  const doc = `La proforma ${proforma.numeroCompleto ?? proforma.serie}`;
  const sinSerie = (texto: string) => badRequest(`${doc} pasa a factura en la serie ${destino}, ${texto}`, { codigo: SIN_SERIE_DESTINO[destino], campo: 'serie', serieDestino: destino });
  const otraSerie = 'Para facturarla, haz una factura nueva en otra serie con los datos de la proforma.';
  const s = await buscarSeriePorCodigo(companyId, destino);
  if (!s) throw sinSerie(`y no tienes ninguna serie ${destino} de facturas. Créala en Configuración > Series y vuelve a pasar la proforma a factura.`);
  if (s.tipoDocumento !== 'FACTURA') {
    throw sinSerie(`pero tu serie ${destino} es de ${NOMBRE_TIPO[s.tipoDocumento] ?? 'otro tipo de documento'}, no de facturas. ${otraSerie}`);
  }
  if (!s.activa) {
    throw sinSerie(
      (await esSerieHistorica(companyId, s))
        ? `pero esa serie guarda facturas de otro programa registradas con el lector, y la app no factura en ella. ${otraSerie}`
        : 'que está desactivada. Actívala en Configuración > Series y vuelve a pasar la proforma a factura.',
    );
  }

  // Con la misma plantilla que la proforma, todo lo que trae cabe en la factura.
  if (s.plantilla === normalizarPlantillaId(proforma.plantillaId) || !necesita || plantillaAdmite(s.plantilla, necesita)) return s.codigo;

  const casilla = necesita === 'envases' && destino === 'A' ? '«Repercuto el IEEPNR»' : necesita === 'ceramica' && destino === 'B' ? '«Vendo cerámica y materiales de construcción»' : null;
  const necesaria = necesita === 'envases' ? 'A' : 'B';
  const arreglo =
    casilla && !s.plantillaElegida
      ? `Marca ${casilla} en Configuración > Facturación`
      : `Elige la ${NOMBRE_PLANTILLA[necesaria]} en la serie ${destino} (Configuración > Series)`;
  const texto =
    necesita === 'envases'
      ? `${doc} lleva datos de la plantilla A (packs, kg de plástico, IEEPNR, texto adicional o peso bruto), y la serie ${destino} de facturas no usa la plantilla A. ${arreglo} y vuelve a pasar la proforma a factura.`
      : necesita === 'ceramica'
        ? `${doc} lleva datos de la plantilla B (como palets, cajas, m², piezas, obra o pesos), y la serie ${destino} de facturas no usa la plantilla B. ${arreglo} y vuelve a pasar la proforma a factura.`
        : `${doc} lleva descuento por línea, y la serie ${destino} de facturas usa la ${NOMBRE_PLANTILLA[s.plantilla] ?? s.plantilla}, que no lo admite. ` +
          `Elige otra plantilla en la serie ${destino} (Configuración > Series) o quita el descuento de la proforma, y vuelve a pasarla a factura.`;
  throw badRequest(texto, { codigo: SIN_PLANTILLA_DESTINO[necesita], campo: 'serie', serieDestino: destino });
}

/**
 * Codigo de serie valido a partir del que trae una factura leida ("fac/2026"
 * -> "FAC-2026"): mayusculas, lo que no sea letra, numero o guion pasa a guion
 * y como mucho 10 caracteres. Vacio si no queda nada.
 */
export function normalizarCodigoSerie(texto: string): string {
  return String(texto ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 10)
    .replace(/-+$/, '');
}

/**
 * Caracteres que la AEAT no admite en NumSerieFactura (VERI*FACTU): solo ASCII
 * imprimible (32-126) y sin « " ' < > = ». La app prohibe ademas «&», porque
 * no esta claro como entra en la huella (spec verifactu, 3.5).
 */
const PROHIBIDOS_AEAT = /["'`<>=&]/;
const ASCII_IMPRIMIBLE = /^[\x20-\x7E]+$/;

/**
 * null si el codigo de la serie sirve para el numero de factura que se envia a
 * la AEAT; si no, el aviso para la persona. Las series nuevas ya no pueden
 * llevar esos caracteres (CODIGO_RE), pero una antigua si: con ella no se emite.
 */
export function problemaSerieAeat(codigo: string): string | null {
  const c = String(codigo ?? '');
  if (ASCII_IMPRIMIBLE.test(c) && !PROHIBIDOS_AEAT.test(c) && c.trim().length > 0) return null;
  return (
    `La serie ${c} tiene caracteres que la AEAT no admite en el número de factura ` +
    '(acentos, ñ, comillas, &, <, > o =). Emite la factura en otra serie: solo letras sin acentos, números y guiones.'
  );
}

/**
 * Serie de una factura que llega del lector (o de una importacion) con su
 * numeracion original. Siempre es una serie HISTORICA (desactivada): guarda la
 * numeracion de otro programa, no sale para emitir facturas nuevas y su
 * contador no se mezcla con el de las series de la app (spec verifactu, P5).
 *
 *  - Si ya existe una serie desactivada con ese codigo, del mismo tipo y sin
 *    facturas emitidas por la app, se usa.
 *  - Si el codigo coincide con una serie de la app (activa, o desactivada pero
 *    con facturas que emitio la app, o de otro tipo), 409: el otro programa
 *    tiene que numerar en otra serie. Si es una serie activa en la que la app
 *    aun no ha emitido nada y no es la predeterminada (como la C, que se crea
 *    sola en todas las empresas), el 409 dice tambien la salida: desactivarla
 *    en Configuracion > Series y volver a registrar la factura, que entonces se
 *    guarda en ella como historica. Antes se guardaba en «<codigo>-H», pero
 *    asi la factura quedaba con un numero que no es el suyo (el libro de
 *    expedidas y el PDF decian «A-H-500» en vez de «A-500») y se escondia un
 *    choque real: dos facturas A-500 del mismo emisor (art. 6.1.a RD 1619/2012).
 *  - Si no existe, se crea desactivada con el codigo normalizado.
 *
 * Solo para ese camino: la pantalla y la API usan buscarSeriePorCodigo, y un
 * codigo que no existe es un 400.
 */
export async function obtenerOCrearSerieHistorica(
  companyId: string,
  codigoLeido: string,
  tipoDocumento: TipoDocumentoSerie = 'FACTURA',
  // Lector: una serie historica de OTRO tipo (el otro programa numera facturas
  // y rectificativas en la misma serie) se usa igual, y la respuesta lo dice
  // (`mixta`) para avisar. Con una serie de la app sigue siendo 409.
  opciones: { aceptarOtroTipo?: boolean } = {},
): Promise<SerieDocumento & { mixta?: boolean }> {
  const codigo = normalizarCodigoSerie(codigoLeido);
  if (!CODIGO_RE.test(codigo)) {
    throw badRequest(`La serie "${codigoLeido}" de la factura no es válida: corrígela (letras, números y guiones, máximo 10).`, { campo: 'serie' });
  }
  // Tal cual se leyo (o en mayusculas) y, si no, ya normalizado («fac/26» -> FAC-26).
  const existente = (await buscarSeriePorCodigo(companyId, codigoLeido)) ?? (await buscarSeriePorCodigo(companyId, codigo));
  if (existente) {
    const historica = !existente.activa && existente.tipoDocumento !== 'PROFORMA' && !(await tieneFacturasDeLaApp(companyId, existente.codigo));
    if (historica && existente.tipoDocumento === tipoDocumento) return existente;
    if (historica && opciones.aceptarOtroTipo) return { ...existente, mixta: true };
    // Activa, sin facturas de la app y desactivable (no es la predeterminada): se dice como guardarla ahi.
    const desactivable =
      existente.activa &&
      !existente.porDefecto &&
      existente.tipoDocumento !== 'PROFORMA' &&
      (existente.tipoDocumento === tipoDocumento || !!opciones.aceptarOtroTipo) &&
      !(await tieneFacturasDeLaApp(companyId, existente.codigo));
    throw choqueConSerieDeLaApp(existente.codigo, desactivable);
  }

  const s = await crearSerieSiFalta({
    where: { companyId_codigo: { companyId, codigo } },
    create: { companyId, codigo, descripcion: `Serie ${codigo} (facturas de otro programa)`, tipoDocumento, activa: false, porDefecto: false },
    update: {},
  });
  // Otra peticion pudo crearla a la vez como serie activa: no se mezcla.
  if (s.activa || s.tipoDocumento !== tipoDocumento) throw choqueConSerieDeLaApp(codigo);
  return aDominio(s, await contextoPlantillas(companyId));
}

function choqueConSerieDeLaApp(codigo: string, desactivable = false) {
  return conflict(
    `La serie ${codigo} es una de las series con las que la app emite facturas, y dos facturas no pueden tener el mismo número. ` +
      'Si la factura es de otro programa, ese programa tiene que numerar en una serie distinta. ' +
      (desactivable
        ? `Como la app aún no ha emitido ninguna factura en la serie ${codigo}, también puedes desactivarla en Configuración > Series si no la vas a usar, y volver a registrar la factura: se guardará en ella con su número. `
        : '') +
      'Si la serie se ha leído mal, corrígela antes de registrarla.',
    { campo: 'serie', ...(desactivable ? { codigo: 'SERIE_DE_LA_APP_SIN_USAR' } : {}) },
  );
}
