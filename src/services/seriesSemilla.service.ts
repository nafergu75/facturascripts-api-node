/**
 * Series que se crean solas: las de toda empresa, la B de cerámica y las
 * proformas PA, PB y PC.
 *
 * Va aparte de series.service para que Configuración > Facturación
 * (ajustesFacturacion.service) pueda crear la B sin importar series.service,
 * que ya lee de allí los ajustes (sería una importación circular).
 *
 *  - A (facturas, predeterminada), R (rectificativas) y PC (proformas de
 *    servicios, predeterminada; la P «Facturas proforma» si el código PC ya es
 *    otra serie, y la PF si también lo es la P): solo en el tipo que aún no
 *    tiene ninguna serie.
 *  - C (prestaciones de servicios): en todas las empresas, activa y no
 *    predeterminada, si ninguna serie usa ya el código C.
 *  - B (cerámica y materiales de construcción) y PB (proformas de cerámica):
 *    solo si la empresa es española y tiene marcada «Vendo cerámica y
 *    materiales de construcción» (Configuración > Facturación). Activas, no
 *    predeterminadas y sin plantilla elegida, así usan solas la plantilla B. Si
 *    el código B ya lo usa otra serie (desactivada, histórica del lector, de
 *    otro tipo o con otra plantilla), no se toca: se avisa. Desmarcar la
 *    casilla no borra ni desactiva nada.
 *  - PA (proformas de envases): igual, con «Repercuto el IEEPNR»; usa sola la
 *    plantilla A.
 *  - Empresa de antes (ya tenía series de proformas, normalmente la P): recibe
 *    la PC una sola vez (incorporarSeriePC). La P no se borra, no se renombra ni
 *    se desactiva. La PC pasa a ser la predeterminada solo si la predeterminada
 *    de proformas no tiene ninguna proforma numerada, y se lleva sus
 *    observaciones por defecto (no su plantilla: la PC es la de servicios).
 *
 * Todo por (empresa, código) con upsert. En MySQL, el upsert de Prisma lee y
 * después inserta, así que dos peticiones a la vez pueden chocar con el único
 * (P2002): entonces se lee la fila que creó la otra (crearSiFalta). La B y la
 * C van siempre después de la A: en una empresa nueva la semilla solo crea la
 * A si no hay ninguna serie de facturas, y así la A sigue siendo la
 * predeterminada aunque lo primero que se haga sea marcar la casilla. Cada
 * serie lleva su propia numeración desde 1: la B no cambia la de la A, ni la PA
 * la de la PC.
 *
 * Aquí está también saber si una serie es histórica (esSerieHistorica), que
 * usan la B y series.service.
 */
import { Prisma, type InvoiceSeries } from '@prisma/client';
import { prisma, type TransaccionBD as Tx } from '../config/database';
import { logger } from '../config/logger';
import type { TipoDocumentoSerie } from '../domain/series.model';
import { normalizarPlantillaId } from '../domain/plantillasFactura';
import { esClaveRepetida, esConflictoEscritura } from '../utils/reintento';

/** Serie de proformas de servicios (usa sola la plantilla C; al pasarla a factura, va a la C). */
export const SERIE_PC = { codigo: 'PC', descripcion: 'Proformas de servicios', tipoDocumento: 'PROFORMA' } as const;

/** Serie de proformas de envases (usa sola la plantilla A si la empresa repercute el IEEPNR; a factura, va a la A). */
export const SERIE_PA = { codigo: 'PA', descripcion: 'Proformas de envases', tipoDocumento: 'PROFORMA' } as const;

/** Serie de proformas de cerámica (usa sola la plantilla B si la empresa vende cerámica; a factura, va a la B). */
export const SERIE_PB = { codigo: 'PB', descripcion: 'Proformas de cerámica', tipoDocumento: 'PROFORMA' } as const;

/**
 * Series que toda empresa necesita: la general de facturas, la de rectificativas
 * y la de proformas de servicios (PC-1, PC-2...; no son facturas, no cuentan
 * para nada fiscal). Si el codigo ya lo usa otra serie de otro tipo, se prueban
 * los alternativos por orden (para las proformas, la P «Facturas proforma» de
 * siempre y, si tambien esta ocupada, la PF).
 */
