/**
 * Facturas de 2026 pendientes de cobro o de pago a 31-12 (partidas
 * pendientes de «Traer la contabilidad de 2026»).
 *
 * Su saldo ya esta en la apertura del 1-1-2027: no generan asiento ni IVA.
 * Cuando se cobran o se pagan en 2027, el asiento va de tesoreria (572 o 570)
 * contra la subcuenta de la partida (430, 400 o 410 del tercero), con la
 * comision del banco a la 626 si la hay. La liquidacion se guarda en
 * InvoicePayment con invoiceType 'PARTIDA' (invoiceId = id de la partida),
 * y el asiento lleva invoiceType 'PARTIDA' con el mismo id.
 *
 * Una partida de importe negativo (anticipo de un cliente, abono de un
 * proveedor pendiente de aplicar) se liquida con importes negativos: el
 * asiento sale con las columnas al reves.
 *
 * Por ahora solo en euros: una partida en otra moneda no se liquida desde
 * aqui (no hay su contravalor a 31-12 para calcular la diferencia de cambio).
 */
import { Prisma } from '@prisma/client';
import { prisma, type TransaccionBD } from '../../config/database';
import { badRequest, conflict, notFound } from '../../utils/http-errors';
import { aCentimos, importeTexto } from '../../utils/money';
import { hoyEspana } from '../../utils/fechas';
import { conReintento, esClaveRepetida } from '../../utils/reintento';
import { fechaContableGasto, GASTO_VIGENTE } from '../../domain/factura-gasto.model';
import { CLAVE_IDEMPOTENCIA, CLAVE_IDEMPOTENCIA_NO_VALIDA } from '../../schemas/entradas.schemas';
import { registrarAuditoriaEnTransaccion } from '../auditoria.service';
import { asegurarPlanContableEmpresa } from '../chart-of-accounts.service';
import { cuentaCajaEmpresa } from '../cuentaCaja.service';
import { asegurarCajaEnPlan } from '../nominas/plan';
import { bloquearYComprobarFechaAbierta, comprobarFechaAbierta, exigirFechaContabilizable, fechaAbierta, prepararBloqueoFecha } from '../periodos.service';
import { anuladoSinContar, rectificativasEnPendientes } from '../cobrosGestoria.service';
import { monedaDeCuenta } from '../perfilEmpresa.service';
import { soltarMovimientosDeAsiento } from '../movimientosDeAsientos';
import { exigirSubcuentaDeBanco, nombreSubcuentaBanco } from '../subcuentaBanco.service';
import { aperturaPorCarga } from './aperturaCarga';
import { explicarDiferencia, gruposUnidos, type Apunte } from './explicarDiferencia';

const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
const FECHA_RE = /^\d{4}-\d{2}-\d{2}$/;
/**
 * Aislamiento de las transacciones que bloquean la partida y despues releen lo liquidado
 * (B8-TIDB-02): en TiDB una lectura normal ve la foto del inicio de la transaccion y la
 * que espera el bloqueo no veria lo que la otra acaba de confirmar. Con READ COMMITTED si.
 */
const AISLAMIENTO_PARTIDAS = { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted };
const CUENTA_COMISION = '626';

export type TipoPartida = 'COBRO' | 'PAGO';
export type EstadoPartida = 'PENDIENTE' | 'PARCIAL' | 'LIQUIDADA' | 'ANULADA';

const TXT = {
  COBRO: { cobro: 'cobro', Cobro: 'Cobro', prefijo: 'COBRO', cobrada: 'cobrada' },
  PAGO: { cobro: 'pago', Cobro: 'Pago', prefijo: 'PAGO', cobrada: 'pagada' },
} as const;

export interface LiquidacionVista {
  id: string;
  fecha: string;
  importe: number;
  comision: number;
  cuentaTesoreria: string;
  estado: 'ACTIVO' | 'ANULADO';
  asiento: string | null;
  nota: string | null;
}

export interface PartidaVista {
  id: string;
  tipo: TipoPartida;
  subcuenta: string;
  tercero: string;
  customerId: string | null;
  supplierId: string | null;
  incomeInvoiceId: string | null;
  expenseInvoiceId: string | null;
  numeroDocumento: string;
  fechaDocumento: string | null;
  fechaVencimiento: string | null;
  importeOriginal: number | null;
  /** Pendiente a 31-12 (lo que vino de la gestoria). */
  importeInicial: number;
  /** Cobrado o pagado en el ejercicio (liquidaciones activas y abonos del proveedor aplicados). */
  liquidado: number;
  /** De lo liquidado, lo que se ha descontado con abonos (del proveedor o al cliente), sin movimiento de dinero. */
  compensado: number;
  /** De lo liquidado, lo que se cobro (o se devolvio) en la propia factura de la app antes de traer la carga. */
  enFactura: number;
  /** Lo que queda. */
  pendiente: number;
  moneda: string;
  sinDetalle: boolean;
  estado: EstadoPartida;
  vencida: boolean;
}

type Db = TransaccionBD | typeof prisma;
type FilaPartida = Awaited<ReturnType<typeof prisma.partidaPendiente.findFirstOrThrow>>;

/**
 * Estado a partir de lo liquidado, con el signo de la partida. Al reves, se debe mas que al principio (un abono que la rebajaba se uso
 * en otra cosa). Y por lo mismo, una a favor puede pasar a deberse: no esta liquidada.
 */
export function estadoPartida(inicial: number, liquidado: number): EstadoPartida {
  const hecho = aCentimos(liquidado) * (inicial < 0 ? -1 : 1);
  if (hecho <= 0) return 'PENDIENTE';
  if (inicial < 0 && hecho > -aCentimos(inicial)) return 'PARCIAL';
  return hecho >= Math.abs(aCentimos(inicial)) ? 'LIQUIDADA' : 'PARCIAL';
}

/**
 * Apuntes de la liquidacion de una partida (funcion pura). Importe y comision
 * con el signo de la partida; un apunte negativo pasa a la otra columna.
 *  - Cobro: tesoreria al debe (importe - comision), 626 al debe, tercero al haber.
 *  - Pago: tercero al debe, 626 al debe, tesoreria al haber (importe + comision).
 */
export function apuntesLiquidacion(
  tipo: TipoPartida,
  importe: number,
  comision: number,
  cuentas: { tesoreria: { cuenta: string; nombre: string }; tercero: { cuenta: string; nombre: string } },
): Array<{ cuenta: string; nombre: string; debe: number; haber: number }> {
  const brutos: Array<{ cuenta: string; nombre: string; saldo: number }> =
    tipo === 'COBRO'
      ? [
          { ...cuentas.tesoreria, saldo: r2(importe - comision) },
          { cuenta: CUENTA_COMISION, nombre: 'Servicios bancarios y similares', saldo: comision },
          { ...cuentas.tercero, saldo: -importe },
        ]
      : [
          { ...cuentas.tercero, saldo: importe },
          { cuenta: CUENTA_COMISION, nombre: 'Servicios bancarios y similares', saldo: comision },
          { ...cuentas.tesoreria, saldo: r2(-(importe + comision)) },
        ];
  return brutos
    .filter((b) => aCentimos(b.saldo) !== 0)
    .map((b) => ({ cuenta: b.cuenta, nombre: b.nombre, debe: b.saldo > 0 ? r2(b.saldo) : 0, haber: b.saldo < 0 ? r2(-b.saldo) : 0 }));
}

/** Numero de factura para casar el de una partida con el que se escribio en un abono: sin espacios y en mayusculas. */
export const numeroComparable = (n: string | null | undefined): string => (n ?? '').replace(/\s+/g, '').toUpperCase();

const CAMPOS_ENLACE = { id: true, tipo: true, supplierId: true, incomeInvoiceId: true, expenseInvoiceId: true, customerId: true, numeroDocumento: true, moneda: true, cargaId: true, importePendiente: true } as const;
type FilaPartidaEnlace = FilaEnlace & { importePendiente: number };
type FilaEnlace = { id: string; tipo: string; supplierId: string | null; incomeInvoiceId: string | null; expenseInvoiceId: string | null; customerId: string | null; numeroDocumento: string; moneda: string; cargaId: string };

/** La factura de una partida de pago que no esta en la app: su proveedor y su numero. */
const deFuera = (supplierId: string | null | undefined, numero: string | null) => `${supplierId}|${numeroComparable(numero)}`;

/**
 * Lo aplicado con abonos de proveedor a cada documento, en centimos: compensaciones
 * activas con fecha desde la apertura (las de antes ya estan en lo pendiente
 * que dio la gestoria). `inicios`: por documento, su apertura.
 *  - Las que recibe una factura de la app, en positivo.
 *  - Las de un abono aplicado a una factura «de fuera de la app» del mismo
 *    proveedor con el numero de la partida, en positivo.
 *  - Las de un abono aplicadas a otras, en negativo.
 */
async function compensadoPorDocumento(db: Db, companyId: string, inicios: Map<string, string>, enLaApp: string[], proveedores: string[], hasta?: string): Promise<Map<string, number>> {
  const abonosProveedor = proveedores.length
    ? await db.expenseInvoice.findMany({ where: { companyId, supplierId: { in: proveedores }, totalFactura: { lt: 0 } }, select: { id: true, supplierId: true } })
    : [];
  const proveedorDeAbono = new Map(abonosProveedor.map((a) => [a.id, a.supplierId]));
  const condiciones = [
    ...(enLaApp.length ? [{ facturaId: { in: enLaApp } }, { abonoId: { in: enLaApp } }] : []),
    ...(abonosProveedor.length ? [{ facturaId: null, abonoId: { in: abonosProveedor.map((a) => a.id) } }] : []),
  ];
  const out = new Map<string, number>();
  if (!condiciones.length) return out;
  const desde = [...inicios.values()].sort()[0] ?? '0000-01-01';
  const cs = await db.compensacionGasto.findMany({
    where: { companyId, estado: 'ACTIVO', fecha: { gte: desde, ...(hasta ? { lte: hasta } : {}) }, OR: condiciones },
    select: { abonoId: true, facturaId: true, numeroFuera: true, fecha: true, importe: true },
  });
  const sumar = (doc: string, fecha: string, cent: number) => {
    const inicio = inicios.get(doc);
    if (inicio !== undefined && fecha >= inicio) out.set(doc, (out.get(doc) ?? 0) + cent);
  };
  for (const c of cs) {
    sumar(c.facturaId ?? deFuera(proveedorDeAbono.get(c.abonoId), c.numeroFuera), c.fecha, aCentimos(Number(c.importe)));
    sumar(c.abonoId, c.fecha, -aCentimos(Number(c.importe)));
  }
  return out;
}

/** Una rectificativa de compra de antes de la apertura sin su propio pendiente: la gestoria la dejo en el de las facturas que rectifica. */
interface CompraIncluida {
  id: string;
  /** En centimos, con su signo. */
  total: number;
  /** Lo que toca a cada factura con partida, en centimos: lo de las que no la tienen, a la primera. */
  partes: Map<string, number>;
  partidas: FilaPartidaEnlace[];
}

async function comprasIncluidas(db: Db, companyId: string, filas: FilaPartidaEnlace[]): Promise<CompraIncluida[]> {
  const pagos = filas.filter((f) => f.tipo === 'PAGO' && f.expenseInvoiceId).sort((a, b) => (a.id < b.id ? -1 : 1));
  if (!pagos.length) return [];
  const ids = [...new Set(pagos.map((f) => f.expenseInvoiceId!))];
  const rectificativas = await db.expenseInvoice.findMany({
    where: { companyId, ...GASTO_VIGENTE, id: { notIn: ids }, rectifica: { some: { originalId: { in: ids } } } },
    select: { id: true, fechaEmision: true, fechaRegistro: true, totalFactura: true, rectifica: { select: { originalId: true, baseRectificada: true, cuotaRectificada: true, retencionRectificada: true } } },
    orderBy: [{ fechaEmision: 'asc' }, { id: 'asc' }],
  });
  if (!rectificativas.length) return [];
  const [apertura, conPendiente] = await Promise.all([
    aperturaPorCarga(db, companyId, pagos.map((f) => f.cargaId)),
    db.partidaPendiente.findMany({ where: { companyId, tipo: 'PAGO', estado: { not: 'ANULADA' }, expenseInvoiceId: { in: rectificativas.map((r) => r.id) } }, select: { expenseInvoiceId: true } }),
  ]);
  const conPartida = new Set(conPendiente.map((p) => p.expenseInvoiceId));
  return rectificativas
    .filter((r) => !conPartida.has(r.id))
    .map((r) => {
      const originales = new Set(r.rectifica.map((e) => e.originalId));
      // La de diciembre registrada en enero no la tiene la gestoria: cuenta su fecha contable.
      const partidas = pagos.filter((f) => originales.has(f.expenseInvoiceId) && fechaContableGasto(r) < (apertura.get(f.cargaId) ?? '0000-01-01'));
      const partes = new Map(partidas.map((f) => [f.expenseInvoiceId!, 0]));
      const total = aCentimos(Number(r.totalFactura));
      let resto = total;
      for (const e of r.rectifica) {
        if (!e.originalId || !partes.has(e.originalId)) continue;
        const parte = aCentimos(Number(e.baseRectificada ?? 0)) + aCentimos(Number(e.cuotaRectificada ?? 0)) - aCentimos(Number(e.retencionRectificada ?? 0));
        partes.set(e.originalId, partes.get(e.originalId)! + parte);
        resto -= parte;
      }
      const [primera] = partes.keys();
      if (primera) partes.set(primera, partes.get(primera)! + resto);
      return { id: r.id, total, partes, partidas };
    })
    .filter((r) => r.partidas.length);
}

/**
 * De estas compras, las rectificativas que la gestoria dejo en el pendiente de la factura que rectifican: con que partidas y,
 * en centimos y con el signo de la rectificativa, lo que queda en ellas y lo que se paga (o se devuelve) en ella (MovidoEnPagos.aqui).
 */
