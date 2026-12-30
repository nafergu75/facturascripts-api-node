/**
 * Conciliar un movimiento del banco con lo que YA esta apuntado.
 *
 * Si el cobro, el pago o el traspaso ya tiene su asiento en la 572 de la
 * cuenta, el movimiento solo se ENLAZA con el (referencia `asiento:<id>`): no
 * se crea otro asiento, que contaria el dinero dos veces. Y, para elegir sin
 * saberse ningun identificador, las propuestas de cada movimiento: los
 * asientos que casan y las facturas pendientes.
 */
import { Prisma } from '@prisma/client';
import { prisma, type TransaccionBD } from '../config/database';
import { TIPO_MANUAL_ANULACION, TIPO_MANUAL_ANULADO } from '../domain/asiento-manual.model';
import { CONCEPTO_APERTURA, ORIGENES_APERTURA, ORIGENES_CIERRE } from '../domain/asientosCierre';
import { badRequest, conflict, notFound } from '../utils/http-errors';
import { aCentimos } from '../utils/money';
import { hoyEspana } from '../utils/fechas';
import { comprasEnOtroPendiente, partidasDeRectificativas } from './arranque/partidas.service';
import { registrarAuditoriaEnTransaccion } from './auditoria.service';
import { listarCobros } from './cobrosPagos.service';
import { pendientesSegunFacturas } from './informesContables.service';
import { conReintento, OPCIONES_TX } from './nominas/tesoreria';
import { perfilEmpresa } from './perfilEmpresa.service';
import { aFavorDeAbonos } from './rectificativasVenta.service';
import { exigirSubcuentaDeBanco } from './subcuentaBanco.service';

type Db = TransaccionBD | typeof prisma;

/** El apunte y el extracto pueden llevar fechas distintas: se admiten hasta estos dias entre los dos. */
export const DIAS_ENTRE_ASIENTO_Y_MOVIMIENTO = 60;
const MAX_ASIENTOS = 20;
const MAX_FACTURAS = 25;
const DIA_MS = 86_400_000;

export interface AsientoPropuesto {
  id: string;
  numero: string;
  fecha: string;
  descripcion: string;
  /** Dias entre el asiento y el movimiento. */
  dias: number;
}

export interface FacturaPropuesta {
  id: string;
  tipoOrigen: 'factura_ingreso' | 'factura_gasto';
  numero: string;
  /** El numero que puso el proveedor (solo en las de gasto). */
  numeroProveedor: string | null;
  tercero: string;
  fecha: string;
  total: number;
  /** Lo que queda; negativo en un abono. */
  pendiente: number;
  /** Lo pendiente es justo el importe del movimiento. */
  exacta: boolean;
}

export interface PropuestasMovimiento {
  asientos: AsientoPropuesto[];
  facturas: FacturaPropuesta[];
  /** Hay mas facturas que encajan de las que se devuelven: hay que buscar. */
  hayMasFacturas: boolean;
  /** La cuenta del banco va en esta otra moneda: no se proponen facturas (se cobran o pagan desde la factura, con su cambio). */
  otraMoneda: string | null;
}

async function movimientoConCuenta(db: Db, companyId: string, movimientoId: string) {
  const m = await db.bankMovement.findFirst({ where: { id: movimientoId, companyId }, include: { cuentaBancaria: true } });
  if (!m) throw notFound('Movimiento bancario no encontrado.');
  return { ...m, importe: Number(m.importe) };
}
type MovimientoConCuenta = Awaited<ReturnType<typeof movimientoConCuenta>>;

const dia = (d: Date): string => d.toISOString().slice(0, 10);
const diasEntre = (a: string, b: string): number => Math.abs(Math.round((Date.parse(a) - Date.parse(b)) / DIA_MS));

/** Referencias con las que un movimiento queda conciliado con un asiento concreto. */
const refsDeAsiento = (id: string): string[] => [`asiento:${id}`, `nominas-pago:${id}`, `ss-pago:${id}`, `modelo111-pago:${id}`];

