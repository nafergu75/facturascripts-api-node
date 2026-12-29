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
import { CLAVE_IDEMPOTENCIA, CLAVE_IDEMPOTENCIA_NO_VALIDA } from '../../schemas/entradas.schemas';
import { registrarAuditoriaEnTransaccion } from '../auditoria.service';
import { asegurarPlanContableEmpresa } from '../chart-of-accounts.service';
import { bloquearYComprobarFechaAbierta, comprobarFechaAbierta, exigirFechaContabilizable, fechaAbierta, prepararBloqueoFecha } from '../periodos.service';
import { monedaDeCuenta } from '../perfilEmpresa.service';
import { soltarMovimientosDeAsiento } from '../movimientosDeAsientos';
import { exigirSubcuentaDeBanco, nombreSubcuentaBanco } from '../subcuentaBanco.service';

const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
const FECHA_RE = /^\d{4}-\d{2}-\d{2}$/;
const CUENTA_CAJA = '570';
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
  /** Lo que queda. */
  pendiente: number;
  moneda: string;
  sinDetalle: boolean;
  estado: EstadoPartida;
  vencida: boolean;
}

type Db = TransaccionBD | typeof prisma;
type FilaPartida = Awaited<ReturnType<typeof prisma.partidaPendiente.findFirstOrThrow>>;