export async function comprasEnOtroPendiente(db: Db, companyId: string, ids: string[]): Promise<Map<string, { partidas: string[]; alli: number; aqui: number }>> {
  const out = new Map<string, { partidas: string[]; alli: number; aqui: number }>();
  const enlaces = ids.length ? await db.expenseInvoiceRectificada.findMany({ where: { companyId, rectificativaId: { in: ids }, originalId: { not: null } }, select: { originalId: true } }) : [];
  if (!enlaces.length) return out;
  const partidas = await db.partidaPendiente.findMany({ where: { companyId, tipo: 'PAGO', estado: { not: 'ANULADA' }, expenseInvoiceId: { in: enlaces.map((e) => e.originalId!) } }, select: { id: true } });
  if (!partidas.length) return out;
  const { incluidas, compras } = await compensadoYAbonos(db, companyId, partidas.map((p) => p.id));
  for (const r of incluidas) {
    if (!ids.includes(r.id)) continue;
    const signo = r.total < 0 ? -1 : 1;
    const alli = r.partidas.reduce((x, f) => x + Math.max(0, signo * (aCentimos(f.importePendiente) - (compras.hecho.get(f.id) ?? 0))), 0);
    out.set(r.id, { partidas: r.partidas.map((f) => f.id), alli: signo * alli, aqui: compras.aqui.get(r.id) ?? 0 });
  }
  return out;
}

/** Lo que un abono de venta (o una sustituta que baja) puede rebajar de unas partidas, en centimos. */
interface RebajaVenta {
  rectificativaId: string;
  /** La partida que rebaja o, si rectifica una factura de la app, las de esa factura. */
  partidas: string[];
  /** El abono va contra la partida (partidaPendienteId), no contra una factura de la app. */
  directa: boolean;
  centimos: number;
  /** Lo mas que puede rebajar: en un abono, lo que no se ha devuelto al cliente. */
  tope: number;
}

/**
 * La factura que se rectifica por cada una: ella misma o, si es una sustituta, su original (las
 * rectificativas de despues van siempre contra la original).
 */
async function originalesDe(db: Db, companyId: string, facturaIds: string[]): Promise<Map<string, string>> {
  if (!facturaIds.length) return new Map();
  const fs = await db.incomeInvoice.findMany({ where: { companyId, id: { in: facturaIds } }, select: { id: true, tipoRectificativa: true, facturaOriginalId: true } });
  return new Map(fs.map((f) => [f.id, f.tipoRectificativa === 'S' && f.facturaOriginalId ? f.facturaOriginalId : f.id]));
}

/**
 * Lo que rebajan las rectificativas de venta emitidas de cada partida de cobro,
 * sin mirar lo que queda en ella: las enlazadas a la partida
 * (IncomeInvoiceRectificada.partidaPendienteId) y las de la factura de la app
 * que esta enlazada a ella (o de su original, si es una sustituta): sus abonos y, por sustitucion, la
 * diferencia si baja. Solo con fecha desde la apertura (lo de antes ya esta en
 * lo pendiente que dio la gestoria), por orden de fecha y numero. De una factura, primero su
 * partida con ficha de cliente: el asiento del abono va a la cuenta del cliente.
 */
async function rebajasDeVenta(db: Db, companyId: string, filas: FilaEnlace[], hasta?: string): Promise<RebajaVenta[]> {
  const cobros = filas.filter((f) => f.tipo === 'COBRO');
  if (!cobros.length) return [];
  const apertura = await aperturaPorCarga(db, companyId, cobros.map((f) => f.cargaId));
  const enlazadas = cobros.filter((f) => f.incomeInvoiceId);
  // Lo que baja una factura va en la moneda de cuenta: no se resta de una partida en otra.
  const moneda = enlazadas.length ? await monedaDeCuenta(companyId, db) : '';
  const original = await originalesDe(db, companyId, [...new Set(enlazadas.filter((f) => f.moneda === moneda).map((f) => f.incomeInvoiceId!))]);
  const facturas = [...new Set(original.values())];
  const emitida = { estadoDocumento: 'FINAL', ...(hasta ? { fechaEmision: { lte: hasta } } : {}) };
  const datos = { fechaEmision: true, numero: true, totalFactura: true, tipoRectificativa: true } as const;
  const enlaces: Array<{
    rectificativaId: string;
    partidaPendienteId: string | null;
    originalId: string | null;
    centimos: number;
    rectificativa: { fechaEmision: string; numero: number | null; totalFactura: unknown; tipoRectificativa: string | null };
  }> = (
    await db.incomeInvoiceRectificada.findMany({
      where: {
        companyId,
        OR: [{ partidaPendienteId: { in: cobros.map((f) => f.id) } }, ...(facturas.length ? [{ originalId: { in: facturas } }] : [])],
        rectificativa: emitida,
      },
      select: { rectificativaId: true, partidaPendienteId: true, originalId: true, baseRectificada: true, cuotaRectificada: true, retencionRectificada: true, rectificativa: { select: datos } },
    })
  ).map((e) => ({ ...e, centimos: -(aCentimos(Number(e.baseRectificada ?? 0)) + aCentimos(Number(e.cuotaRectificada ?? 0)) - aCentimos(Number(e.retencionRectificada ?? 0))) }));
  if (facturas.length) {
    // Las de antes de existir las filas de detalle solo tienen facturaOriginalId.
    const antiguas = await db.incomeInvoice.findMany({
      where: { companyId, facturaOriginalId: { in: facturas }, enlacesRectifica: { none: {} }, ...emitida },
      select: { id: true, facturaOriginalId: true, ...datos },
    });
    const totales = antiguas.length ? await db.incomeInvoice.findMany({ where: { companyId, id: { in: facturas } }, select: { id: true, totalFactura: true } }) : [];
    for (const { id, facturaOriginalId, ...rectificativa } of antiguas) {
      const total = aCentimos(Number(rectificativa.totalFactura));
      const centimos = (rectificativa.tipoRectificativa === 'S' ? aCentimos(Number(totales.find((o) => o.id === facturaOriginalId)?.totalFactura ?? 0)) : 0) - total;
      enlaces.push({ rectificativaId: id, partidaPendienteId: null, originalId: facturaOriginalId, centimos, rectificativa });
    }
  }
  const abonos = [...new Set(enlaces.filter((e) => Number(e.rectificativa.totalFactura) < 0).map((e) => e.rectificativaId))];
  const devuelto = new Map(
    abonos.length
      ? (
          await db.invoicePayment.groupBy({
            by: ['invoiceId'],
            where: { companyId, invoiceType: 'INGRESO', estado: 'ACTIVO', invoiceId: { in: abonos }, ...(hasta ? { fecha: { lte: hasta } } : {}) },
            _sum: { importe: true },
          })
        ).map((x) => [x.invoiceId, aCentimos(Number(x._sum.importe ?? 0))] as const)
      : [],
  );
  return enlaces
    .sort((a, b) => a.rectificativa.fechaEmision.localeCompare(b.rectificativa.fechaEmision) || (a.rectificativa.numero ?? 0) - (b.rectificativa.numero ?? 0))
    .flatMap((e) => {
      const directa = !!e.partidaPendienteId;
      const suyas = cobros
        .filter(
          (f) =>
            (directa ? f.id === e.partidaPendienteId : !!f.incomeInvoiceId && f.moneda === moneda && original.get(f.incomeInvoiceId) === e.originalId) &&
            e.rectificativa.fechaEmision >= (apertura.get(f.cargaId) ?? '0000-01-01'),
        )
        .sort((a, b) => Number(!a.customerId) - Number(!b.customerId) || (a.id < b.id ? -1 : 1));
      const total = aCentimos(Number(e.rectificativa.totalFactura));
      // La que sube una factura de la app se cobra en ella: no toca la partida.
      if (!suyas.length || (!directa && (e.centimos <= 0 || (total >= 0 && e.rectificativa.tipoRectificativa !== 'S')))) return [];
      const tope = total < 0 ? Math.max(0, -total + (devuelto.get(e.rectificativaId) ?? 0)) : Infinity;
      return [{ rectificativaId: e.rectificativaId, partidas: suyas.map((f) => f.id), directa, centimos: e.centimos, tope }];
    });
}

function agrupar<T>(xs: T[], clave: (x: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const x of xs) {
    const k = clave(x);
    const g = out.get(k);
    if (g) g.push(x);
    else out.set(k, [x]);
  }
  return out;
}

/** Lo cobrado (en negativo, lo devuelto) en una factura de la app que cuenta en sus partidas, en centimos. */
interface CobroEnFactura {
  facturaId: string;
  partidas: string[];
  centimos: number;
}

/**
 * Lo cobrado desde la apertura en las ventas de la app que tienen partida, antes de traer la carga:
 * la gestoria no lo sabe y su pendiente entra entero. No cuenta lo que se cobra en la factura
 * aunque tenga partida: un cobro de antes de la apertura que se anulo despues (recibo devuelto) y lo que
 * sube una sustituta de despues. Los cobros de la original y de sus sustitutas van a las partidas de cualquiera de ellas; las
 * devoluciones de un abono y los cobros de una rectificativa que sube, a la suya o, si la gestoria lo dejo en la factura, a la de esta.
 */
async function cobradoEnVentas(db: Db, companyId: string, filas: Array<FilaEnlace & { importePendiente: number }>, hasta?: string): Promise<CobroEnFactura[]> {
  const enlazadas = filas.filter((f) => f.tipo === 'COBRO' && f.incomeInvoiceId);
  if (!enlazadas.length) return [];
  // Los cobros van en la moneda de cuenta: no se restan de una partida en otra.
  const moneda = await monedaDeCuenta(companyId, db);
  const suyas = enlazadas.filter((f) => f.moneda === moneda);
  const original = await originalesDe(db, companyId, [...new Set(suyas.map((f) => f.incomeInvoiceId!))]);
  const originales = [...new Set(original.values())];
  if (!originales.length) return [];
  const docs = await db.incomeInvoice.findMany({
    where: { companyId, estadoDocumento: 'FINAL', ...(hasta ? { fechaEmision: { lte: hasta } } : {}), OR: [{ id: { in: originales } }, { facturaOriginalId: { in: originales } }, { enlacesRectifica: { some: { originalId: { in: originales } } } }] },
    select: { id: true, fechaEmision: true, numero: true, totalFactura: true, tipoRectificativa: true, facturaOriginalId: true, enlacesRectifica: { select: { originalId: true }, orderBy: { originalId: 'asc' } } },
    orderBy: [{ fechaEmision: 'asc' }, { numero: 'asc' }],
  });
  const apertura = await aperturaPorCarga(db, companyId, suyas.map((f) => f.cargaId));
  const desde = [...apertura.values()].sort()[0] ?? '0000-01-01';
  const ids = docs.map((d) => d.id);
  const { activos: cobrado, anulados } = await movidoDesde(db, companyId, 'INGRESO', ids, desde, hasta);
  if (!cobrado.size) return [];
  // Un recibo de antes devuelto y vuelto a cobrar no salda el pendiente. Si la gestoria no lo habia contado, no se debe otra vez: si lo salda.
  const sinContar = anulados.size ? await anuladoSinContar(db, companyId) : new Map<string, number>();
  // La rectificativa que tiene su propio pendiente se cobra o se devuelve en el, aunque no este entre los pedidos.
  const conPendiente = await db.partidaPendiente.findMany({ where: { companyId, tipo: 'COBRO', estado: { not: 'ANULADA' }, incomeInvoiceId: { in: ids } }, select: { incomeInvoiceId: true } });
  const conPartida = new Set(conPendiente.map((f) => f.incomeInvoiceId!));
  /** Lo anulado que se vuelve a deber. Lo que no conto la gestoria sale en la factura que contaba entonces (la sustituta), no en la del recibo. */
  const sinRecuperar = (ids: string[]) => {
    const devuelto = ids.reduce((s, id) => s + (anulados.get(id) ?? 0), 0);
    const noContado = ids.reduce((s, id) => s + (sinContar.get(id) ?? 0), 0);
    return devuelto > 0 ? Math.max(0, devuelto - Math.max(0, noContado)) : Math.min(0, devuelto - Math.min(0, noContado));
  };
  const suma = (ds: typeof docs) => ds.reduce((s, d) => s + (cobrado.get(d.id) ?? 0), 0) - sinRecuperar(ds.map((d) => d.id));
  const totales = new Map(docs.map((d) => [d.id, aCentimos(Number(d.totalFactura))]));
  const total = (d?: (typeof docs)[number]) => (d && totales.get(d.id)) ?? 0;
  const partidasDe = agrupar(suyas, (f) => original.get(f.incomeInvoiceId!)!);
  const familiaDe = agrupar(docs, (d) => (d.tipoRectificativa === 'S' && d.facturaOriginalId) || d.id);
  const deOriginal = new Map<string, { inicio: string; debe: string[]; aFavor: string[] }>();
  const out: CobroEnFactura[] = [];
  for (const o of originales) {
    const partidas = partidasDe.get(o)!.sort((a, b) => Number(!a.customerId) - Number(!b.customerId) || (a.id < b.id ? -1 : 1));
    const conSigno = (signo: 1 | -1) => partidas.filter((f) => Math.sign(f.importePendiente) === signo).map((f) => f.id);
    const inicio = apertura.get(partidas[0].cargaId) ?? desde;
    const familia = familiaDe.get(o) ?? [];
    const deAntes = familia.filter((d) => d.fechaEmision < inicio);
    const sustitutas = familia.filter((d) => d.fechaEmision >= inicio);
    if (total(deAntes.at(-1)) < 0) out.push({ facturaId: o, partidas: conSigno(-1), centimos: Math.min(0, suma(deAntes)) });
    else {
      const sube = sustitutas.length ? Math.max(0, total(sustitutas.at(-1)) - total(deAntes.at(-1))) : 0;
      out.push({ facturaId: o, partidas: conSigno(1), centimos: Math.max(0, suma(deAntes) + Math.max(0, suma(sustitutas) - sube)) });
      deOriginal.set(o, { inicio, debe: conSigno(1), aFavor: conSigno(-1) });
    }
  }
  // Las rectificativas de antes sin su propio pendiente estan en el de la factura. De varias facturas, la gestoria pudo dejarlo en cualquiera de ellas.
  const originalDe = new Map(docs.map((d) => [d.id, (d.tipoRectificativa === 'S' && d.facturaOriginalId) || d.id]));
  let dondeEstan: Awaited<ReturnType<typeof rectificativasEnPendientes>> | undefined;
  for (const r of docs.filter((d) => d.tipoRectificativa !== 'S' && !conPartida.has(d.id))) {
    const rectificadas = [...new Set(r.enlacesRectifica.length ? r.enlacesRectifica.map((e) => e.originalId) : [r.facturaOriginalId])];
    const suyas = rectificadas.flatMap((o) => (o && deOriginal.has(o) ? [deOriginal.get(o)!] : [])).filter((x) => r.fechaEmision < x.inicio);
    const sube = total(r) > 0;
    let centimos = sube ? Math.max(0, suma([r])) : Math.min(0, suma([r]));
    if (sube && centimos && suyas.length > 1) {
      dondeEstan ??= await rectificativasEnPendientes(db, companyId);
      for (const { facturaId, debia } of dondeEstan.get(r.id) ?? []) {
        const suya = Math.min(centimos, debia);
        out.push({ facturaId: r.id, partidas: deOriginal.get(originalDe.get(facturaId) ?? facturaId)?.debe ?? [], centimos: suya });
        centimos -= suya;
      }
    }
    out.push({ facturaId: r.id, partidas: suyas.flatMap((x) => (sube ? x.debe : x.aFavor)), centimos });
  }
  return out.filter((c) => c.centimos && c.partidas.length);
}