/**
 * Asientos aprobados que son este movimiento: mueven la 572 de su cuenta por el
 * mismo importe y con el mismo signo, en fechas cercanas, y no estan casados
 * con otro movimiento de la misma cuenta (un traspaso entre dos cuentas propias
 * se casa con uno de cada una). Fuera la apertura, el cierre, el diario
 * historico y los anulados con contraasiento.
 */
async function asientosDelMovimiento(db: Db, companyId: string, mov: MovimientoConCuenta, soloId?: string): Promise<AsientoPropuesto[]> {
  const margen = DIAS_ENTRE_ASIENTO_Y_MOVIMIENTO * DIA_MS;
  const centro = Date.parse(`${mov.fecha}T00:00:00.000Z`);
  if (Number.isNaN(centro)) return [];
  const sumas = await db.journalEntryLine.groupBy({
    by: ['entryId'],
    where: {
      companyId,
      accountCode: mov.cuentaBancaria.subcuentaCodigo,
      ...(soloId ? { entryId: soloId } : {}),
      entry: { companyId, estado: 'POSTED', fecha: { gte: new Date(centro - margen), lt: new Date(centro + margen + DIA_MS) } },
    },
    _sum: { debe: true, haber: true },
  });
  const buscado = aCentimos(mov.importe);
  const ids = sumas.filter((s) => aCentimos(Number(s._sum.debe ?? 0) - Number(s._sum.haber ?? 0)) === buscado).map((s) => s.entryId);
  if (!ids.length) return [];

  const asientos = (
    await db.journalEntry.findMany({
      where: { companyId, id: { in: ids } },
      select: { id: true, numeroAsiento: true, fecha: true, descripcion: true, origen: true, invoiceType: true, invoiceId: true, lineas: { select: { referencia: true } } },
    })
  ).filter(
    (a) =>
      !a.origen.startsWith('HISTORICO') &&
      !([...ORIGENES_APERTURA, ...ORIGENES_CIERRE] as string[]).includes(a.origen) &&
      !a.descripcion.startsWith(CONCEPTO_APERTURA) &&
      ![TIPO_MANUAL_ANULADO, TIPO_MANUAL_ANULACION, 'CONCILIACION_CUENTA_ANULADA'].includes(a.invoiceType ?? '') &&
      // Un contraasiento: sus lineas llevan REV y el numero del asiento que anula.
      !a.lineas.some((l) => /^REV /.test(l.referencia ?? '')),
  );
  if (!asientos.length) return [];
  const idsAsientos = asientos.map((a) => a.id);

  const [pagos, contraasientos, deCuenta] = await Promise.all([
    db.invoicePayment.findMany({
      where: { companyId, OR: [{ journalEntryId: { in: idsAsientos } }, { anulacionEntryId: { in: idsAsientos } }] },
      select: { id: true, invoiceId: true, invoiceType: true, estado: true, journalEntryId: true, anulacionEntryId: true },
    }),
    db.journalEntryLine.findMany({
      where: { companyId, referencia: { in: asientos.map((a) => `REV ${a.numeroAsiento}`) }, entry: { estado: { not: 'REVERSED' } } },
      select: { referencia: true },
    }),
    // Conciliaciones contra una cuenta: el movimiento que creo cada asiento ya lo tiene.
    db.bankMovement.findMany({
      where: {
        companyId,
        cuentaBancariaId: mov.cuentaBancariaId,
        id: { in: asientos.filter((a) => a.invoiceType === 'CONCILIACION_CUENTA' && a.invoiceId).map((a) => a.invoiceId!) },
      },
      select: { id: true },
    }),
  ]);
  const anulados = new Set(pagos.filter((p) => p.estado !== 'ACTIVO').flatMap((p) => [p.journalEntryId, p.anulacionEntryId]));
  const conContraasiento = new Set(contraasientos.map((l) => l.referencia));
  const propios = new Set(deCuenta.map((m) => m.id));

  // Los que ya tienen su movimiento en esta cuenta.
  const refs = new Map<string, string[]>();
  for (const a of asientos) {
    const suyos = pagos.filter((p) => p.journalEntryId === a.id && p.estado === 'ACTIVO');
    refs.set(a.id, [...refsDeAsiento(a.id), ...suyos.flatMap((p) => [`cobro:${p.id}`, `partida:${p.id}`])]);
  }
  // Conciliados antes de guardar el cobro concreto: solo dicen la factura, con la fecha y el importe del movimiento.
  const antiguas = new Map(pagos.filter((p) => p.invoiceType === 'INGRESO' && p.estado === 'ACTIVO').map((p) => [`factura:${p.invoiceId}`, p.journalEntryId]));
  const conciliados = await db.bankMovement.findMany({
    where: {
      companyId,
      cuentaBancariaId: mov.cuentaBancariaId,
      conciliado: true,
      referencia: { in: [...[...refs.values()].flat(), ...antiguas.keys()] },
    },
    select: { referencia: true, fecha: true, importe: true },
  });
  const exactas = new Set(conciliados.map((m) => m.referencia));
  const conMovimiento = (a: (typeof asientos)[number]): boolean =>
    refs.get(a.id)!.some((r) => exactas.has(r)) ||
    conciliados.some(
      (m) =>
        m.referencia?.startsWith('factura:') &&
        pagos.some((p) => p.journalEntryId === a.id && `factura:${p.invoiceId}` === m.referencia) &&
        m.fecha === dia(a.fecha) &&
        aCentimos(Number(m.importe)) === buscado,
    );

  return asientos
    .filter(
      (a) =>
        !anulados.has(a.id) &&
        !conContraasiento.has(`REV ${a.numeroAsiento}`) &&
        !(a.invoiceType === 'CONCILIACION_CUENTA' && a.invoiceId && propios.has(a.invoiceId)) &&
        !conMovimiento(a),
    )
    .map((a) => ({ id: a.id, numero: a.numeroAsiento, fecha: dia(a.fecha), descripcion: a.descripcion, dias: diasEntre(dia(a.fecha), mov.fecha) }))
    .sort((a, b) => a.dias - b.dias || a.numero.localeCompare(b.numero));
}