/** Estado a partir de lo liquidado (con el signo de la partida). */
export function estadoPartida(inicial: number, liquidado: number): EstadoPartida {
  if (aCentimos(liquidado) === 0) return 'PENDIENTE';
  return Math.abs(aCentimos(liquidado)) >= Math.abs(aCentimos(inicial)) ? 'LIQUIDADA' : 'PARCIAL';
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

type FilaEnlace = { id: string; tipo: string; supplierId: string | null; incomeInvoiceId: string | null; expenseInvoiceId: string | null; customerId: string | null; numeroDocumento: string; moneda: string; cargaId: string };

/** Primer dia del ejercicio de destino de cada carga (lo de antes ya esta en lo pendiente a 31-12). */
export async function aperturaPorCarga(db: Db, companyId: string, cargaIds: string[]): Promise<Map<string, string>> {
  const ids = [...new Set(cargaIds)];
  const cargas = ids.length ? await db.cargaArranque.findMany({ where: { companyId, id: { in: ids } }, select: { id: true, ejercicio: true } }) : [];
  return new Map(cargas.map((c) => [c.id, `${c.ejercicio}-01-01`]));
}

/**
 * Lo aplicado con abonos de proveedor a cada partida de pago: compensaciones
 * activas con fecha desde la apertura (las de antes ya estan en lo pendiente
 * que dio la gestoria).
 *  - Las que recibe la factura de la app enlazada a la partida, en positivo.
 *  - Las de un abono aplicado a una factura «de fuera de la app» del mismo
 *    proveedor con el numero de la partida, en positivo.
 *  - Si la factura enlazada es un abono, las suyas aplicadas a otras, en negativo.
 * Asi un abono de 2027 sobre una factura de 2026 rebaja una sola vez lo que
 * queda por pagar de esa factura.
 */
async function compensadoPorPartida(db: Db, companyId: string, filas: FilaEnlace[], hasta?: string): Promise<Map<string, number>> {
  const pagos = filas.filter((f) => f.tipo === 'PAGO');
  const out = new Map<string, number>();
  if (!pagos.length) return out;
  const apertura = await aperturaPorCarga(db, companyId, pagos.map((f) => f.cargaId));
  const desde = [...apertura.values()].sort()[0] ?? '0000-01-01';
  const enlazadas = pagos.map((f) => f.expenseInvoiceId).filter((x): x is string => !!x);
  const proveedores = [...new Set(pagos.filter((f) => !f.expenseInvoiceId).map((f) => f.supplierId).filter((x): x is string => !!x))];
  const abonosProveedor = proveedores.length
    ? await db.expenseInvoice.findMany({ where: { companyId, supplierId: { in: proveedores }, totalFactura: { lt: 0 } }, select: { id: true, supplierId: true } })
    : [];
  const proveedorDeAbono = new Map(abonosProveedor.map((a) => [a.id, a.supplierId]));
  const condiciones = [
    ...(enlazadas.length ? [{ facturaId: { in: enlazadas } }, { abonoId: { in: enlazadas } }] : []),
    ...(abonosProveedor.length ? [{ facturaId: null, abonoId: { in: abonosProveedor.map((a) => a.id) } }] : []),
  ];
  if (!condiciones.length) return out;
  const cs = await db.compensacionGasto.findMany({
    where: { companyId, estado: 'ACTIVO', fecha: { gte: desde, ...(hasta ? { lte: hasta } : {}) }, OR: condiciones },
    select: { abonoId: true, facturaId: true, numeroFuera: true, fecha: true, importe: true },
  });
  for (const f of pagos) {
    const inicio = apertura.get(f.cargaId) ?? desde;
    let cent = 0;
    for (const c of cs) {
      if (c.fecha < inicio) continue;
      const importe = aCentimos(Number(c.importe));
      if (f.expenseInvoiceId) {
        if (c.facturaId === f.expenseInvoiceId) cent += importe;
        else if (c.abonoId === f.expenseInvoiceId) cent -= importe;
      } else if (!c.facturaId && f.supplierId && proveedorDeAbono.get(c.abonoId) === f.supplierId && numeroComparable(c.numeroFuera) === numeroComparable(f.numeroDocumento)) {
        cent += importe;
      }
    }
    if (cent) out.set(f.id, cent / 100);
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
  const out = new Map(compras);
  for (const [id, cent] of rebajasDirectas(ventas)) out.set(id, r2((out.get(id) ?? 0) + cent / 100));
  return out;
}

async function compensadoYAbonos(db: Db, companyId: string, ids: string[], hasta?: string) {
  if (!ids.length) return { compras: new Map<string, number>(), ventas: [] as RebajaVenta[], filas: [] as Array<FilaEnlace & { importePendiente: number }> };
  const campos = { id: true, tipo: true, supplierId: true, incomeInvoiceId: true, expenseInvoiceId: true, customerId: true, numeroDocumento: true, moneda: true, cargaId: true, importePendiente: true } as const;
  const pedidas = await db.partidaPendiente.findMany({ where: { companyId, id: { in: ids } }, select: campos });
  // Una factura de la app puede venir en varias partidas (subcuentas): sus abonos se reparten entre todas.
  const hermanasIds = (await partidasHermanas(db, companyId, pedidas)).filter((id) => !ids.includes(id));
  const hermanas = hermanasIds.length ? await db.partidaPendiente.findMany({ where: { companyId, id: { in: hermanasIds } }, select: campos }) : [];
  const filas = [...pedidas, ...hermanas];
  const [compras, ventas] = await Promise.all([compensadoPorPartida(db, companyId, filas, hasta), rebajasDeVenta(db, companyId, filas, hasta)]);
  return { compras, ventas, filas: filas.map((f) => ({ ...f, importePendiente: Number(f.importePendiente) })) };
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

/** Lo liquidado de cada partida y, de ello, lo descontado con abonos (sin movimiento de dinero), y con cual. */
async function liquidadoYAbonos(
  db: Db,
  companyId: string,
  ids: string[],
  hasta?: string,
): Promise<{ liquidado: Map<string, number>; abonos: Map<string, number>; rebajas: RebajaAplicada[] }> {
  if (!ids.length) return { liquidado: new Map(), abonos: new Map(), rebajas: [] };
  const { compras, ventas, filas: partidas } = await compensadoYAbonos(db, companyId, ids, hasta);
  const pagos = await db.invoicePayment.groupBy({
    by: ['invoiceId'],
    where: { companyId, invoiceType: 'PARTIDA', estado: 'ACTIVO', invoiceId: { in: partidas.map((p) => p.id) }, ...(hasta ? { fecha: { lte: hasta } } : {}) },
    _sum: { importe: true },
  });
  const out = new Map(pagos.map((f) => [f.invoiceId, r2(Number(f._sum.importe ?? 0))]));
  const abonos = new Map(compras);
  for (const [id, euros] of compras) out.set(id, r2((out.get(id) ?? 0) + euros));
  const inicial = new Map(partidas.map((p) => [p.id, p.importePendiente]));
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
  return { liquidado: out, abonos, rebajas };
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
  for (const [id, euros] of compensado) out.set(id, { cobros: out.get(id)?.cobros ?? 0, abonos: euros });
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
 * la del mismo proveedor con ese numero. Se bloquean (FOR UPDATE, en orden de
 * id) para que un pago de la partida a la vez no se cruce con la compensacion.
 */
export async function partidasDeCompensacion(
  tx: TransaccionBD,
  companyId: string,
  q: { facturaIds?: string[]; fuera?: { supplierId: string; numero: string } },
): Promise<Array<{ id: string; expenseInvoiceId: string | null; numeroDocumento: string }>> {
  const ids = (q.facturaIds ?? []).filter(Boolean);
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

/** Vuelve a calcular el estado guardado de unas partidas (tras aplicar o anular un abono). */
export async function recalcularEstadoPartidas(tx: TransaccionBD, companyId: string, ids: string[]): Promise<void> {
  if (!ids.length) return;
  const filas = await tx.partidaPendiente.findMany({ where: { companyId, id: { in: ids }, estado: { not: 'ANULADA' } }, select: { id: true, importePendiente: true, estado: true } });
  const liquidado = await liquidadoPorPartida(tx, companyId, filas.map((f) => f.id));
  for (const f of filas) {
    const estado = estadoPartida(Number(f.importePendiente), liquidado.get(f.id) ?? 0);
    if (estado !== f.estado) await tx.partidaPendiente.update({ where: { id: f.id }, data: { estado } });
  }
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

function aVista(f: FilaPartida, liquidado: number, nombres: Map<string, string>, hoy: string, compensado = 0): PartidaVista {
  const inicial = Number(f.importePendiente);
  const pendiente = f.estado === 'ANULADA' ? 0 : r2(inicial - liquidado);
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
    liquidado,
    compensado,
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
  const [{ liquidado, abonos: compensado }, nombres] = await Promise.all([liquidadoYAbonos(prisma, companyId, filas.map((x) => x.id)), nombresTerceros(companyId, filas)]);
  const hoy = hoyEspana();
  const partidas = filas.map((x) => aVista(x, liquidado.get(x.id) ?? 0, nombres, hoy, compensado.get(x.id) ?? 0));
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
  const filas = await prisma.partidaPendiente.findMany({ where: { companyId, tipo: 'COBRO', estado: { not: 'ANULADA' } }, select: { id: true, customerId: true, subcuenta: true } });
  const out = new Map<string, number>();
  if (!filas.length) return out;
  const { rebajas } = await liquidadoYAbonos(prisma, companyId, filas.map((f) => f.id), hasta);
  const sinCliente = solo.conFicha ? filas.filter((f) => !f.customerId) : [];
  const deFicha = sinCliente.length
    ? new Set((await prisma.customer.findMany({ where: { companyId, subcuenta430: { in: [...new Set(sinCliente.map((f) => f.subcuenta))] } }, select: { subcuenta430: true } })).map((c) => c.subcuenta430))
    : new Set<string | null>();
  const fuera = new Set(sinCliente.filter((f) => !deFicha.has(f.subcuenta)).map((f) => f.id));
  for (const r of rebajas) if ((r.directa || !solo.directas) && !fuera.has(r.partidaId)) out.set(r.rectificativaId, (out.get(r.rectificativaId) ?? 0) + r.centimos);
  return out;
}

/** Partidas de cobro vivas de unas facturas de venta de la app: las enlazadas a ellas o a su sustituta. */
export async function partidasDeVentas(db: Db, companyId: string, facturaIds: string[]): Promise<Array<{ id: string; numeroDocumento: string; moneda: string }>> {
  if (!facturaIds.length) return [];
  const sustitutas = await db.incomeInvoice.findMany({ where: { companyId, facturaOriginalId: { in: facturaIds }, tipoRectificativa: 'S', estadoDocumento: 'FINAL' }, select: { id: true } });
  return db.partidaPendiente.findMany({
    where: { companyId, tipo: 'COBRO', estado: { not: 'ANULADA' }, incomeInvoiceId: { in: [...facturaIds, ...sustitutas.map((s) => s.id)] } },
    select: { id: true, numeroDocumento: true, moneda: true },
    orderBy: { id: 'asc' },
  });
}

/** Las partidas de cobro vivas de las mismas facturas de la app que estas (con ellas, si lo estan): comparten sus abonos. */
async function partidasHermanas(db: Db, companyId: string, filas: Array<{ tipo: string; incomeInvoiceId: string | null }>): Promise<string[]> {
  const facturas = [...new Set(filas.filter((f) => f.tipo === 'COBRO').map((f) => f.incomeInvoiceId).filter((x): x is string => !!x))];
  if (!facturas.length) return [];
  return (await partidasDeVentas(db, companyId, [...new Set((await originalesDe(db, companyId, facturas)).values())])).map((p) => p.id);
}

/** Bloquea una partida y las que comparten abonos con ella (FOR UPDATE, en orden de id): al cobrarla o anular un cobro cambia lo que queda en todas. */
async function bloquearConHermanas(tx: TransaccionBD, companyId: string, f: { id: string; tipo: string; incomeInvoiceId: string | null }): Promise<string[]> {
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
  const [{ liquidado, abonos: compensado }, nombres, pagos] = await Promise.all([
    liquidadoYAbonos(prisma, companyId, [f.id]),
    nombresTerceros(companyId, [f]),
    prisma.invoicePayment.findMany({ where: { companyId, invoiceType: 'PARTIDA', invoiceId: f.id }, orderBy: [{ fecha: 'asc' }, { createdAt: 'asc' }] }),
  ]);
  const asientos = await prisma.journalEntry.findMany({ where: { companyId, id: { in: pagos.map((p) => p.journalEntryId).filter((x): x is string => !!x) } }, select: { id: true, numeroAsiento: true } });
  const numero = new Map(asientos.map((a) => [a.id, a.numeroAsiento]));
  return {
    ...aVista(f, liquidado.get(f.id) ?? 0, nombres, hoyEspana(), compensado.get(f.id) ?? 0),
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
  if (d.caja === true) return { cuenta: CUENTA_CAJA, bankAccountId: null as string | null, nombre: 'Caja' };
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
      await recalcularEstadoPartidas(tx, companyId, hermanas);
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
 */
export async function partidaDeFactura(companyId: string, tipo: 'INGRESO' | 'GASTO', invoiceId: string): Promise<{ id: string; numeroDocumento: string } | null> {
  return prisma.partidaPendiente.findFirst({
    where: { companyId, estado: { not: 'ANULADA' }, ...(tipo === 'INGRESO' ? { incomeInvoiceId: invoiceId } : { expenseInvoiceId: invoiceId }) },
    select: { id: true, numeroDocumento: true },
  });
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