/** Lo que mueve las partidas de pago ademas de sus propios pagos, en centimos. */
interface MovidoEnPagos {
  /** Por partida, lo aplicado con abonos. En negativo, lo que la rebajaba un abono de antes que se uso en otra. */
  compensado: Map<string, number>;
  /** Lo pagado (en un abono, lo que devolvio el proveedor) en facturas de la app. */
  enFactura: CobroAplicado[];
  /** Por partida, todo: sus pagos, lo compensado y lo pagado en las facturas. */
  hecho: Map<string, number>;
  /**
   * Por rectificativa sin partida (CompraIncluida), con su signo, lo que no esta en el pendiente de la factura: lo que se pago
   * de ella antes de la apertura, devolvio el banco despues y no se ha repetido y, de un abono, lo pagado de mas en la factura que rebaja.
   */
  aqui: Map<string, number>;
}

/**
 * Lo aplicado con abonos y lo pagado en las compras de la app desde la apertura, en las partidas de pago. Por este orden, y
 * donde quede algo tras lo pagado en ellas (`pagado`, en euros):
 *  1. Los abonos que recibe (o, si es un abono, los que da) la factura de cada partida: un abono de 2027 sobre una de 2026 rebaja una
 *     sola vez lo que queda por pagar de ella, aunque venga en varias subcuentas. Lo que no cabe, en la ultima.
 *  2. Lo pagado en esa factura antes de traer la carga. Un pago de antes devuelto por el banco y repetido no la salda, salvo que
 *     la gestoria no lo hubiera contado (entonces lo dejo pendiente entero).
 *  3. Lo de las rectificativas que la gestoria dejo en el pendiente de la factura (`incluidas`): cubre primero lo que devolvio el banco. Un
 *     abono cobrado o aplicado a otra ya no la rebaja.
 */
async function movidoEnPagos(db: Db, companyId: string, filas: FilaPartidaEnlace[], pagado: Map<string, number>, incluidas: CompraIncluida[], hasta?: string): Promise<MovidoEnPagos> {
  const out: MovidoEnPagos = { compensado: new Map(), enFactura: [], hecho: new Map(), aqui: new Map() };
  const pagos = filas.filter((f) => f.tipo === 'PAGO').sort((a, b) => (a.id < b.id ? -1 : 1));
  if (!pagos.length) return out;
  for (const f of pagos) out.hecho.set(f.id, aCentimos(pagado.get(f.id) ?? 0));
  const queda = (f: FilaPartidaEnlace) => aCentimos(f.importePendiente) - out.hecho.get(f.id)!;
  /** Con `doc`, pagado en esa factura; si no, aplicado con un abono. */
  const mover = (f: FilaPartidaEnlace, cent: number, doc?: string) => {
    if (!cent) return;
    out.hecho.set(f.id, out.hecho.get(f.id)! + cent);
    if (doc) out.enFactura.push({ facturaId: doc, partidaId: f.id, centimos: cent });
    else out.compensado.set(f.id, (out.compensado.get(f.id) ?? 0) + cent);
  };
  /** Hasta lo que queda en cada una. Devuelve lo que no cabe. */
  const repartir = (suyas: FilaPartidaEnlace[], cent: number, doc?: string) => {
    let resta = cent;
    for (const f of suyas) {
      const cabe = resta > 0 ? Math.min(resta, Math.max(0, queda(f))) : Math.max(resta, Math.min(0, queda(f)));
      mover(f, cabe, doc);
      resta -= cabe;
    }
    return resta;
  };
  const conSigno = (suyas: FilaPartidaEnlace[], signo: number) => suyas.filter((f) => Math.sign(f.importePendiente) === signo);

  const apertura = await aperturaPorCarga(db, companyId, pagos.map((f) => f.cargaId));
  const inicioDe = (f: FilaPartidaEnlace) => apertura.get(f.cargaId) ?? '0000-01-01';
  const partidasDe = agrupar(pagos.filter((f) => f.expenseInvoiceId || f.supplierId), (f) => f.expenseInvoiceId ?? deFuera(f.supplierId, f.numeroDocumento));
  const enlazadas = [...new Set(pagos.map((f) => f.expenseInvoiceId).filter((x): x is string => !!x))];
  const moneda = enlazadas.length ? await monedaDeCuenta(companyId, db) : '';
  // Un pendiente en otra moneda no se paga desde la factura: tampoco lo de su rectificativa.
  const dentro = incluidas.map((r) => ({ ...r, partidas: r.partidas.filter((f) => f.moneda === moneda) })).filter((r) => r.partidas.length);
  const aplicado = await compensadoPorDocumento(
    db, companyId,
    new Map([...[...partidasDe].map(([doc, suyas]) => [doc, inicioDe(suyas[0])] as const), ...dentro.map((r) => [r.id, inicioDe(r.partidas[0])] as const)]),
    [...enlazadas, ...dentro.map((r) => r.id)],
    [...new Set(pagos.filter((f) => !f.expenseInvoiceId).map((f) => f.supplierId).filter((x): x is string => !!x))],
    hasta,
  );
  for (const [doc, suyas] of partidasDe) mover(suyas.at(-1)!, repartir(suyas, aplicado.get(doc) ?? 0));

  const suyasDe = agrupar(pagos.filter((f) => f.expenseInvoiceId && f.moneda === moneda), (f) => f.expenseInvoiceId!);
  if (!suyasDe.size) return out;
  const desde = [...suyasDe.values()].flat().map(inicioDe).sort()[0];
  const docs = [...suyasDe.keys(), ...dentro.map((r) => r.id)];
  const { activos, anulados, sueltos } = await movidoDesde(db, companyId, 'GASTO', docs, desde, hasta, dentro.length > 0);
  if (!activos.size && !dentro.length) return out;
  const conHistoria = anulados.size > 0 || dentro.length > 0;
  const compras = await db.expenseInvoice.findMany({ where: { companyId, id: { in: conHistoria ? [...suyasDe.keys()] : [...activos.keys()] } }, select: { id: true, totalFactura: true } });
  const totales = new Map([...compras.map((g) => [g.id, aCentimos(Number(g.totalFactura))] as const), ...dentro.map((r) => [r.id, r.total] as const)]);
  const [deAntes, compensadas] = conHistoria
    ? await Promise.all([
        db.invoicePayment.findMany({ where: { companyId, invoiceType: 'GASTO', invoiceId: { in: docs }, estado: 'ACTIVO', fecha: { lt: desde } }, select: { invoiceId: true, importe: true }, orderBy: [{ fecha: 'asc' }, { id: 'asc' }] }),
        db.compensacionGasto.findMany({ where: { companyId, estado: 'ACTIVO', fecha: { lt: desde }, OR: [{ facturaId: { in: docs } }, { abonoId: { in: docs } }] }, select: { abonoId: true, facturaId: true, importe: true } }),
      ])
    : [[], []];
  /** Por documento, lo que quedaba de el a la apertura segun la app: su total menos lo pagado (tambien lo que se anulo despues) y lo compensado. */
  const quedaba = new Map(docs.map((id) => [id, (totales.get(id) ?? 0) - (anulados.get(id) ?? 0)]));
  const pagados = deAntes.map((x) => ({ id: x.invoiceId, cent: aCentimos(Number(x.importe)) }));
  for (const { id, cent } of pagados) quedaba.set(id, quedaba.get(id)! - cent);
  for (const c of compensadas) {
    const cent = aCentimos(Number(c.importe));
    if (c.facturaId && quedaba.has(c.facturaId)) quedaba.set(c.facturaId, quedaba.get(c.facturaId)! - cent);
    if (quedaba.has(c.abonoId)) quedaba.set(c.abonoId, quedaba.get(c.abonoId)! + cent);
  }
  /** Lo que devolvio el banco de lo pagado antes, si la gestoria lo habia contado: se debe aparte, no esta en la partida. */
  const devuelto = new Map(anulados);
  /** Por abono, lo que la gestoria desconto de el en los pendientes. */
  const descontado = new Map<string, number>();
  /** Por factura, lo que la gestoria le desconto, si cada rectificativa que sube esta repartida como dice. */
  const hueco = new Map<string, number>();
  const grupos = conHistoria ? gruposUnidos([...suyasDe.keys()], dentro.map((r) => [...r.partes.keys()])) : [];
  const devueltosDe = agrupar(sueltos, (p) => p.id);
  const pagadosDe = agrupar(pagados, (p) => p.id);
  const suma = (xs: number[]) => xs.reduce((x, y) => x + y, 0);
  for (const grupo of grupos) {
    const suben = dentro.filter((r) => r.total > 0 && grupo.includes([...r.partes.keys()][0]));
    const bajan = dentro.filter((r) => r.total < 0 && grupo.includes([...r.partes.keys()][0]));
    const enPartida = (g: string) => suma(suyasDe.get(g)!.map((f) => aCentimos(f.importePendiente)));
    /** Con su signo, lo que quedaba de una rectificativa. */
    const abierto = (r: CompraIncluida) => (Math.sign(quedaba.get(r.id)!) === Math.sign(r.total) ? quedaba.get(r.id)! : 0);
    /** Con su signo, lo que toca a cada factura de un importe de un documento: en una rectificativa, segun sus partes. */
    const partesDe = new Map<string, Map<string, number>>([...grupo.map((g) => [g, new Map([[g, 1]])] as const), ...[...suben, ...bajan].map((r) => [r.id, new Map([...r.partes].map(([g, cent]) => [g, cent / r.total]))] as const)]);
    const repartido = (id: string, cent: number) => new Map([...partesDe.get(id)!].map(([g, parte]) => [g, Math.round(parte * cent)]));
    const queBajan = -suma(bajan.map(abierto));
    /** Lo que deberia haber en el pendiente de cada factura, segun la app, sin los abonos. */
    const deberia = new Map(grupo.map((g) => [g, quedaba.get(g)!]));
    for (const r of suben) for (const [g, cent] of repartido(r.id, abierto(r))) deberia.set(g, (deberia.get(g) ?? 0) + cent);
    const diferencia = new Map(grupo.map((g) => [g, enPartida(g) - deberia.get(g)!]));
    for (const r of bajan) for (const [g, cent] of repartido(r.id, abierto(r))) diferencia.set(g, (diferencia.get(g) ?? 0) - cent);

    // Lo que pudo ver de otra manera: no conto un pago, lo haya devuelto el banco o no, no desconto un abono o sabia de uno hecho fuera de la app.
    const ids = [...grupo, ...suben.map((r) => r.id), ...bajan.map((r) => r.id)];
    const apuntes: Array<Apunte & { devuelto?: boolean }> = [];
    const apuntar = (doc: string, cent: number, que: Pick<(typeof apuntes)[number], 'devuelto' | 'abono' | 'fuera'> = {}) => cent && apuntes.push({ doc, cent, partes: repartido(doc, cent), ...que });
    for (const id of ids) for (const p of devueltosDe.get(id) ?? []) apuntar(id, p.cent, { devuelto: true });
    for (const id of ids) for (const p of pagadosDe.get(id) ?? []) apuntar(id, p.cent);
    for (const r of bajan) apuntar(r.id, -abierto(r), { abono: true });
    // Fuera se pudo pagar entera o ya con sus abonos descontados.
    for (const g of grupo) {
      const todo = Math.max(0, quedaba.get(g)!);
      const neto = Math.max(0, bajan.reduce((x, r) => x + (repartido(r.id, abierto(r)).get(g) ?? 0), quedaba.get(g)!));
      if (neto !== todo) apuntar(g, -neto, { fuera: 'neto' });
      apuntar(g, -todo, { fuera: 'todo' });
    }
    for (const r of suben) apuntar(r.id, -abierto(r), { fuera: 'todo' });
    const vistos = explicarDiferencia(apuntes, diferencia, [...suben, ...bajan].map((r) => r.partes))?.map((i) => apuntes[i]);

    for (const r of bajan) descontado.set(r.id, -abierto(r));
    if (vistos) {
      for (const { doc, cent, partes, abono, devuelto: anulado } of vistos) {
        if (anulado) devuelto.set(doc, devuelto.get(doc)! - cent);
        if (!descontado.has(doc)) for (const [g, parte] of partes) deberia.set(g, (deberia.get(g) ?? 0) + parte);
        // Lo cobrado de un abono que devolvio el banco y no conto: sigue descontado en la partida.
        else if (anulado || abono) descontado.set(doc, descontado.get(doc)! - cent);
      }
    } else {
      // Ninguna explicacion cuadra: a repartir por orden.
      const signo = totales.get(grupo[0])! < 0 ? -1 : 1;
      const deMas = suma([...diferencia.values()]);
      // Lo pagado antes que sigue pagado y no conto: lo que la partida tiene de mas en esa factura (con lo que le bajan los abonos, si asi es justo ese pago).
      let pagado = 0;
      for (const g of signo > 0 ? grupo : []) {
        const suDeMas = enPartida(g) - deberia.get(g)! - Math.abs(devuelto.get(g) ?? 0);
        const suyo = suma((pagadosDe.get(g) ?? []).map((x) => x.cent));
        const deAbonos = -suma(bajan.map((r) => repartido(r.id, abierto(r)).get(g) ?? 0));
        if (suDeMas > 0 && suyo > 0) pagado += suDeMas + deAbonos === suyo ? suyo : Math.min(suDeMas, suyo);
      }
      // De lo devuelto por el banco, lo que ya estaba en la partida es que no lo conto: primero de las facturas y luego de las que las suben.
      const noConto = (docs: string[], cent: number) => {
        let resta = Math.max(0, cent);
        for (const id of docs) {
          const quita = Math.min(resta, Math.abs(devuelto.get(id) ?? 0));
          if (!quita) continue;
          devuelto.set(id, devuelto.get(id)! - Math.sign(devuelto.get(id)!) * quita);
          resta -= quita;
        }
        return Math.max(0, cent) - resta;
      };
      const devueltoSinContar = signo * noConto([...grupo, ...suben.map((r) => r.id)], signo * deMas - pagado);
      // Lo cobrado de un abono que devolvio el banco y no conto sigue descontado en la partida: si esta a favor por mas de lo que queda de
      // los abonos o la diferencia es justo esa. Si no, dejo de menos por algo pagado fuera de la app.
      const aFavor = Math.max(0, -suma(grupo.map(enPartida)) - queBajan);
      let abonado = 0;
      for (const r of signo > 0 ? bajan : []) {
        const deMenos = -deMas - abonado;
        const suyo = noConto([r.id], deMenos === Math.abs(devuelto.get(r.id) ?? 0) ? deMenos : Math.min(deMenos, aFavor - abonado));
        descontado.set(r.id, descontado.get(r.id)! + suyo);
        abonado += suyo;
      }
      let queda = Math.min(queBajan + abonado, Math.max(0, queBajan - deMas + devueltoSinContar + pagado));
      for (const r of bajan) {
        const suyo = Math.min(queda, descontado.get(r.id)!);
        descontado.set(r.id, suyo);
        queda -= suyo;
      }
    }
    for (const g of grupo) hueco.set(g, Math.max(0, deberia.get(g)! - enPartida(g)));
  }

  /** Lo pagado de mas en una factura, o en una rectificativa que sube varias: no cabe en sus partidas. */
  const exceso: Array<{ facturas: string[]; doc: string; partida: FilaPartidaEnlace; cent: number }> = [];
  for (const [g, suyas] of suyasDe) {
    if (!activos.has(g)) continue;
    const signo = totales.get(g)! < 0 ? -1 : 1;
    const mismas = conSigno(suyas, signo);
    const sobra = repartir(mismas, signo * Math.max(0, signo * (activos.get(g)! - (devuelto.get(g) ?? 0))), g);
    if (sobra > 0) exceso.push({ facturas: [g], doc: g, partida: mismas.at(-1) ?? suyas.at(-1)!, cent: sobra });
  }
  /** Lo que queda sin cobrar ni aplicar de cada abono que la gestoria desconto. */
  const sinUsar = new Map<string, number>();
  // Antes las que suben: lo pagado de mas en ellas lo cubre un abono.
  for (const r of [...dentro].sort((a, b) => Math.sign(b.total) - Math.sign(a.total))) {
    const signo = r.total < 0 ? -1 : 1;
    // Lo devuelto por el banco se cubre primero con lo pagado despues y luego con abonos.
    let falta = Math.max(0, signo * (devuelto.get(r.id) ?? 0));
    const neto = (cent: number) => {
      const cubre = Math.min(falta, Math.max(0, signo * cent));
      falta -= cubre;
      return signo * Math.max(0, signo * cent) - signo * cubre;
    };
    const movimientos: Array<[number, string?]> = [[neto(activos.get(r.id) ?? 0), r.id], [neto(aplicado.get(r.id) ?? 0)]];
    if (r.total >= 0) {
      const suben = conSigno(r.partidas, 1);
      for (const [cent, doc] of movimientos) {
        const sobra = repartir(suben, cent, doc);
        const partida = suben.at(-1) ?? r.partidas.at(-1)!;
        if (!doc) mover(partida, sobra);
        else if (sobra > 0) exceso.push({ facturas: [...r.partes.keys()], doc, partida, cent: sobra });
      }
      out.aqui.set(r.id, falta);
      continue;
    }
    // Un abono: lo que la gestoria desconto de el vuelve a deberse. Primero donde se pago de mas y luego donde lo desconto.
    let resto = descontado.get(r.id)!;
    for (const [cent, doc] of movimientos) {
      let sale = Math.min(-cent, resto);
      const fuera = -cent - sale;
      resto -= sale;
      const subir = (suyas: FilaPartidaEnlace[], x: number) => {
        const sobra = repartir(conSigno(suyas, -1), -x, doc);
        mover(conSigno(suyas, 1).at(-1) ?? suyas.at(-1)!, sobra, doc);
        sale -= x;
      };
      for (const e of exceso) {
        const comun = e.facturas.find((g) => r.partes.has(g));
        const x = comun ? Math.min(sale, e.cent) : 0;
        if (!x) continue;
        e.cent -= x;
        hueco.set(comun!, Math.max(0, hueco.get(comun!)! - x));
        const partida = e.facturas.length > 1 ? suyasDe.get(comun!)!.at(-1)! : e.partida;
        mover(partida, x, e.doc);
        mover(partida, -x, doc);
        sale -= x;
      }
      for (const g of r.partes.keys()) {
        const x = Math.min(sale, hueco.get(g)!);
        if (!x) continue;
        hueco.set(g, hueco.get(g)! - x);
        subir(suyasDe.get(g)!, x);
      }
      if (sale) subir(r.partidas, sale);
      repartir(conSigno(r.partidas, -1), -fuera, doc);
    }
    sinUsar.set(r.id, resto);
    out.aqui.set(r.id, -falta);
  }
  // Con lo que se pago de mas en la factura, el proveedor debe lo que queda del abono.
  for (const r of dentro) {
    const deMas = exceso.reduce((x, e) => x + (e.facturas.some((g) => r.partes.has(g)) ? e.cent : 0), 0);
    out.aqui.set(r.id, out.aqui.get(r.id)! - Math.min(sinUsar.get(r.id) ?? 0, deMas));
  }
  return out;
}