/** Ventas que ya no se cobran porque las sustituye una rectificativa por sustitucion emitida. */
async function ventasSustituidas(companyId: string, ids: string[]): Promise<Set<string>> {
  if (!ids.length) return new Set();
  const [enlaces, antiguas] = await Promise.all([
    prisma.incomeInvoiceRectificada.findMany({
      where: { companyId, originalId: { in: ids }, rectificativa: { estadoDocumento: 'FINAL', tipoRectificativa: 'S' } },
      select: { originalId: true },
    }),
    prisma.incomeInvoice.findMany({
      where: { companyId, facturaOriginalId: { in: ids }, estadoDocumento: 'FINAL', tipoRectificativa: 'S', enlacesRectifica: { none: {} } },
      select: { facturaOriginalId: true },
    }),
  ]);
  return new Set([...enlaces.map((e) => e.originalId), ...antiguas.map((a) => a.facturaOriginalId)].filter((x): x is string => !!x));
}

type Pendiente = Omit<FacturaPropuesta, 'exacta'>;

/** Ventas pendientes (o abonos a favor del cliente, si `abonos`) que se pueden casar con un movimiento. */
async function ventasPendientes(companyId: string, hasta: string, monedaCuenta: string, abonos: boolean): Promise<Pendiente[]> {
  const base = (await pendientesSegunFacturas(companyId, 'clientes', hoyEspana())).filter((f) => f.fechaEmision <= hasta && f.importePendiente < 0 === abonos);
  if (!base.length) return [];
  const ids = base.map((f) => f.id);
  const [fichas, partidas, sustituidas, aFavor] = await Promise.all([
    prisma.incomeInvoice.findMany({
      where: { companyId, id: { in: ids } },
      select: { id: true, moneda: true, esRectificativa: true, tipoRectificativa: true, facturaOriginalId: true, enlacesRectifica: { select: { originalId: true } }, customer: { select: { nombreFiscal: true } } },
    }),
    prisma.partidaPendiente.findMany({ where: { companyId, estado: { not: 'ANULADA' }, incomeInvoiceId: { in: ids } }, select: { incomeInvoiceId: true } }),
    ventasSustituidas(companyId, ids),
    abonos ? aFavorDeAbonos(prisma, companyId, ids) : Promise.resolve(new Map<string, number>()),
  ]);
  const ficha = new Map(fichas.map((f) => [f.id, f]));
  const enPartida = new Set(partidas.map((p) => p.incomeInvoiceId));
  // Una rectificativa que la gestoria dejo en el pendiente de su factura, igual.
  const suben = abonos ? [] : fichas.filter((f) => f.esRectificativa && f.tipoRectificativa !== 'S' && !enPartida.has(f.id));
  for (const id of (await partidasDeRectificativas(prisma, companyId, suben.map((f) => f.id))).keys()) enPartida.add(id);
  // De las que trajo la gestoria como pendientes solo se cobra (o se devuelve) en la factura un cobro de antes que se
  // anulo despues; en una sustituta, tambien si era de la que sustituye.
  const deQuien = new Map<string, string>();
  for (const f of fichas) {
    if (!enPartida.has(f.id)) continue;
    deQuien.set(f.id, f.id);
    if (f.tipoRectificativa === 'S') for (const o of [f.facturaOriginalId, ...f.enlacesRectifica.map((e) => e.originalId)]) if (o) deQuien.set(o, f.id);
  }
  const anulados = deQuien.size
    ? await prisma.invoicePayment.findMany({
        where: { companyId, invoiceType: 'INGRESO', estado: 'ANULADO', anulacionEntryId: { not: null }, invoiceId: { in: [...deQuien.keys()] } },
        distinct: ['invoiceId'],
        select: { invoiceId: true },
      })
    : [];
  const conAnulado = new Set(anulados.map((p) => deQuien.get(p.invoiceId)));
  const out: Pendiente[] = [];
  for (const f of base) {
    const x = ficha.get(f.id);
    if (!x || (enPartida.has(f.id) && !conAnulado.has(f.id)) || sustituidas.has(f.id) || (x.moneda ?? monedaCuenta) !== monedaCuenta) continue;
    // Una sustituta cobrada de mas no es un abono: lo que sobra no se devuelve desde aqui.
    if (abonos && f.totalFactura >= 0) continue;
    let pendiente = f.importePendiente;
    if (enPartida.has(f.id)) {
      const aqui = (await listarCobros(companyId, 'INGRESO', f.id)).enPendienteDeGestoria?.cobrableAqui ?? 0;
      if (aqui <= 0) continue;
      pendiente = abonos ? -aqui : aqui;
    } else if (abonos) pendiente = -(aFavor.get(f.id) ?? 0);
    // La sustituta: lo cobrado a su original cuenta como cobrado. Lo que queda en un pendiente de la gestoria se cobra alli.
    else if (x.esRectificativa && x.tipoRectificativa === 'S') {
      const r = await listarCobros(companyId, 'INGRESO', f.id);
      pendiente = Math.min(r.importePendiente, r.enPendienteDeGestoria?.cobrableAqui ?? Infinity);
    }
    out.push({ id: f.id, tipoOrigen: 'factura_ingreso', numero: f.numeroCompleto ?? '', numeroProveedor: null, tercero: x.customer.nombreFiscal, fecha: f.fechaEmision, total: f.totalFactura, pendiente });
  }
  return out;
}