const SEMILLAS: Array<{
  codigo: string;
  descripcion: string;
  tipoDocumento: TipoDocumentoSerie;
  alternativos?: Array<{ codigo: string; descripcion: string }>;
}> = [
  { codigo: 'A', descripcion: 'Serie general', tipoDocumento: 'FACTURA' },
  { codigo: 'R', descripcion: 'Facturas rectificativas', tipoDocumento: 'RECTIFICATIVA' },
  {
    ...SERIE_PC,
    alternativos: [
      { codigo: 'P', descripcion: 'Facturas proforma' },
      { codigo: 'PF', descripcion: 'Facturas proforma' },
    ],
  },
];

/**
 * Serie C de facturas (prestaciones de servicios; usa sola la plantilla C):
 * se crea en todas las empresas, las de antes y las nuevas, activa y sin ser
 * la predeterminada, si no hay ya una serie con el codigo C (de cualquier
 * tipo). Su numeracion es la suya, independiente de la A y la B.
 */
const SERIE_C = { codigo: 'C', descripcion: 'Prestaciones de servicios', tipoDocumento: 'FACTURA' } as const;

/** Serie B de facturas (cerámica; usa sola la plantilla B si la empresa vende cerámica). */
export const SERIE_B = { codigo: 'B', descripcion: 'Cerámica y materiales de construcción', tipoDocumento: 'FACTURA' } as const;

/**
 * Las casillas de Configuración > Facturación que crean series, ya con «la
 * empresa es española» dentro (fuera de España, las dos son falsas): «Vendo
 * cerámica y materiales de construcción» (B y PB) y «Repercuto el IEEPNR» (PA).
 */
export interface CasillasSeries {
  vendeCeramica: boolean;
  repercuteIeepnr: boolean;
}

/**
 * La serie (empresa, código): la que ya hay o, si no hay ninguna, la de
 * `create`. Si otra petición la crea a la vez (en MySQL el upsert de Prisma
 * lee y después inserta: P2002), se devuelve la que creó la otra.
 */
async function crearSiFalta(companyId: string, codigo: string, create: Prisma.InvoiceSeriesUncheckedCreateInput): Promise<InvoiceSeries> {
  const where = { companyId_codigo: { companyId, codigo } };
  try {
    return await prisma.invoiceSeries.upsert({ where, create, update: {} });
  } catch (err) {
    if (!esClaveRepetida(err)) throw err;
    const ya = await prisma.invoiceSeries.findUnique({ where });
    if (!ya) throw err;
    return ya;
  }
}

/**
 * Crea las series que le falten a la empresa (idempotente). `casillas` solo
 * se consulta (una vez) si falta alguna de las series B, PB o PA: dice si la
 * empresa es española y vende cerámica o repercute el IEEPNR. Devuelve si se
 * ha creado la B en esta llamada (o a la vez en otra: las dos lo dicen).
 */
export async function sembrarSeries(companyId: string, casillas: () => Promise<CasillasSeries>): Promise<{ serieBCreada: boolean }> {
  const existentes = await prisma.invoiceSeries.findMany({ where: { companyId }, select: { tipoDocumento: true, codigo: true } });
  const tipos = new Set(existentes.map((s) => s.tipoDocumento));
  const codigos = new Set(existentes.map((s) => s.codigo));
  // La C, la B, la PB y la PA, despues de las de siempre: en una empresa nueva,
  // la A y la PC se crean igual (y son las predeterminadas).
  for (const { alternativos = [], ...semilla } of SEMILLAS) {
    if (tipos.has(semilla.tipoDocumento)) continue;
    // La primera cuyo codigo no sea ya una serie de otro tipo.
    for (const codigo of [semilla, ...alternativos]) {
      const s = await crearSiFalta(companyId, codigo.codigo, { companyId, ...semilla, ...codigo, activa: true, porDefecto: true });
      if (s.tipoDocumento === semilla.tipoDocumento) break;
    }
  }
  if (!codigos.has(SERIE_C.codigo)) {
    await crearSiFalta(companyId, SERIE_C.codigo, { companyId, ...SERIE_C, activa: true, porDefecto: false });
  }
  // Empresa de antes: ya tenia sus proformas (la P) y aun no tiene la PC.
  if (tipos.has(SERIE_PC.tipoDocumento) && !codigos.has(SERIE_PC.codigo)) await incorporarSeriePC(companyId);

  const faltan = [SERIE_B, SERIE_PB, SERIE_PA].filter((s) => !codigos.has(s.codigo));
  if (faltan.length === 0) return { serieBCreada: false };
  const { vendeCeramica, repercuteIeepnr } = await casillas();
  let serieBCreada = false;
  // Sin plantilla elegida: usan la B o la A automatica mientras su casilla siga marcada.
  for (const serie of faltan) {
    if (!(serie.codigo === SERIE_PA.codigo ? repercuteIeepnr : vendeCeramica)) continue;
    const s = await crearSiFalta(companyId, serie.codigo, { companyId, ...serie, activa: true, porDefecto: false });
    if (serie.codigo === SERIE_B.codigo) serieBCreada = s.tipoDocumento === SERIE_B.tipoDocumento && s.activa && !s.plantilla;
  }
  return { serieBCreada };
}