/**
 * Por documento, en centimos: sus cobros o pagos activos desde `desde` y los de antes que se anularon desde
 * entonces (con contraasiento: el banco los devolvio), tambien uno a uno (`sueltos`). Sin activos no se miran los anulados, salvo con `siempre`.
 */
async function movidoDesde(db: Db, companyId: string, tipo: 'INGRESO' | 'GASTO', ids: string[], desde: string, hasta?: string, siempre = false): Promise<{ activos: Map<string, number>; anulados: Map<string, number>; sueltos: Array<{ id: string; cent: number }> }> {
  const de = { companyId, invoiceType: tipo, invoiceId: { in: ids } };
  const filas = await db.invoicePayment.groupBy({ by: ['invoiceId'], where: { ...de, estado: 'ACTIVO', fecha: { gte: desde, ...(hasta ? { lte: hasta } : {}) } }, _sum: { importe: true } });
  const activos = new Map(filas.map((x) => [x.invoiceId, aCentimos(Number(x._sum.importe ?? 0))]));
  const anulados = new Map<string, number>();
  const sueltos: Array<{ id: string; cent: number }> = [];
  if (!activos.size && !siempre) return { activos, anulados, sueltos };
  const deAntes = await db.invoicePayment.findMany({ where: { ...de, estado: 'ANULADO', anulacionEntryId: { not: null }, fecha: { lt: desde } }, select: { invoiceId: true, importe: true, anulacionEntryId: true }, orderBy: [{ fecha: 'asc' }, { id: 'asc' }] });
  if (!deAntes.length) return { activos, anulados, sueltos };
  const contras = await db.journalEntry.findMany({
    where: { companyId, id: { in: deAntes.map((p) => p.anulacionEntryId!) }, fecha: { gte: new Date(`${desde}T00:00:00Z`), ...(hasta ? { lte: new Date(`${hasta}T00:00:00Z`) } : {}) } },
    select: { id: true },
  });
  const vigentes = new Set(contras.map((c) => c.id));
  for (const p of deAntes) if (vigentes.has(p.anulacionEntryId!)) sueltos.push({ id: p.invoiceId, cent: aCentimos(Number(p.importe)) });
  for (const p of sueltos) anulados.set(p.id, (anulados.get(p.id) ?? 0) + p.cent);
  return { activos, anulados, sueltos };
}

/** Lo que suman las rebajas enlazadas a cada partida, en centimos y sin topar (solo las que bajan). */
function rebajasDirectas(rebajas: RebajaVenta[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const r of rebajas) if (r.directa) out.set(r.partidas[0], (out.get(r.partidas[0]) ?? 0) + r.centimos);
  for (const [id, cent] of out) if (cent <= 0) out.delete(id);
  return out;
}

/**
 * Lo aplicado con abonos a cada partida (parte de lo liquidado): de proveedor
 * en las de pago y, en las de cobro, los abonos de venta enlazados a ella, sin
 * topar. Los de una factura de la app enlazada no: van con la factura, no con la partida.
 */
async function soloCompensado(db: Db, companyId: string, ids: string[], hasta?: string): Promise<Map<string, number>> {
  const { compras, ventas } = await compensadoYAbonos(db, companyId, ids, hasta);
  const out = new Map([...compras.compensado].filter(([, cent]) => cent).map(([id, cent]) => [id, cent / 100]));
  for (const [id, cent] of rebajasDirectas(ventas)) out.set(id, r2((out.get(id) ?? 0) + cent / 100));
  return out;
}

async function compensadoYAbonos(db: Db, companyId: string, ids: string[], hasta?: string) {
  if (!ids.length) return { compras: { compensado: new Map(), enFactura: [], hecho: new Map(), aqui: new Map() } as MovidoEnPagos, ventas: [] as RebajaVenta[], filas: [] as FilaPartidaEnlace[], pagado: new Map<string, number>(), incluidas: [] as CompraIncluida[] };
  const pedidas = await db.partidaPendiente.findMany({ where: { companyId, id: { in: ids } }, select: CAMPOS_ENLACE });
  // Una factura de la app puede venir en varias partidas (subcuentas): sus abonos se reparten entre todas.
  const hermanasIds = (await partidasHermanas(db, companyId, pedidas)).filter((id) => !ids.includes(id));
  const hermanas = hermanasIds.length ? await db.partidaPendiente.findMany({ where: { companyId, id: { in: hermanasIds } }, select: CAMPOS_ENLACE }) : [];
  const filas = [...pedidas, ...hermanas].map((f) => ({ ...f, importePendiente: Number(f.importePendiente) }));
  const pagos = await db.invoicePayment.groupBy({
    by: ['invoiceId'],
    where: { companyId, invoiceType: 'PARTIDA', estado: 'ACTIVO', invoiceId: { in: filas.map((f) => f.id) }, ...(hasta ? { fecha: { lte: hasta } } : {}) },
    _sum: { importe: true },
  });
  const pagado = new Map(pagos.map((p) => [p.invoiceId, r2(Number(p._sum.importe ?? 0))]));
  const incluidas = await comprasIncluidas(db, companyId, filas);
  const [compras, ventas] = await Promise.all([movidoEnPagos(db, companyId, filas, pagado, incluidas, hasta), rebajasDeVenta(db, companyId, filas, hasta)]);
  return { compras, ventas, filas, pagado, incluidas };
}

/**
 * Cobrado o pagado de cada partida: sus liquidaciones activas mas lo aplicado
 * con abonos (de proveedor en las de pago; de venta en las de cobro). Con
 * `hasta`, solo lo que tiene fecha hasta ese dia. Un abono de venta rebaja lo
 * que queda de la partida, nunca por debajo de cero: lo que no cabe queda a
 * favor del cliente.
 */
async function liquidadoPorPartida(db: Db, companyId: string, ids: string[], hasta?: string): Promise<Map<string, number>> {
  return (await liquidadoYAbonos(db, companyId, ids, hasta)).liquidado;
}

/** Lo que una rectificativa de venta ha rebajado de verdad de una partida, en centimos. */
interface RebajaAplicada {
  rectificativaId: string;
  partidaId: string;
  directa: boolean;
  centimos: number;
}

/** Lo cobrado en una factura de la app que ha bajado de verdad una partida, en centimos (con su signo). */
interface CobroAplicado {
  facturaId: string;
  partidaId: string;
  centimos: number;
}

/**
 * Lo liquidado de cada partida: sus cobros o pagos, lo cobrado en su factura de la app antes de la
 * carga y lo descontado con abonos (sin movimiento de dinero), por ese orden; y con cuales.
 */
async function liquidadoYAbonos(
  db: Db,
  companyId: string,
  ids: string[],
  hasta?: string,
): Promise<{ liquidado: Map<string, number>; abonos: Map<string, number>; rebajas: RebajaAplicada[]; enFactura: CobroAplicado[] }> {
  if (!ids.length) return { liquidado: new Map(), abonos: new Map(), rebajas: [], enFactura: [] };
  const { compras, ventas, filas: partidas, pagado } = await compensadoYAbonos(db, companyId, ids, hasta);
  const out = new Map([...pagado, ...[...compras.hecho].filter(([id, cent]) => cent || pagado.has(id)).map(([id, cent]) => [id, cent / 100] as const)]);
  const abonos = new Map([...compras.compensado].filter(([, cent]) => cent).map(([id, cent]) => [id, cent / 100]));
  const inicial = new Map(partidas.map((p) => [p.id, p.importePendiente]));
  const enFactura = [...compras.enFactura];
  for (const c of await cobradoEnVentas(db, companyId, partidas, hasta)) {
    let resta = c.centimos;
    for (const id of c.partidas) {
      const yaLiquidado = out.get(id) ?? 0;
      const queda = aCentimos((inicial.get(id) ?? 0) - yaLiquidado);
      const cabe = resta > 0 ? Math.min(resta, Math.max(0, queda)) : Math.max(resta, Math.min(0, queda));
      if (!cabe) continue;
      resta -= cabe;
      out.set(id, r2(yaLiquidado + cabe / 100));
      enFactura.push({ facturaId: c.facturaId, partidaId: id, centimos: cabe });
    }
  }
  const directas = rebajasDirectas(ventas);
  const topes = new Map<string, number>();
  const rebajas: RebajaAplicada[] = [];
  for (const v of ventas) {
    let resta = Math.min(v.centimos, topes.get(v.rectificativaId) ?? v.tope);
    let tope = topes.get(v.rectificativaId) ?? v.tope;
    for (const id of v.partidas) {
      const yaLiquidado = out.get(id) ?? 0;
      const queda = Math.max(0, aCentimos((inicial.get(id) ?? 0) - yaLiquidado));
      const cabe = Math.min(resta, queda, v.directa ? (directas.get(id) ?? 0) : Infinity);
      if (cabe <= 0) continue;
      resta -= cabe;
      tope -= cabe;
      if (v.directa) directas.set(id, directas.get(id)! - cabe);
      out.set(id, r2(yaLiquidado + cabe / 100));
      abonos.set(id, r2((abonos.get(id) ?? 0) + cabe / 100));
      rebajas.push({ rectificativaId: v.rectificativaId, partidaId: id, directa: v.directa, centimos: cabe });
    }
    topes.set(v.rectificativaId, tope);
  }
  const pedidas = new Set(ids);
  for (const m of [out, abonos]) for (const id of [...m.keys()]) if (!pedidas.has(id)) m.delete(id);
  return { liquidado: out, abonos, rebajas, enFactura };
}