/** Facturas de gasto pendientes de pago (o abonos de proveedor por devolver, si `abonos`). */
async function gastosPendientes(companyId: string, hasta: string, abonos: boolean): Promise<Pendiente[]> {
  const base = (await pendientesSegunFacturas(companyId, 'proveedores', hoyEspana())).filter((f) => f.fechaEmision <= hasta && f.importePendiente < 0 === abonos);
  if (!base.length) return [];
  const ids = base.map((f) => f.id);
  const [fichas, partidas] = await Promise.all([
    prisma.expenseInvoice.findMany({ where: { companyId, id: { in: ids } }, select: { id: true, numeroFacturaProveedor: true, supplier: { select: { nombreFiscal: true } } } }),
    prisma.partidaPendiente.findMany({ where: { companyId, estado: { not: 'ANULADA' }, expenseInvoiceId: { in: ids } }, select: { expenseInvoiceId: true } }),
  ]);
  const ficha = new Map(fichas.map((f) => [f.id, f]));
  const enPartida = new Set(partidas.map((p) => p.expenseInvoiceId));
  // De una rectificativa que la gestoria dejo en el pendiente de su factura, solo lo que no esta en el.
  const enOtra = await comprasEnOtroPendiente(prisma, companyId, ids.filter((id) => !enPartida.has(id)));
  return base
    .filter((f) => ficha.has(f.id) && !enPartida.has(f.id) && enOtra.get(f.id)?.aqui !== 0)
    .map((f) => {
      const x = ficha.get(f.id)!;
      const otra = enOtra.get(f.id);
      return {
        id: f.id,
        tipoOrigen: 'factura_gasto' as const,
        numero: f.numeroCompleto ?? '',
        numeroProveedor: x.numeroFacturaProveedor,
        tercero: x.supplier.nombreFiscal,
        fecha: f.fechaEmision,
        total: f.totalFactura,
        pendiente: otra ? Math.sign(f.importePendiente) * Math.min(Math.abs(f.importePendiente), Math.abs(otra.alli + otra.aqui) / 100) : f.importePendiente,
      };
    });
}