/**
 * Empresa de antes (con series de proformas y sin la PC): crea la PC, activa.
 * Pasa a ser la predeterminada de proformas solo si la predeterminada de hoy
 * (normalmente la P) no tiene ninguna proforma numerada; si la tiene, la P
 * sigue siendo la predeterminada (Configuración > Series lo avisa). En los dos
 * casos la PC se lleva las observaciones por defecto de esa serie (condiciones,
 * datos del banco...), para que las proformas nuevas no las pierdan; su
 * plantilla no, porque la PC usa la C. La P no se toca. Todo dentro de una
 * transacción, con las series de proformas de la
 * empresa bloqueadas (como en actualizarSerie): dos peticiones a la vez crean
 * una sola PC y dejan una sola predeterminada. Si aun así la PC ya existe
 * (P2002), no se hace nada.
 */
/**
 * B8-TIDB-05: tras el FOR UPDATE de las series de proformas, lo demas son lecturas normales.
 * En TiDB solo ven lo ultimo confirmado si la transaccion se abre en READ COMMITTED.
 */
const AISLAMIENTO_SERIE_PC = { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted };

async function incorporarSeriePC(companyId: string): Promise<void> {
  const tipo = SERIE_PC.tipoDocumento;
  for (let intento = 0; ; intento++) {
    try {
      await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM InvoiceSeries WHERE companyId = ${companyId} AND tipoDocumento = ${tipo} FOR UPDATE`;
        const ya = await tx.invoiceSeries.findUnique({ where: { companyId_codigo: { companyId, codigo: SERIE_PC.codigo } }, select: { id: true } });
        if (ya) return;
        const actual = await tx.invoiceSeries.findFirst({
          where: { companyId, tipoDocumento: tipo, porDefecto: true, activa: true },
          select: { codigo: true, observacionesDefecto: true },
        });
        const conProformas = actual ? (await tx.incomeInvoice.count({ where: { companyId, serie: actual.codigo, numero: { not: null } } })) > 0 : false;
        if (!conProformas) {
          await tx.invoiceSeries.updateMany({ where: { companyId, tipoDocumento: tipo, porDefecto: true }, data: { porDefecto: false } });
        }
        await tx.invoiceSeries.create({
          data: { companyId, ...SERIE_PC, activa: true, porDefecto: !conProformas, observacionesDefecto: actual?.observacionesDefecto ?? null },
        });
      }, AISLAMIENTO_SERIE_PC);
      return;
    } catch (err) {
      if (esClaveRepetida(err)) return;
      // MySQL o TiDB pueden abortar una de las dos con un interbloqueo: se repite y ve lo que hizo la otra.
      if (!esInterbloqueo(err) || intento >= 2) throw err;
      await new Promise((r) => setTimeout(r, 20 + Math.floor(Math.random() * 60)));
    }
  }
}

/** Conflicto de escritura o interbloqueo de MySQL/TiDB: el criterio comun de utils/reintento. */
const esInterbloqueo = (e: unknown) => esConflictoEscritura(e);

/** ¿Hay en la serie alguna factura que no llegara del lector (la emitio la app)? */
export async function tieneFacturasDeLaApp(companyId: string, serie: string, bd: Pick<Tx, 'incomeInvoice'> = prisma): Promise<boolean> {
  const n = await bd.incomeInvoice.count({
    where: {
      companyId,
      serie,
      // Las antiguas del lector no tienen origen, pero si su documento leido.
      readerDocument: { is: null },
      OR: [{ origen: null }, { origen: { not: 'lector' } }],
    },
  });
  return n > 0;
}

/**
 * Serie historica: desactivada, con facturas del lector y ninguna emitida por
 * la app. Guarda la numeracion de otro programa (obtenerOCrearSerieHistorica):
 * no cuenta como una serie de la empresa que se haya desactivado.
 */
export async function esSerieHistorica(companyId: string, s: { codigo: string; activa: boolean }): Promise<boolean> {
  if (s.activa) return false;
  if (await tieneFacturasDeLaApp(companyId, s.codigo)) return false;
  return (await prisma.incomeInvoice.count({ where: { companyId, serie: s.codigo } })) > 0;
}

/**
 * Cómo está la serie B de una empresa que vende cerámica:
 *  - 'creada': se acaba de crear al guardar Configuración > Facturación;
 *  - 'activa': ya existía, activa y con la plantilla B;
 *  - 'pendiente': aún no existe (se crea al guardar la casilla o al abrir las series);
 *  - 'desactivada': existe pero está desactivada (no se activa sola);
 *  - 'historica': está desactivada y guarda facturas de otro programa leídas
 *    con el lector (esSerieHistorica). No hay que activarla: la app seguiría
 *    esa numeración y, si el otro programa sigue con la B, saldrían dos
 *    facturas con el mismo número (art. 6.1.a RD 1619/2012). El aviso dice que
 *    se cree otra serie con la plantilla B;
 *  - 'otroTipo': el código B lo usa una serie de rectificativas o de proformas;
 *  - 'otraPlantilla': es de facturas y activa, pero tiene elegida otra plantilla.
 * `aviso`: lo que la persona tiene que hacer (null si nada).
 */
export type EstadoSerieCeramica = 'creada' | 'activa' | 'pendiente' | 'desactivada' | 'historica' | 'otroTipo' | 'otraPlantilla';

export interface SerieCeramica {
  codigo: string;
  estado: EstadoSerieCeramica;
  aviso: string | null;
}

const NOMBRE_TIPO: Record<string, string> = {
  RECTIFICATIVA: 'rectificativas',
  RECTIFICATIVA_SIMPLIFICADA: 'rectificativas de tickets',
  PROFORMA: 'proformas',
};

const NOMBRE_PLANTILLA: Record<string, string> = { default: 'Estándar', A: 'Plantilla A (envases)', B: 'Plantilla B (cerámica)', C: 'Plantilla C (servicios)' };

type FilaSerieB = { tipoDocumento: string; activa: boolean; plantilla: string | null } | null;

/** Lo que hay que hacer cuando el código B no sirve para la serie de cerámica. */
const CREA_OTRA_SERIE = 'Para facturar cerámica, crea en Configuración > Series una serie de facturas con otro código y elige en ella la «Plantilla B (cerámica)».';

function describir(fila: FilaSerieB, creada: boolean, historica: boolean): SerieCeramica {
  const codigo = SERIE_B.codigo;
  if (!fila) return { codigo, estado: 'pendiente', aviso: null };
  if (fila.tipoDocumento !== SERIE_B.tipoDocumento) {
    const tipo = NOMBRE_TIPO[fila.tipoDocumento] ?? fila.tipoDocumento.toLowerCase();
    return {
      codigo,
      estado: 'otroTipo',
      aviso: `El código B ya lo usa tu serie de ${tipo}, así que no se ha creado la serie B de facturas. ${CREA_OTRA_SERIE}`,
    };
  }
  if (historica) {
    return {
      codigo,
      estado: 'historica',
      aviso:
        'La serie B guarda facturas de otro programa que has registrado con el lector, así que no se ha creado la serie B de cerámica. ' +
        `No la actives: si ese programa sigue numerando en la B, saldrían dos facturas con el mismo número. ${CREA_OTRA_SERIE}`,
    };
  }
  if (!fila.activa) {
    return {
      codigo,
      estado: 'desactivada',
      aviso: 'La serie B está desactivada. Para hacer facturas de cerámica con la plantilla B, actívala en Configuración > Series.',
    };
  }
  const elegida = fila.plantilla ? normalizarPlantillaId(fila.plantilla) : null;
  if (elegida && elegida !== 'B') {
    return {
      codigo,
      estado: 'otraPlantilla',
      aviso:
        `La serie B tiene elegida la ${NOMBRE_PLANTILLA[elegida] ?? elegida} en Configuración > Series. ` +
        'Para que sus facturas salgan con las columnas de cerámica, pon allí la plantilla «Automática» o la «Plantilla B (cerámica)».',
    };
  }
  return { codigo, estado: creada ? 'creada' : 'activa', aviso: null };
}

/** Lee la serie B y dice cómo está (solo lee). */
async function describirSerieB(companyId: string, creada: boolean): Promise<SerieCeramica> {
  const fila: FilaSerieB = await prisma.invoiceSeries.findUnique({
    where: { companyId_codigo: { companyId, codigo: SERIE_B.codigo } },
    select: { tipoDocumento: true, activa: true, plantilla: true },
  });
  // Solo se mira si es historica cuando es de facturas y esta desactivada (esSerieHistorica no consulta nada si esta activa).
  const historica = !!fila && fila.tipoDocumento === SERIE_B.tipoDocumento && (await esSerieHistorica(companyId, { codigo: SERIE_B.codigo, activa: fila.activa }));
  return describir(fila, creada, historica);
}

/** Cómo está la serie B, sin crear nada (GET de Configuración > Facturación). Sin la tabla (prisma simulado), null. */
export async function estadoSerieCeramica(companyId: string): Promise<SerieCeramica | null> {
  if (typeof (prisma as unknown as { invoiceSeries?: { findUnique?: unknown } }).invoiceSeries?.findUnique !== 'function') return null;
  return describirSerieB(companyId, false);
}

/**
 * Configuración > Facturación acaba de guardarse con alguna de las casillas
 * que crean series marcada (empresa española): crea las que falten (B y PB
 * con cerámica, PA con el IEEPNR). Si el código PA o PB ya lo usa otra serie
 * que no es de proformas, no se toca y queda en el log (la pantalla lo explica
 * con la lista de series de proformas).
 */
export async function prepararSeriesDeCasillas(companyId: string, casillas: CasillasSeries): Promise<{ serieBCreada: boolean }> {
  const r = await sembrarSeries(companyId, async () => casillas);
  const quiere = [...(casillas.vendeCeramica ? [SERIE_PB.codigo] : []), ...(casillas.repercuteIeepnr ? [SERIE_PA.codigo] : [])];
  if (quiere.length) {
    const ocupadas = await prisma.invoiceSeries.findMany({
      where: { companyId, codigo: { in: quiere }, NOT: { tipoDocumento: SERIE_PC.tipoDocumento } },
      select: { codigo: true, tipoDocumento: true },
    });
    for (const o of ocupadas) {
      logger.warn('[series] No se crea la serie de proformas: su código ya lo usa otra serie', { companyId, codigo: o.codigo, tipoDocumento: o.tipoDocumento });
    }
  }
  return r;
}

/**
 * La empresa (española) acaba de quedar con «Vendo cerámica» marcada: crea las
 * series que falten, la B y la PB incluidas si ninguna serie usa sus códigos
 * (y la PA si `casillas` dice que también repercute el IEEPNR), y dice cómo
 * queda la B. Una B que ya existe no se toca (ni se activa ni se le cambia la
 * plantilla): el aviso dice qué hacer.
 */
export async function prepararSerieCeramica(
  companyId: string,
  casillas: CasillasSeries = { vendeCeramica: true, repercuteIeepnr: false },
): Promise<SerieCeramica> {
  const { serieBCreada } = await prepararSeriesDeCasillas(companyId, { ...casillas, vendeCeramica: true });
  return describirSerieB(companyId, serieBCreada);
}