/**
 * Partidas que ya tienen algo de este ejercicio: cobros o pagos activos y
 * abonos descontados (lo mismo que cuenta como liquidado). Solo salen las que
 * tienen algo. Lo usan la definitiva y deshacer la carga: una partida asi no
 * se puede quitar ni cambiar sin deshacer antes lo que tiene encima.
 */
export async function partidasConMovimientos(db: Db, companyId: string, ids: string[]): Promise<Map<string, { cobros: number; abonos: number }>> {
  const out = new Map<string, { cobros: number; abonos: number }>();
  if (!ids.length) return out;
  const [pagos, compensado] = await Promise.all([
    db.invoicePayment.groupBy({ by: ['invoiceId'], where: { companyId, invoiceType: 'PARTIDA', estado: 'ACTIVO', invoiceId: { in: ids } }, _count: { _all: true } }),
    soloCompensado(db, companyId, ids),
  ]);
  for (const p of pagos) out.set(p.invoiceId, { cobros: p._count._all, abonos: 0 });
  // El reparto de abonos mira tambien las hermanas (la misma factura en otra subcuenta o en otra carga): aqui, solo las pedidas.
  const pedidas = new Set(ids);
  for (const [id, euros] of compensado) if (pedidas.has(id)) out.set(id, { cobros: out.get(id)?.cobros ?? 0, abonos: euros });
  return out;
}

/** Lo que queda de cada partida: lo pendiente a 31-12 menos lo liquidado (pagos y abonos aplicados). */
export async function pendientePorPartida(db: Db, companyId: string, ids: string[]): Promise<Map<string, number>> {
  if (!ids.length) return new Map();
  const [filas, liquidado] = await Promise.all([
    db.partidaPendiente.findMany({ where: { companyId, id: { in: ids } }, select: { id: true, importePendiente: true } }),
    liquidadoPorPartida(db, companyId, ids),
  ]);
  return new Map(filas.map((f) => [f.id, r2(Number(f.importePendiente) - (liquidado.get(f.id) ?? 0))]));
}

/**
 * Partidas de pago vivas que recibe una compensacion de abono: la enlazada a
 * cada factura de la app (por su id) y, para una factura de fuera de la app,
 * la del mismo proveedor con ese numero. Con las unidas a ellas por una misma
 * rectificativa: lo pagado en esta puede pasar de una a otra. Se bloquean (FOR UPDATE, en orden de
 * id) para que un pago de la partida a la vez no se cruce con la compensacion.
 */
export async function partidasDeCompensacion(
  tx: TransaccionBD,
  companyId: string,
  q: { facturaIds?: string[]; fuera?: { supplierId: string; numero: string } },
): Promise<Array<{ id: string; expenseInvoiceId: string | null; numeroDocumento: string }>> {
  const ids = await comprasUnidas(tx, companyId, (q.facturaIds ?? []).filter(Boolean));
  if (!ids.length && !q.fuera) return [];
  const candidatas = await tx.partidaPendiente.findMany({
    where: {
      companyId,
      tipo: 'PAGO',
      estado: { not: 'ANULADA' },
      OR: [...(ids.length ? [{ expenseInvoiceId: { in: ids } }] : []), ...(q.fuera ? [{ supplierId: q.fuera.supplierId, expenseInvoiceId: null }] : [])],
    },
    select: { id: true, expenseInvoiceId: true, numeroDocumento: true },
  });
  const elegidas = candidatas.filter((p) =>
    p.expenseInvoiceId ? ids.includes(p.expenseInvoiceId) : !!q.fuera && numeroComparable(p.numeroDocumento) === numeroComparable(q.fuera.numero),
  );
  for (const p of [...elegidas].sort((a, b) => (a.id < b.id ? -1 : 1))) await tx.$queryRaw`SELECT id FROM PartidaPendiente WHERE id = ${p.id} FOR UPDATE`;
  return elegidas;
}

/**
 * Vuelve a calcular el estado guardado de unas partidas (tras aplicar o anular un abono). Devuelve las que ya
 * tienen algo cobrado o pagado en su factura de la app, de antes de traer la carga.
 */
export async function recalcularEstadoPartidas(tx: TransaccionBD, companyId: string, ids: string[]): Promise<Set<string>> {
  if (!ids.length) return new Set();
  const filas = await tx.partidaPendiente.findMany({ where: { companyId, id: { in: ids }, estado: { not: 'ANULADA' } }, select: { id: true, importePendiente: true, estado: true } });
  const { liquidado, enFactura } = await liquidadoYAbonos(tx, companyId, filas.map((f) => f.id));
  const nuevo = (f: (typeof filas)[number]) => estadoPartida(Number(f.importePendiente), liquidado.get(f.id) ?? 0);
  for (const [estado, suyas] of agrupar(filas.filter((f) => nuevo(f) !== f.estado), nuevo)) await tx.partidaPendiente.updateMany({ where: { companyId, id: { in: suyas.map((f) => f.id) } }, data: { estado } });
  const pedidas = new Set(ids);
  return new Set(enFactura.map((c) => c.partidaId).filter((id) => pedidas.has(id)));
}

/** Pone al dia el estado de las partidas de una factura de la app, tras apuntar o anular un cobro o un pago en ella. */
export async function recalcularPartidasDeFactura(tx: TransaccionBD, companyId: string, tipo: 'INGRESO' | 'GASTO', facturaId: string): Promise<void> {
  const partidas =
    tipo === 'INGRESO'
      ? await partidasDeVentas(tx, companyId, await ventasUnidas(tx, companyId, [facturaId]))
      : await partidasDeCompras(tx, companyId, [facturaId]);
  for (const p of partidas) await tx.$queryRaw`SELECT id FROM PartidaPendiente WHERE id = ${p.id} FOR UPDATE`;
  await recalcularEstadoPartidas(tx, companyId, partidas.map((p) => p.id));
}

async function nombresTerceros(companyId: string, filas: FilaPartida[]): Promise<Map<string, string>> {
  const clientes = [...new Set(filas.map((f) => f.customerId).filter((x): x is string => !!x))];
  const proveedores = [...new Set(filas.map((f) => f.supplierId).filter((x): x is string => !!x))];
  const subcuentas = [...new Set(filas.filter((f) => !f.customerId && !f.supplierId).map((f) => f.subcuenta))];
  const [cs, ps, cuentas] = await Promise.all([
    clientes.length ? prisma.customer.findMany({ where: { companyId, id: { in: clientes } }, select: { id: true, nombreFiscal: true } }) : [],
    proveedores.length ? prisma.supplier.findMany({ where: { companyId, id: { in: proveedores } }, select: { id: true, nombreFiscal: true } }) : [],
    subcuentas.length ? prisma.chartOfAccounts.findMany({ where: { companyId, codigo: { in: subcuentas } }, select: { codigo: true, nombre: true } }) : [],
  ]);
  const m = new Map<string, string>();
  for (const c of cs) m.set(`c:${c.id}`, c.nombreFiscal);
  for (const p of ps) m.set(`p:${p.id}`, p.nombreFiscal);
  for (const k of cuentas) m.set(`s:${k.codigo}`, k.nombre);
  return m;
}

function aVista(f: FilaPartida, { liquidado, abonos, enFactura }: Awaited<ReturnType<typeof liquidadoYAbonos>>, nombres: Map<string, string>, hoy: string): PartidaVista {
  const hecho = liquidado.get(f.id) ?? 0;
  const inicial = Number(f.importePendiente);
  const pendiente = f.estado === 'ANULADA' ? 0 : r2(inicial - hecho);
  const tercero = (f.customerId && nombres.get(`c:${f.customerId}`)) || (f.supplierId && nombres.get(`p:${f.supplierId}`)) || nombres.get(`s:${f.subcuenta}`) || f.subcuenta;
  return {
    id: f.id,
    tipo: f.tipo as TipoPartida,
    subcuenta: f.subcuenta,
    tercero,
    customerId: f.customerId,
    supplierId: f.supplierId,
    incomeInvoiceId: f.incomeInvoiceId,
    expenseInvoiceId: f.expenseInvoiceId,
    numeroDocumento: f.numeroDocumento,
    fechaDocumento: f.fechaDocumento,
    fechaVencimiento: f.fechaVencimiento,
    importeOriginal: f.importeOriginal === null ? null : Number(f.importeOriginal),
    importeInicial: inicial,
    liquidado: hecho,
    compensado: abonos.get(f.id) ?? 0,
    enFactura: enFactura.reduce((s, c) => s + (c.partidaId === f.id ? c.centimos : 0), 0) / 100,
    pendiente,
    moneda: f.moneda,
    sinDetalle: f.sinDetalle,
    estado: f.estado as EstadoPartida,
    vencida: aCentimos(pendiente) !== 0 && !!f.fechaVencimiento && f.fechaVencimiento < hoy,
  };
}

export interface FiltrosPartidas {
  tipos: TipoPartida[];
  estado?: unknown;
  tercero?: unknown;
  q?: unknown;
}

/**
 * Lo que busca el cuadro de «Facturas de 2026 pendientes»: el numero de la
 * factura, el nombre o el NIF del cliente o proveedor (su ficha) y, en las
 * partidas sin ficha, el nombre de su subcuenta o la subcuenta.
 */
async function busquedaPartidas(companyId: string, q: string): Promise<Prisma.PartidaPendienteWhereInput[]> {
  const nif = q.replace(/[\s.-]/g, '').toUpperCase();
  const quien = { companyId, OR: [{ nombreFiscal: { contains: q } }, ...(nif ? [{ nifCif: { contains: nif } }] : [])] };
  const [clientes, proveedores, cuentas] = await Promise.all([
    prisma.customer.findMany({ where: quien, select: { id: true }, take: 500 }),
    prisma.supplier.findMany({ where: quien, select: { id: true }, take: 500 }),
    prisma.chartOfAccounts.findMany({ where: { companyId, nombre: { contains: q }, codigo: { startsWith: '4' } }, select: { codigo: true }, take: 500 }),
  ]);
  return [
    { numeroDocumento: { contains: q } },
    { subcuenta: { startsWith: q } },
    ...(clientes.length ? [{ customerId: { in: clientes.map((c) => c.id) } }] : []),
    ...(proveedores.length ? [{ supplierId: { in: proveedores.map((p) => p.id) } }] : []),
    ...(cuentas.length ? [{ subcuenta: { in: cuentas.map((c) => c.codigo) } }] : []),
  ];
}

/**
 * Lista de partidas (las anuladas no salen salvo que se pidan). `tercero` es el
 * id de un cliente o proveedor, o una subcuenta.
 */
export async function listarPartidas(companyId: string, f: FiltrosPartidas) {
  const estados = ['PENDIENTE', 'PARCIAL', 'LIQUIDADA', 'ANULADA'];
  const estado = typeof f.estado === 'string' && f.estado ? f.estado.toUpperCase() : null;
  if (estado && estado !== 'ABIERTAS' && !estados.includes(estado)) throw badRequest('El estado tiene que ser PENDIENTE, PARCIAL, LIQUIDADA, ANULADA o ABIERTAS.');
  const tercero = typeof f.tercero === 'string' && f.tercero.trim() ? f.tercero.trim() : null;
  const q = typeof f.q === 'string' && f.q.trim() ? f.q.trim().slice(0, 60) : null;
  const filas = await prisma.partidaPendiente.findMany({
    where: {
      companyId,
      tipo: { in: f.tipos },
      estado: estado === 'ABIERTAS' ? { in: ['PENDIENTE', 'PARCIAL'] } : estado ? estado : { not: 'ANULADA' },
      AND: [
        ...(tercero ? [{ OR: [{ customerId: tercero }, { supplierId: tercero }, { subcuenta: tercero }] }] : []),
        ...(q ? [{ OR: await busquedaPartidas(companyId, q) }] : []),
      ],
    },
    orderBy: [{ fechaVencimiento: 'asc' }, { numeroDocumento: 'asc' }],
    take: 2000,
  });
  const [liquidado, nombres] = await Promise.all([liquidadoYAbonos(prisma, companyId, filas.map((x) => x.id)), nombresTerceros(companyId, filas)]);
  const hoy = hoyEspana();
  const partidas = filas.map((x) => aVista(x, liquidado, nombres, hoy));
  const total = (tipo: TipoPartida) => {
    const abiertas = partidas.filter((p) => p.tipo === tipo && (p.estado === 'PENDIENTE' || p.estado === 'PARCIAL'));
    return { abiertas: abiertas.length, pendiente: r2(abiertas.reduce((s, p) => s + p.pendiente, 0)) };
  };
  return { partidas, totales: { cobros: total('COBRO'), pagos: total('PAGO') } };
}

export interface PartidaPendienteA {
  id: string;
  tipo: TipoPartida;
  subcuenta: string;
  /** Cliente o proveedor de la partida (null si no tiene ficha). */
  terceroId: string | null;
  numeroDocumento: string;
  fechaDocumento: string | null;
  fechaVencimiento: string | null;
  importeInicial: number;
  pendiente: number;
  estado: EstadoPartida;
}

/**
 * Lo que quedaba de cada partida a un dia (para cruzarlo con el mayor por
 * tercero): lo pendiente a 31-12 menos lo cobrado, pagado o descontado con
 * abonos hasta ese dia. Solo partidas no anuladas de cargas cuya apertura es
 * de ese dia o anterior. Las que quedan a 0 no salen. Solo lee.
 */