const sinTildes = (s: string): string => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

/**
 * Con que se puede casar un movimiento pendiente: los asientos que ya lo
 * recogen y las facturas a las que les queda, como minimo, su importe. Una
 * entrada cobra una venta (o es la devolucion de un abono de proveedor); una
 * salida paga un gasto (o devuelve un abono a un cliente). `buscar` filtra las
 * facturas por numero o por nombre. Solo lee.
 */
export async function propuestasDeMovimiento(companyId: string, movimientoId: string, buscar?: unknown): Promise<PropuestasMovimiento> {
  const mov = await movimientoConCuenta(prisma, companyId, movimientoId);
  if (mov.conciliado) throw conflict('El movimiento ya está conciliado.');
  const { monedaCuenta } = await perfilEmpresa(companyId);
  const entra = mov.importe > 0;
  const importe = aCentimos(Math.abs(mov.importe));
  // Una cuenta en otra moneda: el cobro se registra en la factura (con su cambio) y aqui se enlaza su asiento.
  const mismaMoneda = !mov.cuentaBancaria.moneda || mov.cuentaBancaria.moneda === monedaCuenta;
  const [asientos, ventas, gastos] = await Promise.all([
    asientosDelMovimiento(prisma, companyId, mov),
    mismaMoneda && importe ? ventasPendientes(companyId, mov.fecha, monedaCuenta, !entra) : Promise.resolve([]),
    mismaMoneda && importe ? gastosPendientes(companyId, mov.fecha, entra) : Promise.resolve([]),
  ]);
  const q = typeof buscar === 'string' ? sinTildes(buscar.trim()).slice(0, 100) : '';
  const concepto = sinTildes(mov.concepto);
  // Que el concepto del banco nombre al tercero o la factura la sube en la lista.
  const nombrada = (f: Pendiente): boolean =>
    [f.numero, f.numeroProveedor ?? '', sinTildes(f.tercero).split(/\s+/)[0]].some((t) => t.length > 3 && concepto.includes(sinTildes(t)));
  const facturas = [...ventas, ...gastos]
    .filter((f) => aCentimos(Math.abs(f.pendiente)) >= importe)
    .filter((f) => !q || [f.numero, f.numeroProveedor ?? '', f.tercero].some((t) => sinTildes(t).includes(q)))
    .map((f) => ({ f: { ...f, exacta: aCentimos(Math.abs(f.pendiente)) === importe }, nombrada: nombrada(f) }))
    .sort((a, b) => Number(b.f.exacta) - Number(a.f.exacta) || Number(b.nombrada) - Number(a.nombrada) || diasEntre(a.f.fecha, mov.fecha) - diasEntre(b.f.fecha, mov.fecha))
    .map((x) => x.f);
  return { asientos: asientos.slice(0, MAX_ASIENTOS), facturas: facturas.slice(0, MAX_FACTURAS), hayMasFacturas: facturas.length > MAX_FACTURAS, otraMoneda: mismaMoneda ? null : mov.cuentaBancaria.moneda };
}

/**
 * Enlaza un movimiento con el asiento que ya lo recoge. No apunta nada: por eso
 * vale tambien con el mes bloqueado. Todo en una transaccion, con el asiento
 * bloqueado: dos movimientos no se quedan con el mismo, ni con uno que se esta
 * anulando.
 */