export async function partidasPendientesA(companyId: string, tipo: TipoPartida, hasta: string): Promise<PartidaPendienteA[]> {
  const filas = await prisma.partidaPendiente.findMany({ where: { companyId, tipo, estado: { not: 'ANULADA' } } });
  if (!filas.length) return [];
  const apertura = await aperturaPorCarga(prisma, companyId, filas.map((f) => f.cargaId));
  const vivas = filas.filter((f) => (apertura.get(f.cargaId) ?? '9999-12-31') <= hasta);
  const liquidado = await liquidadoPorPartida(prisma, companyId, vivas.map((f) => f.id), hasta);
  return vivas
    .map((f) => {
      const inicial = Number(f.importePendiente);
      const hecho = liquidado.get(f.id) ?? 0;
      return {
        id: f.id,
        tipo,
        subcuenta: f.subcuenta,
        terceroId: (tipo === 'COBRO' ? f.customerId : f.supplierId) ?? null,
        numeroDocumento: f.numeroDocumento,
        fechaDocumento: f.fechaDocumento,
        fechaVencimiento: f.fechaVencimiento,
        importeInicial: inicial,
        pendiente: r2(inicial - hecho),
        estado: estadoPartida(inicial, hecho),
      };
    })
    .filter((p) => aCentimos(p.pendiente) !== 0);
}

/**
 * Lo que cada rectificativa de venta ha rebajado de las partidas de cobro hasta
 * `hasta`, en centimos (nunca mas de lo que quedaba en ellas). `directas`: solo
 * las que van contra la partida, no contra una factura de la app. `conFicha`: solo de
 * las partidas de un cliente con ficha (las que salen en el cruce con su mayor). Solo lee.
 */
export async function rebajadoPorRectificativa(companyId: string, hasta?: string, solo: { directas?: boolean; conFicha?: boolean } = {}): Promise<Map<string, number>> {
  return (await descontadoDePartidas(companyId, hasta, solo)).rebajado;
}

/** Lo de rebajadoPorRectificativa y, por factura (la original, si hay sustituta), lo cobrado en ella que ya cuenta en su partida, en centimos. Solo lee. */
export async function descontadoDePartidas(companyId: string, hasta?: string, solo: { directas?: boolean; conFicha?: boolean } = {}): Promise<{ rebajado: Map<string, number>; cobrado: Map<string, number> }> {
  const filas = await prisma.partidaPendiente.findMany({ where: { companyId, tipo: 'COBRO', estado: { not: 'ANULADA' } }, select: { id: true, customerId: true, subcuenta: true } });
  const out = { rebajado: new Map<string, number>(), cobrado: new Map<string, number>() };
  if (!filas.length) return out;
  const { rebajas, enFactura } = await liquidadoYAbonos(prisma, companyId, filas.map((f) => f.id), hasta);
  const sinCliente = solo.conFicha ? filas.filter((f) => !f.customerId) : [];
  const deFicha = sinCliente.length
    ? new Set((await prisma.customer.findMany({ where: { companyId, subcuenta430: { in: [...new Set(sinCliente.map((f) => f.subcuenta))] } }, select: { subcuenta430: true } })).map((c) => c.subcuenta430))
    : new Set<string | null>();
  const fuera = new Set(sinCliente.filter((f) => !deFicha.has(f.subcuenta)).map((f) => f.id));
  for (const r of rebajas) if ((r.directa || !solo.directas) && !fuera.has(r.partidaId)) out.rebajado.set(r.rectificativaId, (out.rebajado.get(r.rectificativaId) ?? 0) + r.centimos);
  for (const c of enFactura) if (!fuera.has(c.partidaId)) out.cobrado.set(c.facturaId, (out.cobrado.get(c.facturaId) ?? 0) + c.centimos);
  return out;
}

interface PartidaDeVentas {
  id: string;
  numeroDocumento: string;
  moneda: string;
  cargaId: string;
}

/** Partidas de cobro vivas de unas facturas de venta de la app: las enlazadas a ellas o a su sustituta. */
export async function partidasDeVentas(db: Db, companyId: string, facturaIds: string[]): Promise<PartidaDeVentas[]> {
  if (!facturaIds.length) return [];
  const sustitutas = await db.incomeInvoice.findMany({ where: { companyId, facturaOriginalId: { in: facturaIds }, tipoRectificativa: 'S', estadoDocumento: 'FINAL' }, select: { id: true } });
  return db.partidaPendiente.findMany({
    where: { companyId, tipo: 'COBRO', estado: { not: 'ANULADA' }, incomeInvoiceId: { in: [...facturaIds, ...sustitutas.map((s) => s.id)] } },
    select: { id: true, numeroDocumento: true, moneda: true, cargaId: true },
    orderBy: { id: 'asc' },
  });
}

/** De una rectificativa de venta de antes de la apertura que sube y no tiene su propio pendiente, las partidas de las facturas que rectifica: la gestoria la dejo en ellas. */
export async function partidasDeRectificativa(db: Db, companyId: string, id: string): Promise<PartidaDeVentas[]> {
  return (await partidasDeRectificativas(db, companyId, [id])).get(id) ?? [];
}

/** partidasDeRectificativa de varias a la vez: solo salen las que estan en otra partida. */
export async function partidasDeRectificativas(db: Db, companyId: string, ids: string[]): Promise<Map<string, PartidaDeVentas[]>> {
  const out = new Map<string, PartidaDeVentas[]>();
  if (!ids.length) return out;
  const docs = await db.incomeInvoice.findMany({
    where: { id: { in: ids }, companyId, estadoDocumento: 'FINAL', totalFactura: { gt: 0 }, OR: [{ tipoRectificativa: null }, { tipoRectificativa: { not: 'S' } }] },
    select: { id: true, fechaEmision: true, facturaOriginalId: true, enlacesRectifica: { select: { originalId: true } } },
  });
  const originales = new Map(docs.map((r) => [r.id, [...new Set([r.facturaOriginalId, ...r.enlacesRectifica.map((e) => e.originalId)].filter((x): x is string => !!x))]]));
  const facturas = [...new Set([...originales].flatMap(([id, suyas]) => (suyas.length ? [id, ...suyas] : [])))];
  if (!facturas.length) return out;
  const sustitutas = await db.incomeInvoice.findMany({ where: { companyId, facturaOriginalId: { in: facturas }, tipoRectificativa: 'S', estadoDocumento: 'FINAL' }, select: { id: true, facturaOriginalId: true } });
  const sustituye = new Map(sustitutas.map((s) => [s.id, s.facturaOriginalId!]));
  const partidas = await db.partidaPendiente.findMany({
    where: { companyId, tipo: 'COBRO', estado: { not: 'ANULADA' }, incomeInvoiceId: { in: [...facturas, ...sustituye.keys()] } },
    select: { id: true, numeroDocumento: true, moneda: true, cargaId: true, incomeInvoiceId: true },
    orderBy: { id: 'asc' },
  });
  const apertura = await aperturaPorCarga(db, companyId, partidas.map((p) => p.cargaId));
  const porFactura = new Map<string, typeof partidas>();
  for (const p of partidas) for (const id of new Set([p.incomeInvoiceId!, sustituye.get(p.incomeInvoiceId!)])) if (id) porFactura.set(id, [...(porFactura.get(id) ?? []), p]);
  for (const r of docs) {
    if (porFactura.has(r.id)) continue;
    const suyas = [...new Set(originales.get(r.id)!.flatMap((o) => porFactura.get(o) ?? []))].filter((p) => r.fechaEmision < (apertura.get(p.cargaId) ?? '0000-01-01'));
    if (suyas.length) out.set(r.id, suyas.sort((a, b) => (a.id < b.id ? -1 : 1)));
  }
  return out;
}

type FilaHermana = Pick<FilaEnlace, 'id' | 'tipo' | 'supplierId' | 'incomeInvoiceId' | 'expenseInvoiceId' | 'numeroDocumento'>;

/** Las partidas vivas de las mismas facturas que estas (con ellas, si lo estan): comparten sus abonos y lo cobrado o pagado en la factura de la app. */
async function partidasHermanas(db: Db, companyId: string, filas: FilaHermana[]): Promise<string[]> {
  const pagos = filas.filter((f) => f.tipo === 'PAGO');
  const compras = [...new Set(pagos.map((f) => f.expenseInvoiceId).filter((x): x is string => !!x))];
  // De una factura que no esta en la app: las del mismo proveedor y numero, en otra subcuenta.
  const deFuera = pagos.filter((f) => !f.expenseInvoiceId && f.supplierId);
  const numeros = new Set(deFuera.map((f) => `${f.supplierId}|${numeroComparable(f.numeroDocumento)}`));
  const candidatas = numeros.size
    ? await db.partidaPendiente.findMany({ where: { companyId, tipo: 'PAGO', estado: { not: 'ANULADA' }, expenseInvoiceId: null, supplierId: { in: [...new Set(deFuera.map((f) => f.supplierId!))] } }, select: { id: true, supplierId: true, numeroDocumento: true } })
    : [];
  return [
    ...(await hermanasDeVenta(db, companyId, filas)),
    ...(await partidasDeCompras(db, companyId, compras)).map((p) => p.id),
    ...candidatas.filter((p) => numeros.has(`${p.supplierId}|${numeroComparable(p.numeroDocumento)}`)).map((p) => p.id),
  ];
}

/** Estas compras y las unidas a ellas por una misma rectificativa (de una rectificativa, las que rectifica). */
async function comprasUnidas(db: Db, companyId: string, facturaIds: string[]): Promise<string[]> {
  const unidas = new Set(facturaIds);
  for (let nuevas = facturaIds; nuevas.length; ) {
    const docs = await db.expenseInvoice.findMany({ where: { companyId, ...GASTO_VIGENTE, OR: [{ id: { in: nuevas } }, { rectifica: { some: { originalId: { in: nuevas } } } }] }, select: { rectifica: { select: { originalId: true } } } });
    nuevas = [...new Set(docs.flatMap((d) => d.rectifica.map((e) => e.originalId)).filter((x): x is string => !!x && !unidas.has(x)))];
    for (const id of nuevas) unidas.add(id);
  }
  return [...unidas];
}

/** Partidas de pago vivas de estas compras y de las unidas a ellas. */
async function partidasDeCompras(db: Db, companyId: string, facturaIds: string[]): Promise<Array<{ id: string }>> {
  if (!facturaIds.length) return [];
  return db.partidaPendiente.findMany({ where: { companyId, tipo: 'PAGO', estado: { not: 'ANULADA' }, expenseInvoiceId: { in: await comprasUnidas(db, companyId, facturaIds) } }, select: { id: true }, orderBy: { id: 'asc' } });
}

/** Las partidas de cobro unidas a estas: las de las mismas facturas de la app y las que rebaja un mismo abono, contra una factura o contra la partida. */
async function hermanasDeVenta(db: Db, companyId: string, filas: Array<{ id: string; tipo: string; incomeInvoiceId: string | null }>): Promise<string[]> {
  const cobros = filas.filter((f) => f.tipo === 'COBRO');
  if (!cobros.length) return [];
  const out = new Set(cobros.map((f) => f.id));
  const facturas = new Set<string>();
  let nuevas = [...new Set(cobros.map((f) => f.incomeInvoiceId).filter((x): x is string => !!x))];
  for (let partidas = [...out]; partidas.length || nuevas.length; ) {
    const unidas = nuevas.length ? (await ventasUnidas(db, companyId, nuevas)).filter((id) => !facturas.has(id)) : [];
    for (const id of [...nuevas, ...unidas]) facturas.add(id);
    const deFacturas = (await partidasDeVentas(db, companyId, unidas)).map((p) => p.id).filter((id) => !out.has(id));
    for (const id of deFacturas) out.add(id);
    const abonos = await db.incomeInvoiceRectificada.findMany({
      where: { companyId, OR: [{ partidaPendienteId: { in: [...partidas, ...deFacturas] } }, { originalId: { in: [...nuevas, ...unidas] } }], rectificativa: { estadoDocumento: 'FINAL' } },
      select: { rectificativa: { select: { enlacesRectifica: { select: { originalId: true, partidaPendienteId: true } } } } },
    });
    const enlaces = abonos.flatMap((a) => a.rectificativa.enlacesRectifica);
    partidas = [...new Set(enlaces.map((e) => e.partidaPendienteId).filter((x): x is string => !!x && !out.has(x)))];
    for (const id of partidas) out.add(id);
    nuevas = [...new Set(enlaces.map((e) => e.originalId).filter((x): x is string => !!x && !facturas.has(x)))];
  }
  return [...out];
}

/** Las originales de estas ventas (de una rectificativa, las que rectifica) y las unidas a ellas por un mismo abono: lo que se devuelve de el puede bajar el pendiente de cualquiera. */
async function ventasUnidas(db: Db, companyId: string, facturaIds: string[]): Promise<string[]> {
  const out = new Set((await originalesDe(db, companyId, facturaIds)).values());
  for (let nuevas = [...out]; nuevas.length; ) {
    const docs = await db.incomeInvoice.findMany({
      where: { companyId, estadoDocumento: 'FINAL', OR: [{ id: { in: nuevas } }, { facturaOriginalId: { in: nuevas } }, { enlacesRectifica: { some: { originalId: { in: nuevas } } } }] },
      select: { facturaOriginalId: true, enlacesRectifica: { select: { originalId: true } } },
    });
    const suyas = docs.flatMap((d) => [d.facturaOriginalId, ...d.enlacesRectifica.map((e) => e.originalId)]);
    nuevas = [...new Set(suyas.filter((x): x is string => !!x && !out.has(x)))];
    for (const id of nuevas) out.add(id);
  }
  return [...out];
}

/** Bloquea una partida y las que comparten abonos con ella (FOR UPDATE, en orden de id): al cobrarla o anular un cobro cambia lo que queda en todas. */
async function bloquearConHermanas(tx: TransaccionBD, companyId: string, f: FilaHermana): Promise<string[]> {
  const ids = [...new Set([f.id, ...(await partidasHermanas(tx, companyId, [f]))])].sort();
  for (const id of ids) await tx.$queryRaw`SELECT id FROM PartidaPendiente WHERE id = ${id} FOR UPDATE`;
  return ids.filter((id) => id !== f.id);
}

/** Lo pendiente de 2026 por tipo, para los resumenes (Carmen, panel): numero de partidas abiertas e importe. */
export async function resumenPendiente(companyId: string): Promise<{ cobros: { abiertas: number; pendiente: number }; pagos: { abiertas: number; pendiente: number } }> {
  const filas = await prisma.partidaPendiente.findMany({
    where: { companyId, estado: { in: ['PENDIENTE', 'PARCIAL'] } },
    select: { id: true, tipo: true, importePendiente: true },
  });
  const liquidado = await liquidadoPorPartida(prisma, companyId, filas.map((x) => x.id));
  const out = { cobros: { abiertas: 0, pendiente: 0 }, pagos: { abiertas: 0, pendiente: 0 } };
  for (const p of filas) {
    const t = p.tipo === 'COBRO' ? out.cobros : out.pagos;
    t.abiertas += 1;
    t.pendiente = r2(t.pendiente + Number(p.importePendiente) - (liquidado.get(p.id) ?? 0));
  }
  return out;
}

/** Una partida con sus liquidaciones. */
export async function detallePartida(companyId: string, id: string, tipos: TipoPartida[]): Promise<PartidaVista & { liquidaciones: LiquidacionVista[] }> {
  const f = await prisma.partidaPendiente.findFirst({ where: { id, companyId } });
  if (!f || !tipos.includes(f.tipo as TipoPartida)) throw notFound('Factura pendiente no encontrada.');
  const [liquidado, nombres, pagos] = await Promise.all([
    liquidadoYAbonos(prisma, companyId, [f.id]),
    nombresTerceros(companyId, [f]),
    prisma.invoicePayment.findMany({ where: { companyId, invoiceType: 'PARTIDA', invoiceId: f.id }, orderBy: [{ fecha: 'asc' }, { createdAt: 'asc' }] }),
  ]);
  const asientos = await prisma.journalEntry.findMany({ where: { companyId, id: { in: pagos.map((p) => p.journalEntryId).filter((x): x is string => !!x) } }, select: { id: true, numeroAsiento: true } });
  const numero = new Map(asientos.map((a) => [a.id, a.numeroAsiento]));
  return {
    ...aVista(f, liquidado, nombres, hoyEspana()),
    liquidaciones: pagos.map((p) => ({
      id: p.id,
      fecha: p.fecha,
      importe: Number(p.importe),
      comision: Number(p.comisionBancaria),
      cuentaTesoreria: p.cuentaTesoreria,
      estado: p.estado as 'ACTIVO' | 'ANULADO',
      asiento: p.journalEntryId ? numero.get(p.journalEntryId) ?? null : null,
      nota: p.nota,
    })),
  };
}

export interface DatosLiquidacion {
  fecha?: unknown;
  /** Con el signo de la partida; sin el, todo lo pendiente. */
  importe?: unknown;
  comision?: unknown;
  cuentaBancariaId?: unknown;
  caja?: unknown;
  nota?: unknown;
  /** D18: clave de idempotencia (una por dialogo): repetir la peticion devuelve la liquidacion ya creada. */
  claveIdempotencia?: unknown;
}

/** D18: la clave de la peticion, validada aqui (la ruta no valida el cuerpo). undefined si no viene. */
function claveDe(v: unknown): string | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v !== 'string' || !CLAVE_IDEMPOTENCIA.test(v)) throw badRequest(CLAVE_IDEMPOTENCIA_NO_VALIDA, { campo: 'claveIdempotencia' });
  return v;
}

/**
 * D18: la liquidacion de la empresa que ya lleva esa clave (null si no hay). Si la clave es de
 * otro documento (otra partida o una factura), 409: no se devuelve el cobro de otro.
 */
async function liquidacionConClave(db: Db, companyId: string, partidaId: string, clave: string): Promise<string | null> {
  const ya = await db.invoicePayment.findFirst({ where: { companyId, claveIdempotencia: clave }, select: { id: true, invoiceType: true, invoiceId: true } });
  if (!ya) return null;
  if (ya.invoiceType !== 'PARTIDA' || ya.invoiceId !== partidaId) {
    throw conflict('Esta petición ya se usó para otro cobro o pago. Recarga la página y vuelve a intentarlo.', { codigo: 'CLAVE_IDEMPOTENCIA_EN_OTRO_DOCUMENTO' });
  }
  return ya.id;
}

function numero(v: unknown, campo: string): number | null {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  if (!Number.isFinite(n)) throw badRequest(`El ${campo} no es un número.`, { campo });
  return r2(n);
}

async function tesoreriaDe(db: Db, companyId: string, d: { cuentaBancariaId?: unknown; caja?: unknown }, tipo: TipoPartida) {
  if (d.caja === true) return { cuenta: (await cuentaCajaEmpresa(companyId)).codigo, bankAccountId: null as string | null, nombre: 'Caja' };
  const id = typeof d.cuentaBancariaId === 'string' && d.cuentaBancariaId ? d.cuentaBancariaId : null;
  const c = id
    ? await db.bankAccount.findFirst({ where: { id, companyId } })
    : await db.bankAccount.findFirst({ where: { companyId, activa: true }, orderBy: { createdAt: 'asc' } });
  if (id && !c) throw badRequest('La cuenta bancaria no existe en esta empresa.', { campo: 'cuentaBancariaId' });
  if (!c) throw badRequest(`No hay ninguna cuenta bancaria activa para apuntar el ${TXT[tipo].cobro}. Créala en Tesorería > Cuentas bancarias, o indica que es en efectivo (caja).`);
  if (!c.activa) throw badRequest('La cuenta bancaria está desactivada.', { campo: 'cuentaBancariaId' });
  if (!c.subcuentaCodigo) throw badRequest('La cuenta bancaria no tiene subcuenta de tesorería (572): ponla en Tesorería > Cuentas bancarias.');
  exigirSubcuentaDeBanco(c, `apuntar el ${TXT[tipo].cobro}`);
  return { cuenta: c.subcuentaCodigo, bankAccountId: c.id as string | null, nombre: c.bancoNombre || nombreSubcuentaBanco(null, c.iban) };
}

async function siguienteNumero(tx: TransaccionBD, companyId: string, prefijo: string): Promise<string> {
  const existentes = await tx.journalEntry.findMany({ where: { companyId, numeroAsiento: { startsWith: `${prefijo}-` } }, select: { numeroAsiento: true } });
  let max = 0;
  for (const e of existentes) {
    const n = Number(e.numeroAsiento.slice(prefijo.length + 1));
    if (Number.isInteger(n) && n > max) max = n;
  }
  return `${prefijo}-${String(max + 1).padStart(5, '0')}`;
}

async function asientoTesoreria(
  tx: TransaccionBD,
  companyId: string,
  p: { prefijo: string; fecha: string; descripcion: string; partidaId: string; referencia: string; apuntes: Array<{ cuenta: string; nombre: string; debe: number; haber: number }> },
) {
  const debe = r2(p.apuntes.reduce((s, a) => s + a.debe, 0));
  const haber = r2(p.apuntes.reduce((s, a) => s + a.haber, 0));
  if (aCentimos(debe) !== aCentimos(haber)) throw badRequest(`El asiento no cuadra: Debe ${debe} y Haber ${haber}.`);
  await exigirFechaContabilizable(companyId, p.fecha, tx);
  return tx.journalEntry.create({
    data: {
      companyId,
      fecha: new Date(`${p.fecha}T00:00:00.000Z`),
      numeroAsiento: await siguienteNumero(tx, companyId, p.prefijo),
      descripcion: p.descripcion.slice(0, 190),
      origen: 'TESORERIA',
      estado: 'POSTED',
      invoiceId: p.partidaId,
      invoiceType: 'PARTIDA',
      lineas: { create: p.apuntes.map((a) => ({ accountCode: a.cuenta, accountName: a.nombre.slice(0, 190), debe: a.debe, haber: a.haber, referencia: p.referencia.slice(0, 190), companyId })) },
    },
  });
}

/** Nombre de la subcuenta del tercero en el plan (o el del tercero). */
async function nombreSubcuenta(tx: TransaccionBD, companyId: string, f: FilaPartida): Promise<string> {
  const c = await tx.chartOfAccounts.findFirst({ where: { companyId, codigo: f.subcuenta }, select: { nombre: true } });
  return c?.nombre ?? f.subcuenta;
}

async function fechaApertura(companyId: string, cargaId: string): Promise<string> {
  const c = await prisma.cargaArranque.findFirst({ where: { id: cargaId, companyId }, select: { ejercicio: true } });
  return `${c?.ejercicio ?? 2027}-01-01`;
}

/**
 * Cobra o paga (todo o parte) una partida. Opcionalmente desde un movimiento
 * del banco, que queda conciliado (referencia «partida:<id del cobro>»).
 *
 * D18: con `claveIdempotencia`, repetir la misma peticion devuelve la liquidacion ya creada
 * (`repetido: true`), tal cual este (tambien anulada), sin crear nada ni escribir rastro.
 */
export async function liquidarPartida(
  companyId: string,
  partidaId: string,
  datos: DatosLiquidacion,
  userId: string,
  opciones: { tipos?: TipoPartida[]; movimientoId?: string } = {},
): Promise<{ liquidacion: LiquidacionVista; partida: PartidaVista & { liquidaciones: LiquidacionVista[] }; repetido?: true }> {
  const f0 = await prisma.partidaPendiente.findFirst({ where: { id: partidaId, companyId } });
  const tipos = opciones.tipos ?? ['COBRO', 'PAGO'];
  if (!f0 || !tipos.includes(f0.tipo as TipoPartida)) throw notFound('Factura pendiente no encontrada.');
  const clave = claveDe(datos.claveIdempotencia);
  /** D18: la respuesta de una peticion repetida: la liquidacion que ya existe, sin tocar nada. */
  const yaRegistrada = async (id: string) => {
    const partida = await detallePartida(companyId, partidaId, tipos);
    return { liquidacion: partida.liquidaciones.find((l) => l.id === id)!, partida, repetido: true as const };
  };
  // D18: antes de las comprobaciones de un cobro nuevo (la repeticion del cobro del total no debe
  // chocar con «ya esta cobrada», ni con un mes que se bloqueo despues).
  if (clave) {
    const previo = await liquidacionConClave(prisma, companyId, partidaId, clave);
    if (previo) return yaRegistrada(previo);
  }
  const tipo = f0.tipo as TipoPartida;
  const t = TXT[tipo];
  if (f0.estado === 'ANULADA') throw conflict('Esta factura pendiente está anulada (la carga se repitió o se deshizo).');
  if (f0.moneda !== 'EUR') {
    throw conflict(`Esta factura pendiente está en ${f0.moneda}: por ahora solo se cobran y pagan desde aquí las que están en euros.`, { codigo: 'PARTIDA_EN_DIVISA' });
  }
  const fecha = typeof datos.fecha === 'string' && datos.fecha ? datos.fecha.slice(0, 10) : hoyEspana();
  if (!FECHA_RE.test(fecha) || Number.isNaN(new Date(`${fecha}T00:00:00Z`).getTime())) throw badRequest('La fecha no es válida (AAAA-MM-DD).', { campo: 'fecha' });
  const desde = await fechaApertura(companyId, f0.cargaId);
  if (fecha < desde) throw badRequest(`El ${t.cobro} de una factura de ${Number(desde.slice(0, 4)) - 1} tiene que ir con fecha de ${desde.slice(0, 4)} o posterior.`, { campo: 'fecha' });
  const solicitado = numero(datos.importe, 'importe');
  const comision = numero(datos.comision, 'comisión') ?? 0;
  if (comision < 0) throw badRequest('La comisión no puede ser negativa.', { campo: 'comision' });
  const nota = typeof datos.nota === 'string' && datos.nota.trim() ? datos.nota.trim().slice(0, 1000) : null;
  await comprobarFechaAbierta(companyId, fecha, `apuntar el ${t.cobro}`);
  await prepararBloqueoFecha(companyId, fecha);
  const tesoreria = await tesoreriaDe(prisma, companyId, datos, tipo);
  if (comision) await asegurarPlanContableEmpresa(companyId);

  // conReintento repite la transaccion ante cualquier indice unico, tambien el de la clave (D18):
  // en la repeticion, la relectura de la clave ya encuentra la liquidacion de la otra peticion.
  const grabar = () => conReintento(() =>
    prisma.$transaction(async (tx) => {
      // B9-2-02-R3: la fecha se comprobo fuera de la transaccion. Otra vez aqui, con el ejercicio
      // y el mes bloqueados: si los cerraron o bloquearon entretanto, no se graba.
      await bloquearYComprobarFechaAbierta(tx, companyId, fecha, `apuntar el ${t.cobro}`);
      const hermanas = await bloquearConHermanas(tx, companyId, f0);
      // D18: con la partida bloqueada, la segunda de dos peticiones iguales a la vez ve aqui la
      // liquidacion que acaba de confirmar la primera: la devuelve sin asiento ni cobro nuevos.
      if (clave) {
        const ya = await liquidacionConClave(tx, companyId, partidaId, clave);
        if (ya) return { id: ya, repetido: true };
      }
      const f = await tx.partidaPendiente.findUniqueOrThrow({ where: { id: partidaId } });
      if (f.estado === 'ANULADA') throw conflict('Esta factura pendiente está anulada.');
      const inicial = Number(f.importePendiente);
      const liquidado = (await liquidadoPorPartida(tx, companyId, [f.id])).get(f.id) ?? 0;
      const pendiente = r2(inicial - liquidado);
      if (aCentimos(pendiente) === 0) throw conflict(`La factura ${f.numeroDocumento} ya está ${t.cobrada}: no queda nada pendiente.`);
      const importe = solicitado ?? pendiente;
      if (aCentimos(importe) === 0) throw badRequest('El importe no puede ser cero.', { campo: 'importe' });
      if (Math.sign(importe) !== Math.sign(pendiente)) {
        throw badRequest(
          pendiente > 0 ? 'El importe tiene que ser positivo.' : `Lo pendiente es negativo (${importeTexto(pendiente)}: un anticipo o un abono): el importe también tiene que serlo.`,
          { campo: 'importe' },
        );
      }
      if (Math.abs(aCentimos(importe)) > Math.abs(aCentimos(pendiente))) {
        throw badRequest(`El importe (${importeTexto(importe)}) supera lo pendiente de la factura (${importeTexto(pendiente)}).`, { campo: 'importe' });
      }
      if (comision && aCentimos(comision) >= Math.abs(aCentimos(importe))) throw badRequest('La comisión no puede ser mayor que el importe.', { campo: 'comision' });
      const comisionSigno = r2(comision * Math.sign(importe));

      let movimiento: { id: string; concepto: string } | null = null;
      if (opciones.movimientoId) {
        const m = await tx.bankMovement.findFirst({ where: { id: opciones.movimientoId, companyId } });
        if (!m) throw badRequest('Movimiento bancario no encontrado.');
        const r = await tx.bankMovement.updateMany({ where: { id: m.id, conciliado: false }, data: { conciliado: true } });
        if (r.count !== 1) throw conflict('El movimiento ya está conciliado.');
        movimiento = { id: m.id, concepto: m.concepto };
      }

      const tercero = { cuenta: f.subcuenta, nombre: await nombreSubcuenta(tx, companyId, f) };
      if (!tesoreria.bankAccountId) await asegurarCajaEnPlan(tx, companyId, tesoreria.cuenta);
      const apuntes = apuntesLiquidacion(tipo, importe, comisionSigno, { tesoreria: { cuenta: tesoreria.cuenta, nombre: tesoreria.nombre }, tercero });
      const asiento = await asientoTesoreria(tx, companyId, {
        prefijo: t.prefijo,
        fecha,
        descripcion: `${t.Cobro} factura ${f.numeroDocumento} de ${Number(desde.slice(0, 4)) - 1} - ${tercero.nombre}${nota ? ` (${nota})` : ''}`,
        partidaId: f.id,
        referencia: f.numeroDocumento,
        apuntes,
      });
      const tesoreriaImporte = tipo === 'COBRO' ? r2(importe - comisionSigno) : r2(importe + comisionSigno);
      const pago = await tx.invoicePayment.create({
        data: {
          companyId,
          invoiceType: 'PARTIDA',
          invoiceId: f.id,
          fecha,
          importe,
          moneda: 'EUR',
          importeDoc: importe,
          importeTesoreria: tesoreriaImporte,
          comisionBancaria: comisionSigno,
          cuentaTesoreria: tesoreria.cuenta,
          bankAccountId: tesoreria.bankAccountId,
          nota: movimiento ? [nota, `Conciliado con el movimiento del banco: ${movimiento.concepto}`].filter(Boolean).join(' · ').slice(0, 1000) : nota,
          journalEntryId: asiento.id,
          createdBy: userId,
          claveIdempotencia: clave ?? null,
        },
      });
      if (movimiento) await tx.bankMovement.update({ where: { id: movimiento.id }, data: { referencia: `partida:${pago.id}` } });
      await tx.partidaPendiente.update({ where: { id: f.id }, data: { estado: estadoPartida(inicial, r2(liquidado + importe)) } });
      // Tambien la suya: lo de un abono comun puede pasar de una a otra al pagarla.
      if (hermanas.length) await recalcularEstadoPartidas(tx, companyId, [f.id, ...hermanas]);
      // D37: el rastro va en esta misma transaccion: si no se puede escribir, no queda el cobro ni su asiento.
      await registrarAuditoriaEnTransaccion(tx, { userId, companyId, action: 'PARTIDA_LIQUIDADA', resourceType: 'PartidaPendiente', resourceId: partidaId, meta: { pagoId: pago.id, movimientoId: opciones.movimientoId ?? null } });
      return { id: pago.id, repetido: false };
    }, AISLAMIENTO_PARTIDAS),
  );
  let hecho: { id: string; repetido: boolean };
  try {
    hecho = await grabar();
  } catch (e) {
    // D18, ultima red: si aun asi salta el indice unico de la clave, la liquidacion existe (la
    // creo otra peticion igual): se lee y se devuelve; nunca un 500 ni una segunda liquidacion.
    if (!clave || !esClaveRepetida(e, ['claveIdempotencia'])) throw e;
    const ya = await liquidacionConClave(prisma, companyId, partidaId, clave);
    if (!ya) throw e;
    hecho = { id: ya, repetido: true };
  }
  if (hecho.repetido) return yaRegistrada(hecho.id);
  const pagoId = hecho.id;
  const partida = await detallePartida(companyId, partidaId, tipos);
  return { liquidacion: partida.liquidaciones.find((l) => l.id === pagoId)!, partida };
}