export async function conciliarMovimientoConAsiento(
  companyId: string,
  movimientoId: string,
  asientoId: string,
  userId: string,
): Promise<{ movimientoConciliado: true; asiento: { id: string; numero: string; fecha: string } }> {
  const previo = await movimientoConCuenta(prisma, companyId, movimientoId);
  if (previo.conciliado) throw conflict('El movimiento ya está conciliado.');
  exigirSubcuentaDeBanco(previo.cuentaBancaria, 'conciliar el movimiento');
  const asiento = await conReintento(() =>
    prisma.$transaction(async (tx) => {
      const [bloqueado] = await tx.$queryRaw<Array<{ estado: string }>>`SELECT estado FROM JournalEntry WHERE id = ${asientoId} AND companyId = ${companyId} FOR UPDATE`;
      if (!bloqueado) throw notFound('Asiento no encontrado.');
      const mov = await movimientoConCuenta(tx, companyId, movimientoId);
      // B7-C2-03: si otra peticion lo ha conciliado mientras esta esperaba el bloqueo, se dice
      // eso (409) y no «ese asiento no corresponde», que seria falso.
      if (mov.conciliado) throw conflict('El movimiento ya está conciliado.');
      const [casa] = bloqueado.estado === 'POSTED' ? await asientosDelMovimiento(tx, companyId, mov, asientoId) : [];
      if (!casa) {
        throw badRequest(
          'Ese asiento no corresponde a este movimiento: tiene que estar aprobado, mover la misma cuenta del banco por el mismo importe, en fechas cercanas, y no estar ya casado con otro movimiento.',
          { codigo: 'ASIENTO_NO_CASA' },
        );
      }
      const { count } = await tx.bankMovement.updateMany({
        where: { id: movimientoId, companyId, conciliado: false },
        data: { conciliado: true, referencia: `asiento:${asientoId}` },
      });
      if (count !== 1) throw conflict('El movimiento se ha conciliado mientras tanto: vuelve a cargarlo.');
      // D37: el rastro, en la misma transaccion; si no se puede grabar, el movimiento no queda enlazado.
      await registrarAuditoriaEnTransaccion(tx, {
        userId,
        companyId,
        action: 'CONCILIAR_CON_ASIENTO',
        resourceType: 'BankMovement',
        resourceId: movimientoId,
        meta: { asiento: casa.numero, asientoId },
      });
      return casa;
      // READ COMMITTED: tras esperar al bloqueo se ve lo que la otra conciliacion o la anulacion acaba de
      // confirmar. Con la instantanea del principio, un asiento recien anulado o ya casado parecia libre.
    }, { ...OPCIONES_TX, isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted }),
  );
  return { movimientoConciliado: true, asiento: { id: asiento.id, numero: asiento.numero, fecha: asiento.fecha } };
}

/** Suelta un movimiento enlazado con un asiento: el asiento no se toca. */
export async function soltarMovimientoDeAsiento(companyId: string, movimientoId: string, userId: string): Promise<{ movimientoConciliado: false }> {
  const mov = await movimientoConCuenta(prisma, companyId, movimientoId);
  const referencia = mov.referencia ?? '';
  if (!mov.conciliado || !referencia.startsWith('asiento:')) throw badRequest('El movimiento no está casado con un asiento.');
  // D37: soltarlo y su rastro, en una transaccion; si el rastro no se puede grabar, sigue casado.
  await prisma.$transaction(async (tx) => {
    const { count } = await tx.bankMovement.updateMany({
      where: { id: movimientoId, companyId, conciliado: true, referencia },
      data: { conciliado: false, referencia: null },
    });
    if (count !== 1) throw conflict('El movimiento ha cambiado mientras tanto: vuelve a cargarlo.');
    await registrarAuditoriaEnTransaccion(tx, { userId, companyId, action: 'DESHACER_CONCILIACION_ASIENTO', resourceType: 'BankMovement', resourceId: movimientoId, meta: { referencia } });
  }, OPCIONES_TX);
  return { movimientoConciliado: false };
}