/**
 * Anula un cobro o pago de una partida. Con su mes abierto, el asiento pasa a
 * REVERSED; si no, contraasiento con la fecha que se indique (por defecto hoy).
 * Si venia de un movimiento del banco, el movimiento vuelve a estar sin conciliar.
 */
export async function anularLiquidacion(
  companyId: string,
  pagoId: string,
  opciones: { fecha?: unknown; tipos?: TipoPartida[] },
  userId: string,
): Promise<{ partida: PartidaVista & { liquidaciones: LiquidacionVista[] }; contraasiento: boolean }> {
  const pago = await prisma.invoicePayment.findFirst({ where: { id: pagoId, companyId, invoiceType: 'PARTIDA' } });
  if (!pago) throw notFound('Cobro o pago no encontrado.');
  const f = await prisma.partidaPendiente.findFirstOrThrow({ where: { id: pago.invoiceId, companyId } });
  const tipos = opciones.tipos ?? ['COBRO', 'PAGO'];
  if (!tipos.includes(f.tipo as TipoPartida)) throw notFound('Cobro o pago no encontrado.');
  const t = TXT[f.tipo as TipoPartida];
  if (pago.estado !== 'ACTIVO') throw conflict(`El ${t.cobro} ya está anulado.`);

  // Un fallo de la base de datos no es «mes cerrado»: se relanza y no se anula nada.
  const abierto = await fechaAbierta(companyId, pago.fecha);
  const fechaRaw = typeof opciones.fecha === 'string' && opciones.fecha ? opciones.fecha.slice(0, 10) : hoyEspana();
  if (!abierto && !FECHA_RE.test(fechaRaw)) throw badRequest('La fecha no es válida (AAAA-MM-DD).', { campo: 'fecha' });
  const fechaAnulacion = abierto ? pago.fecha : fechaRaw;
  if (!abierto) await comprobarFechaAbierta(companyId, fechaAnulacion, `anular el ${t.cobro}`);
  await prepararBloqueoFecha(companyId, fechaAnulacion);
  const original = pago.journalEntryId ? await prisma.journalEntry.findFirst({ where: { id: pago.journalEntryId, companyId }, include: { lineas: true } }) : null;

  await conReintento(() =>
    prisma.$transaction(async (tx) => {
      // B9-2-02-R3: fuera se decidio si el mes del cobro seguia abierto (REVERSED) o no
      // (contraasiento con otra fecha). La fecha en la que se va a tocar el diario se comprueba
      // otra vez aqui, bloqueada: si entretanto bloquearon el mes o cerraron el ejercicio, no se
      // anula nada y al repetir ya sale por el otro camino.
      await bloquearYComprobarFechaAbierta(tx, companyId, fechaAnulacion, `anular el ${t.cobro}`);
      const hermanas = await bloquearConHermanas(tx, companyId, f);
      const r = await tx.invoicePayment.updateMany({ where: { id: pago.id, estado: 'ACTIVO' }, data: { estado: 'ANULADO', anuladoEn: new Date() } });
      if (r.count !== 1) throw conflict(`El ${t.cobro} ya está anulado.`);
      // Con el mes cerrado el asiento no cambia: se bloquea para que nadie case un movimiento con el mientras se anula.
      if (original) await tx.$queryRaw`SELECT id FROM JournalEntry WHERE id = ${original.id} FOR UPDATE`;
      if (original && original.estado !== 'REVERSED') {
        if (abierto) await tx.journalEntry.update({ where: { id: original.id }, data: { estado: 'REVERSED' } });
        else {
          const contra = await asientoTesoreria(tx, companyId, {
            prefijo: t.prefijo,
            fecha: fechaAnulacion,
            descripcion: `Anulación ${t.cobro} factura ${f.numeroDocumento} (${original.numeroAsiento})`,
            partidaId: f.id,
            referencia: `REV-${f.numeroDocumento}`,
            apuntes: original.lineas.map((l) => ({ cuenta: l.accountCode, nombre: l.accountName, debe: Number(l.haber), haber: Number(l.debe) })),
          });
          await tx.invoicePayment.update({ where: { id: pago.id }, data: { anulacionEntryId: contra.id } });
        }
      }
      await tx.bankMovement.updateMany({ where: { companyId, referencia: `partida:${pago.id}` }, data: { conciliado: false, referencia: null } });
      if (original) await soltarMovimientosDeAsiento(tx, companyId, original.id);
      const liquidado = (await liquidadoPorPartida(tx, companyId, [f.id])).get(f.id) ?? 0;
      if (f.estado !== 'ANULADA') await tx.partidaPendiente.update({ where: { id: f.id }, data: { estado: estadoPartida(Number(f.importePendiente), liquidado) } });
      await recalcularEstadoPartidas(tx, companyId, hermanas);
      // D37: el rastro, en la misma transaccion que la anulacion.
      await registrarAuditoriaEnTransaccion(tx, { userId, companyId, action: 'PARTIDA_LIQUIDACION_ANULADA', resourceType: 'PartidaPendiente', resourceId: f.id, meta: { pagoId, contraasiento: !abierto } });
    }, AISLAMIENTO_PARTIDAS),
  );
  return { partida: await detallePartida(companyId, f.id, tipos), contraasiento: !abierto };
}

/**
 * Concilia un movimiento del banco con una partida: un abono cobra una partida
 * de cobro y un cargo paga una de pago (o devuelve un anticipo, si la partida
 * es negativa). El importe es el del movimiento.
 */
export async function conciliarMovimientoConPartida(companyId: string, movimientoId: string, partidaId: string, userId: string) {
  const m = await prisma.bankMovement.findFirst({ where: { id: movimientoId, companyId } });
  if (!m) throw badRequest('Movimiento bancario no encontrado.');
  if (m.conciliado) throw conflict('El movimiento ya está conciliado.');
  const f = await prisma.partidaPendiente.findFirst({ where: { id: partidaId, companyId } });
  if (!f) throw notFound('Factura pendiente no encontrada.');
  const importeMov = r2(Number(m.importe));
  const entra = importeMov > 0;
  // Cobro positivo o pago de un anticipo: entra dinero. Pago positivo o devolucion de un anticipo: sale.
  const positivo = Number(f.importePendiente) > 0;
  const esperaEntrada = f.tipo === 'COBRO' ? positivo : !positivo;
  if (entra !== esperaEntrada) {
    throw badRequest(
      entra
        ? 'Es un abono (entra dinero): concílialo con una factura pendiente de cobro.'
        : 'Es un cargo (sale dinero): concílialo con una factura pendiente de pago.',
    );
  }
  const importe = positivo ? Math.abs(importeMov) : -Math.abs(importeMov);
  return liquidarPartida(companyId, partidaId, { fecha: m.fecha, importe, cuentaBancariaId: m.cuentaBancariaId }, userId, { movimientoId });
}

/**
 * Partida abierta que esta enlazada a una factura de la app (emitida o
 * recibida en 2026 y que la gestoria tiene pendiente). Su cobro va contra la
 * partida, no contra la factura: asi no se cobra dos veces la misma deuda.
 * De una rectificativa que la gestoria dejo en el pendiente de su factura, ese.
 */
export async function partidaDeFactura(companyId: string, tipo: 'INGRESO' | 'GASTO', invoiceId: string): Promise<{ id: string; numeroDocumento: string } | null> {
  const select = { id: true, numeroDocumento: true } as const;
  const suya = await prisma.partidaPendiente.findFirst({
    where: { companyId, estado: { not: 'ANULADA' }, ...(tipo === 'INGRESO' ? { incomeInvoiceId: invoiceId } : { expenseInvoiceId: invoiceId }) },
    select,
  });
  if (suya) return suya;
  if (tipo === 'INGRESO') return (await partidasDeRectificativa(prisma, companyId, invoiceId))[0] ?? null;
  const otra = (await comprasEnOtroPendiente(prisma, companyId, [invoiceId])).get(invoiceId);
  return otra && !otra.aqui ? prisma.partidaPendiente.findFirst({ where: { companyId, id: { in: otra.partidas } }, select, orderBy: { id: 'asc' } }) : null;
}

/**
 * Partida de una factura de proveedor que ya contabilizo la gestoria: de pago,
 * no anulada, del mismo proveedor (por su ficha o por su subcuenta 400/410) y
 * con el mismo numero (sin espacios ni mayusculas). Solo si la factura se
 * expidio antes del ejercicio de la carga: una del ejercicio nuevo con el mismo
 * numero (proveedores que vuelven a numerar desde 1 cada año) es otra factura.
 * `excluirFacturaId`: la factura de la app enlazada a la partida no choca consigo misma.
 */
export async function partidaDeFacturaProveedor(
  db: Db,
  companyId: string,
  q: { supplierId: string; numero: string; fechaEmision: string; excluirFacturaId?: string },
): Promise<{ id: string; numeroDocumento: string } | null> {
  const numero = numeroComparable(q.numero);
  if (!numero) return null;
  const prov = await db.supplier.findFirst({ where: { id: q.supplierId, companyId }, select: { subcuenta400: true, subcuenta410: true } });
  const subcuentas = [prov?.subcuenta400, prov?.subcuenta410].filter((s): s is string => !!s);
  const candidatas = await db.partidaPendiente.findMany({
    where: { companyId, tipo: 'PAGO', estado: { not: 'ANULADA' }, OR: [{ supplierId: q.supplierId }, ...(subcuentas.length ? [{ supplierId: null, subcuenta: { in: subcuentas } }] : [])] },
    select: { id: true, numeroDocumento: true, cargaId: true, expenseInvoiceId: true },
  });
  const mismas = candidatas.filter((p) => numeroComparable(p.numeroDocumento) === numero && (!q.excluirFacturaId || p.expenseInvoiceId !== q.excluirFacturaId));
  if (!mismas.length) return null;
  const apertura = await aperturaPorCarga(db, companyId, mismas.map((p) => p.cargaId));
  const p = mismas.find((x) => q.fechaEmision < (apertura.get(x.cargaId) ?? '0000-01-01'));
  return p ? { id: p.id, numeroDocumento: p.numeroDocumento } : null;
}
