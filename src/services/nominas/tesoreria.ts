/**
 * Pagos de las nominas, con su asiento de tesoreria:
 *
 *   Liquidos:          Debe 465 de cada trabajador (y la 465 de embargos si se
 *                      pagan a la vez) / Haber 572 (banco) o 570 (caja).
 *   Seguros sociales:  ver segurosSociales.ts (476 contra 572).
 *   IRPF del 111:      Debe 4751 de trabajo (y la de profesionales) / Haber 572.
 *
 * Cada pago es un asiento cuadrado, en una transaccion, con el periodo de la
 * fecha de pago abierto. Se paga con una cuenta bancaria, en efectivo (caja) o
 * conciliando un movimiento del extracto: un cargo por el mismo importe, que
 * queda conciliado con el asiento del pago (no se contabiliza dos veces).
 *
 * Al pagar los liquidos, la fecha de pago de la nomina pasa a ser la del pago:
 * es la que decide el trimestre del 111 (art. 78.1 RIRPF). Salvo si eso la
 * saca de un trimestre cuyo 111 ya esta presentado o pagado: entonces se
 * mantiene la fecha (su IRPF ya esta declarado ahi; moverla lo declararia dos
 * veces) y se avisa. Y no se mete en un 111 ya presentado o pagado (409). La
 * fecha anterior se guarda y se restaura al anular el pago.
 *
 * Anular un pago: con el periodo del asiento abierto, el asiento pasa a
 * REVERSED; con el periodo cerrado, contraasiento con la fecha de anulacion
 * (como los cobros). El movimiento del banco vuelve a quedar sin conciliar.
 */
import { Prisma } from '@prisma/client';
import { prisma, type TransaccionBD } from '../../config/database';
import { badRequest, conflict, notFound } from '../../utils/http-errors';
import { aCentimos } from '../../utils/money';
import { hoyEspana } from '../../utils/fechas';
import type { CuentasNominas } from '../../domain/nominas.model';
import { crearAsientoConApuntes } from '../asientos.service';
import { soltarMovimientosDeAsiento } from '../movimientosDeAsientos';
import { comprobarFechaAbierta } from '../cobrosPagos.service';
import { bloquearYComprobarFechaAbierta, fechaAbierta, prepararBloqueoFecha } from '../periodos.service';
import { calcularModelo111, esEmpresaEspanolaFiscal, MENSAJE_SIN_MODELOS } from '../impuestosCalculo.service';
import { obtenerReglas } from '../reglasContables.service';
import { nombreCompleto } from '../empleados.service';
import { NOMBRES_CUENTAS, conceptoSubcuenta465, etiquetaTrabajador, fmtEuros } from './calculo';
import { asegurarCuentas, cuentasNominasEmpresa, prepararPlanEmpresa } from './plan';
import { periodoFiscal } from './fiscal';
import { exigirSubcuentaDeBanco, nombreSubcuentaBanco } from '../subcuentaBanco.service';
import { registrarAuditoriaEnTransaccion } from '../auditoria.service';

export const OPCIONES_TX = { timeout: 120_000, maxWait: 15_000 };
const mm = (n: number) => String(n).padStart(2, '0');
const periodoTexto = (ejercicio: number, mes: number) => `${mm(mes)}/${ejercicio}`;
const euros = (centimos: number): number => Math.round(centimos) / 100;
const FECHA_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Reintenta si dos procesos a la vez chocan en un indice unico (numero de asiento...). */
export async function conReintento<T>(fn: () => Promise<T>): Promise<T> {
  for (let intento = 0; ; intento++) {
    try {
      return await fn();
    } catch (e) {
      const repetido = e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002';
      if (!repetido || intento >= 3) throw e;
    }
  }
}

export function validarFecha(fecha: string | undefined | null): string {
  const f = String(fecha ?? hoyEspana()).slice(0, 10);
  if (!FECHA_RE.test(f) || new Date(`${f}T00:00:00Z`).toISOString().slice(0, 10) !== f) throw badRequest('La fecha no es válida (AAAA-MM-DD).');
  return f;
}

// ---------------------------------------------------------------------------
// Medio de pago
// ---------------------------------------------------------------------------

/** Con que se paga: cuenta bancaria, caja o un movimiento del extracto (cargo). */
export interface MedioPago {
  /** Fecha del pago (AAAA-MM-DD); por defecto, hoy (o la del movimiento). */
  fecha?: string;
  cuentaBancariaId?: string;
  /** true: en efectivo (570). */
  caja?: boolean;
  /** Movimiento del extracto bancario (un cargo) que se concilia con el pago. */
  movimientoId?: string;
}

export interface Tesoreria {
  cuenta: string;
  nombre: string;
  bankAccountId: string | null;
  fecha: string;
  movimiento: { id: string; importe: number; fecha: string; concepto: string } | null;
}

/** Cuenta de tesoreria y fecha del pago (y el movimiento del banco, si se concilia). */
export async function resolverMedioPago(companyId: string, medio: MedioPago, cuentas: CuentasNominas): Promise<Tesoreria> {
  if (medio.movimientoId) {
    const mov = await prisma.bankMovement.findFirst({ where: { id: medio.movimientoId, companyId }, include: { cuentaBancaria: true } });
    if (!mov) throw notFound('Movimiento bancario no encontrado.');
    if (mov.conciliado) throw conflict('El movimiento del banco ya está conciliado.');
    if (Number(mov.importe) >= 0) throw badRequest('El movimiento es un abono: para un pago hay que elegir un cargo.');
    if (medio.fecha && medio.fecha !== mov.fecha) throw badRequest(`La fecha del pago es la del movimiento del banco (${mov.fecha}).`);
    if (medio.caja || (medio.cuentaBancariaId && medio.cuentaBancariaId !== mov.cuentaBancariaId)) {
      throw badRequest('Con un movimiento del banco, el pago va a su cuenta bancaria.');
    }
    exigirSubcuentaDeBanco(mov.cuentaBancaria, 'registrar el pago');
    return {
      cuenta: mov.cuentaBancaria.subcuentaCodigo,
      nombre: mov.cuentaBancaria.bancoNombre || nombreSubcuentaBanco(null, mov.cuentaBancaria.iban),
      bankAccountId: mov.cuentaBancariaId,
      fecha: mov.fecha,
      movimiento: { id: mov.id, importe: Number(mov.importe), fecha: mov.fecha, concepto: mov.concepto },
    };
  }
  const fecha = validarFecha(medio.fecha);
  if (medio.caja) return { cuenta: cuentas.caja, nombre: NOMBRES_CUENTAS.caja, bankAccountId: null, fecha, movimiento: null };
  if (medio.cuentaBancariaId) {
    const c = await prisma.bankAccount.findFirst({ where: { id: medio.cuentaBancariaId, companyId } });
    if (!c) throw badRequest('La cuenta bancaria no existe en esta empresa.');
    if (!c.activa) throw badRequest('La cuenta bancaria está desactivada.');
    exigirSubcuentaDeBanco(c, 'registrar el pago');
    return { cuenta: c.subcuentaCodigo, nombre: c.bancoNombre || nombreSubcuentaBanco(null, c.iban), bankAccountId: c.id, fecha, movimiento: null };
  }
  const c = await prisma.bankAccount.findFirst({ where: { companyId, activa: true }, orderBy: { createdAt: 'asc' } });
  if (!c) {
    throw badRequest('No hay ninguna cuenta bancaria activa para apuntar el pago. Créala en Tesorería > Cuentas bancarias (con su subcuenta 572), o indica que es en efectivo (caja).');
  }
  exigirSubcuentaDeBanco(c, 'registrar el pago');
  return { cuenta: c.subcuentaCodigo, nombre: c.bancoNombre || nombreSubcuentaBanco(null, c.iban), bankAccountId: c.id, fecha, movimiento: null };
}

/** El cargo del banco tiene que ser exactamente lo que se paga. */
export function comprobarImporteMovimiento(t: Tesoreria, centimos: number, que: string): void {
  if (!t.movimiento) return;
  if (aCentimos(-t.movimiento.importe) !== centimos) {
    throw badRequest(`El cargo del banco (${fmtEuros(-t.movimiento.importe)}) no coincide con ${que} (${fmtEuros(euros(centimos))}).`);
  }
}

/** Concilia el movimiento del banco con el asiento del pago, dentro de la transaccion. */
export async function conciliarMovimiento(tx: TransaccionBD, companyId: string, t: Tesoreria, referencia: string): Promise<void> {
  if (!t.movimiento) return;
  const r = await tx.bankMovement.updateMany({ where: { id: t.movimiento.id, companyId, conciliado: false }, data: { conciliado: true, referencia } });
  if (r.count !== 1) throw conflict('El movimiento del banco se ha conciliado mientras tanto: vuelve a cargarlo.');
}

/** Deja sin conciliar el movimiento que se concilio con un pago (si lo hay). */
export async function desconciliarMovimiento(tx: TransaccionBD, companyId: string, referencia: string): Promise<number> {
  const r = await tx.bankMovement.updateMany({ where: { companyId, referencia, conciliado: true }, data: { conciliado: false, referencia: null } });
  return r.count;
}

// ---------------------------------------------------------------------------
// Anular un asiento de pago
// ---------------------------------------------------------------------------

/** Un fallo de la base de datos no es «periodo cerrado»: se relanza (fechaAbierta) y no se anula nada. */
export async function periodoAbiertoEn(companyId: string, fecha: string): Promise<boolean> {
  return fechaAbierta(companyId, fecha);
}

/**
 * Fecha de anulacion: si alguno de los asientos esta en un periodo cerrado, la
 * indicada (o hoy), que tiene que estar abierta; si no, '' (no hace falta).
 */
export async function fechaAnulacionPara(companyId: string, fechasAsientos: string[], fecha?: string): Promise<{ abiertos: Map<string, boolean>; fechaAnulacion: string }> {
  const abiertos = new Map<string, boolean>();
  for (const f of new Set(fechasAsientos)) abiertos.set(f, await periodoAbiertoEn(companyId, f));
  let fechaAnulacion = '';
  if ([...abiertos.values()].some((v) => !v)) {
    fechaAnulacion = validarFecha(fecha);
    await comprobarFechaAbierta(companyId, fechaAnulacion);
  }
  // Deja creada la fila del mes de cada fecha que bloquearFechasDeAnulacion va a bloquear.
  for (const f of fechasQueTocaLaAnulacion(abiertos, fechaAnulacion)) await prepararBloqueoFecha(companyId, f);
  return { abiertos, fechaAnulacion };
}

/** Fechas en las que una anulacion toca el diario: la de cada asiento que pasa a REVERSED y la de los contraasientos. */
function fechasQueTocaLaAnulacion(abiertos: Map<string, boolean>, fechaAnulacion: string): string[] {
  const fechas = [...abiertos].filter(([, abierto]) => abierto).map(([f]) => f);
  if (fechaAnulacion) fechas.push(fechaAnulacion);
  return [...new Set(fechas)].sort();
}

/**
 * B9-2-02-R3: lo que decidio fechaAnulacionPara (fuera de la transaccion) se comprueba otra
 * vez DENTRO, con el ejercicio y el mes de cada fecha bloqueados. Si entretanto bloquearon el
 * mes o cerraron el ejercicio, no se anula nada (400) y al repetir ya sale por el otro camino
 * (contraasiento). Va lo primero de la transaccion, antes de bloquear nada mas.
 */
export async function bloquearFechasDeAnulacion(tx: TransaccionBD, companyId: string, abiertos: Map<string, boolean>, fechaAnulacion: string): Promise<void> {
  for (const f of fechasQueTocaLaAnulacion(abiertos, fechaAnulacion)) await bloquearYComprobarFechaAbierta(tx, companyId, f);
}

export interface Reversion {
  revertido: string | null;
  contraasiento: { id: string; numero: string } | null;
}

/** Tope del motivo de una anulacion (el mismo que el de la ruta del asiento manual). */
export const MAX_MOTIVO_ANULACION = 500;

/** Quien anula y por que (MC-07): obligatorio en toda anulacion de un asiento. */
export interface DatosAnulacion {
  userId: string;
  motivo: string;
}

/** Comprueba quien y el motivo de una anulacion; devuelve el motivo recortado. 400 si falta o es enorme. */
export function validarDatosAnulacion(d: { userId?: string | null; motivo?: string | null }): DatosAnulacion {
  const userId = String(d.userId ?? '').trim();
  const motivo = String(d.motivo ?? '').trim();
  if (!userId) throw badRequest('Falta quién anula el asiento.');
  if (!motivo) throw badRequest('Indica el motivo de la anulación.');
  if (motivo.length > MAX_MOTIVO_ANULACION) throw badRequest(`El motivo de la anulación no puede pasar de ${MAX_MOTIVO_ANULACION} caracteres.`);
  return { userId, motivo };
}

/**
 * Anula un asiento de pago: REVERSED si su periodo esta abierto; si no,
 * contraasiento (debe y haber cambiados) con la fecha de anulacion.
 *
 * MC-07: exige quien y el motivo (400 sin ellos). El cambio del original va
 * con una actualizacion condicionada al estado leido (y, con contraasiento, a
 * su updatedAt, que se adelanta como marca): dos anulaciones a la vez no hacen
 * dos REVERSED ni dos contraasientos; la segunda recibe 409. La entrada de
 * auditoria (quien, motivo, original y contraasiento) va en la misma
 * transaccion.
 */
export async function revertirAsiento(
  tx: TransaccionBD,
  companyId: string,
  asientoId: string,
  p: { abierto: boolean; fechaAnulacion: string; origen: string; invoiceType: string; invoiceId: string } & DatosAnulacion,
): Promise<Reversion> {
  const { userId, motivo } = validarDatosAnulacion(p);
  const original = await tx.journalEntry.findFirst({ where: { id: asientoId, companyId }, include: { lineas: true } });
  if (!original || original.estado === 'REVERSED') return { revertido: null, contraasiento: null };
  const enCarrera = () => conflict('El asiento se ha anulado o ha cambiado mientras tanto: vuelve a cargarlo.');
  let resultado: Reversion;
  if (p.abierto) {
    const { count } = await tx.journalEntry.updateMany({
      where: { id: original.id, companyId, estado: original.estado },
      data: { estado: 'REVERSED' },
    });
    if (count !== 1) throw enCarrera();
    resultado = { revertido: original.numeroAsiento, contraasiento: null };
  } else {
    // Con el periodo cerrado el original no cambia de estado: si ya tiene un
    // contraasiento vivo (referencia REV <numero>), una segunda anulacion
    // posterior (p. ej. en serie, con una sola conexion) seria un duplicado.
    const yaAnulado = await tx.journalEntryLine.findFirst({
      where: { companyId, referencia: `REV ${original.numeroAsiento}`, entry: { estado: { not: 'REVERSED' } } },
      select: { id: true },
    });
    if (yaAnulado) throw enCarrera();
    // Primero la marca (el original sigue en su estado): la segunda anulacion
    // espera al bloqueo de la fila y, al ver otro updatedAt, no cuenta nada.
    const { count } = await tx.journalEntry.updateMany({
      where: { id: original.id, companyId, estado: original.estado, updatedAt: original.updatedAt },
      data: { updatedAt: new Date(original.updatedAt.getTime() + 1) },
    });
    if (count !== 1) throw enCarrera();
    const contra = await crearAsientoConApuntes(companyId, {
      tx,
      fecha: p.fechaAnulacion,
      concepto: `Anulación ${original.descripcion} (${original.numeroAsiento})`.slice(0, 190),
      apuntes: original.lineas.map((l) => ({ subcuenta: l.accountCode, concepto: l.accountName, debe: Number(l.haber), haber: Number(l.debe) })),
      origen: p.origen,
      invoiceId: p.invoiceId,
      invoiceType: p.invoiceType,
      referencia: `REV ${original.numeroAsiento}`,
      exigirCuadre: true,
      permitirInactivas: true,
    });
    resultado = { revertido: null, contraasiento: { id: String(contra.asiento.idasiento), numero: String(contra.asiento.numero) } };
  }
  await soltarMovimientosDeAsiento(tx, companyId, original.id);
  await registrarAuditoriaEnTransaccion(tx, {
    userId,
    companyId,
    action: 'REVERTIR_ASIENTO',
    resourceType: 'JournalEntry',
    resourceId: original.id,
    meta: {
      motivo,
      original: { id: original.id, numero: original.numeroAsiento, estadoAnterior: original.estado },
      contraasiento: resultado.contraasiento,
      fechaAnulacion: resultado.contraasiento ? p.fechaAnulacion : null,
    },
  });
  return resultado;
}

// ---------------------------------------------------------------------------
// Trimestre del 111 de una fecha de pago, y si ya esta presentado o pagado
// ---------------------------------------------------------------------------

/** Trimestre del 111 al que va una fecha de pago (AAAA-MM-DD). */
export function trimestre111(fecha: string): { ejercicio: number; periodo: string } {
  return { ejercicio: Number(fecha.slice(0, 4)), periodo: `${Math.ceil(Number(fecha.slice(5, 7)) / 3)}T` };
}

export interface Estado111 {
  ejercicio: number;
  periodo: string;
  /** Presentado (ModeloImpuesto en estado 'presentado') o pagado (asiento del pago del 111). */
  cerrado: boolean;
  motivo: 'presentado' | 'pagado' | null;
}

export const textoTrimestre = (e: { ejercicio: number; periodo: string }) => `${e.periodo}/${e.ejercicio}`;
const mismoTrimestre = (a: { ejercicio: number; periodo: string }, b: { ejercicio: number; periodo: string }) => a.ejercicio === b.ejercicio && a.periodo === b.periodo;

/** Si el 111 de un trimestre ya esta presentado o pagado. */
export async function estado111(companyId: string, ejercicio: number, periodo: string): Promise<Estado111> {
  const presentado = await prisma.modeloImpuesto.findFirst({ where: { companyId, codigo: '111', ejercicio, periodo, estado: 'presentado' }, select: { id: true } });
  if (presentado) return { ejercicio, periodo, cerrado: true, motivo: 'presentado' };
  const pago = await pagoModelo111(companyId, ejercicio, periodo);
  return { ejercicio, periodo, cerrado: !!pago, motivo: pago ? 'pagado' : null };
}

/** Estado del 111 por fecha de pago, consultando una sola vez cada trimestre. */
export function consultor111(companyId: string): (fecha: string) => Promise<Estado111> {
  const cache = new Map<string, Promise<Estado111>>();
  return (fecha: string) => {
    const q = trimestre111(fecha);
    const k = textoTrimestre(q);
    if (!cache.has(k)) cache.set(k, estado111(companyId, q.ejercicio, q.periodo));
    return cache.get(k)!;
  };
}

// ---------------------------------------------------------------------------
// Pago de los liquidos
// ---------------------------------------------------------------------------

export interface OpcionesPagoNominas extends MedioPago {
  /** Nominas que se pagan (por defecto, todas las contabilizadas sin pagar del mes). */
  nominaIds?: string[];
  /** Pagar a la vez los embargos retenidos (465 de embargos). */
  incluirEmbargos?: boolean;
}

export interface ResultadoPagoNominas {
  ejercicio: number;
  mes: number;
  pagadas: number;
  nominaIds: string[];
  importe: number;
  embargos: number;
  fecha: string;
  cuentaTesoreria: string;
  asiento: { id: string; numero: string };
  movimientoId: string | null;
  avisos: string[];
}

/**
 * D37: quien paga. Con `userId`, el rastro del pago se escribe DENTRO de su transaccion: si no se
 * puede grabar, el pago no queda hecho. Sin el (llamadas internas), no hay fila.
 */
export interface ActorPago {
  userId?: string;
}

const refPagoNominas = (asientoId: string) => `nominas-pago:${asientoId}`;

/**
 * Paga los liquidos de las nominas contabilizadas de un mes (todas o las
 * indicadas): un asiento con la 465 de cada trabajador al debe y la cuenta de
 * tesoreria al haber. Las nominas pasan a PAGADA con la fecha del pago.
 */
export async function pagarNominas(
  companyId: string,
  ejercicio: number,
  mes: number,
  opciones: OpcionesPagoNominas = {},
  actor?: ActorPago,
): Promise<ResultadoPagoNominas> {
  const ids = opciones.nominaIds?.length ? [...new Set(opciones.nominaIds)] : undefined;
  const nominas = await prisma.nomina.findMany({
    where: { companyId, ejercicio, mes, ...(ids ? { id: { in: ids } } : {}) },
    include: { empleado: true },
    orderBy: { createdAt: 'asc' },
  });
  if (ids) {
    if (nominas.length !== ids.length) throw badRequest(`Hay ${ids.length - nominas.length} nómina(s) que no son de ${periodoTexto(ejercicio, mes)} en esta empresa.`);
    const pagadas = nominas.filter((n) => n.estado === 'PAGADA');
    if (pagadas.length) throw conflict(`${pagadas.length} de las nóminas indicadas ya están pagadas (${pagadas.map((n) => nombreCompleto(n.empleado)).slice(0, 3).join(', ')}).`);
    const sinContabilizar = nominas.filter((n) => n.estado !== 'CONTABILIZADA');
    if (sinContabilizar.length) throw conflict(`${sinContabilizar.length} de las nóminas indicadas no están contabilizadas: contabilízalas antes de pagarlas.`);
  }
  const aPagar = nominas.filter((n) => n.estado === 'CONTABILIZADA');
  if (!aPagar.length) {
    throw conflict(
      nominas.some((n) => n.estado === 'PAGADA')
        ? `Las nóminas de ${periodoTexto(ejercicio, mes)} ya están pagadas.`
        : `No hay nóminas contabilizadas sin pagar en ${periodoTexto(ejercicio, mes)}: contabilízalas antes.`,
    );
  }
  const sinSubcuenta = aPagar.filter((n) => !n.empleado.subcuenta465);
  if (sinSubcuenta.length) throw conflict(`${nombreCompleto(sinSubcuenta[0].empleado)} no tiene subcuenta 465: anula y vuelve a contabilizar su nómina.`);

  const { cuentas } = await cuentasNominasEmpresa(companyId);
  // Una linea por subcuenta 465 (un trabajador con dos recibos en el mes, una sola
  // linea). Sin el nombre del trabajador: el diario lo ve quien tiene contabilidad:read.
  const porSubcuenta = new Map<string, number>();
  for (const n of aPagar) {
    const sub = n.empleado.subcuenta465!;
    porSubcuenta.set(sub, (porSubcuenta.get(sub) ?? 0) + aCentimos(Number(n.liquido)));
  }
  const embargos = opciones.incluirEmbargos ? aPagar.reduce((a, n) => a + aCentimos(Number(n.embargos)), 0) : 0;
  const liquidos = [...porSubcuenta.values()].reduce((a, v) => a + v, 0);
  const total = liquidos + embargos;
  if (total <= 0) throw badRequest('Las nóminas seleccionadas no tienen líquido que pagar.');

  const t = await resolverMedioPago(companyId, opciones, cuentas);
  comprobarImporteMovimiento(t, total, `el líquido de las nóminas${embargos ? ' más los embargos' : ''}`);
  await comprobarFechaAbierta(companyId, t.fecha);
  await prepararBloqueoFecha(companyId, t.fecha);
  const avisos: string[] = [];
  if (t.fecha < `${ejercicio}-${mm(mes)}-01`) avisos.push('La fecha de pago es anterior al mes de la nómina (¿un anticipo?).');

  // Trimestre del 111: la fecha de pago pasa a ser la del pago, salvo que la saque
  // de un 111 ya presentado o pagado (se mantiene) o la meta en uno (409).
  const estadoDe = consultor111(companyId);
  const qNuevo = await estadoDe(t.fecha);
  const mueven = new Set<string>();
  const mantenidas = new Map<string, { q: Estado111; nominas: number }>();
  const cambianDeTrimestre = new Set<string>();
  for (const n of aPagar) {
    const qViejo = await estadoDe(n.fechaPago);
    if (mismoTrimestre(qViejo, qNuevo)) {
      mueven.add(n.id);
      continue;
    }
    if (qViejo.cerrado) {
      const k = textoTrimestre(qViejo);
      mantenidas.set(k, { q: qViejo, nominas: (mantenidas.get(k)?.nominas ?? 0) + 1 });
      continue;
    }
    if (qNuevo.cerrado) {
      throw conflict(
        `El 111 del ${textoTrimestre(qNuevo)} ya está ${qNuevo.motivo}: con un pago de esa fecha, el IRPF de ${nombreCompleto(n.empleado)} (en el 111 del ${textoTrimestre(qViejo)}) ` +
          `pasaría a un 111 ya ${qNuevo.motivo}. Pon la fecha real del pago; si es esa, marca antes el 111 como no presentado (o anula su pago) y presenta una complementaria.`,
      );
    }
    mueven.add(n.id);
    cambianDeTrimestre.add(textoTrimestre(qViejo));
  }
  for (const { q, nominas } of mantenidas.values()) {
    avisos.push(
      `El 111 del ${textoTrimestre(q)} ya está ${q.motivo} con ${nominas === 1 ? 'una de estas nóminas' : `${nominas} de estas nóminas`}: se mantiene su fecha de pago para no declarar dos veces su IRPF. ` +
        `Si el pago real cae en otro trimestre, corrige el 111 del ${textoTrimestre(q)} con una complementaria.`,
    );
  }
  if (cambianDeTrimestre.size) {
    avisos.push(`Se paga en el ${textoTrimestre(qNuevo)}: el IRPF de estas nóminas pasa del 111 del ${[...cambianDeTrimestre].join(', ')} al de ese trimestre (fecha de pago).`);
  }
  if (t.bankAccountId === null) await prepararPlanEmpresa(companyId);

  const apuntes = [...porSubcuenta]
    .filter(([, centimos]) => centimos > 0)
    .map(([subcuenta, centimos]) => ({ subcuenta, concepto: conceptoSubcuenta465(subcuenta), debe: euros(centimos), haber: 0 }));
  if (embargos) apuntes.push({ subcuenta: cuentas.embargos, concepto: NOMBRES_CUENTAS.embargos, debe: euros(embargos), haber: 0 });
  apuntes.push({ subcuenta: t.cuenta, concepto: t.nombre, debe: 0, haber: euros(total) });
  const concepto =
    porSubcuenta.size === 1
      ? `Pago nómina ${periodoTexto(ejercicio, mes)} - ${etiquetaTrabajador(aPagar[0].empleado.subcuenta465!)}`
      : `Pago nóminas ${periodoTexto(ejercicio, mes)} (${porSubcuenta.size} trabajadores)`;
  // Fecha de pago anterior de cada nomina (se restaura al anular el pago).
  const grupos = new Map<string, { anterior: string; mueve: boolean; ids: string[] }>();
  for (const n of aPagar) {
    const mueve = mueven.has(n.id);
    const k = `${n.fechaPago}|${mueve}`;
    const g = grupos.get(k) ?? { anterior: n.fechaPago, mueve, ids: [] };
    g.ids.push(n.id);
    grupos.set(k, g);
  }

  return conReintento(() =>
    prisma.$transaction(async (tx) => {
      // B9-2-02-R3: la fecha se comprobo arriba, fuera de la transaccion. Otra vez aqui, con el
      // ejercicio y el mes bloqueados: si los cerraron o bloquearon entretanto, no se graba.
      await bloquearYComprobarFechaAbierta(tx, companyId, t.fecha);
      const idsPago = aPagar.map((n) => n.id);
      // Primero el estado: si otro proceso paga lo mismo a la vez, uno de los dos para aqui.
      const marcadas = await tx.nomina.updateMany({
        where: { id: { in: idsPago }, estado: 'CONTABILIZADA' },
        data: { estado: 'PAGADA', cuentaPago: t.cuenta },
      });
      if (marcadas.count !== idsPago.length) throw conflict('Alguna nómina ha cambiado de estado mientras tanto: vuelve a cargar el mes.');
      for (const g of grupos.values()) {
        await tx.nomina.updateMany({ where: { id: { in: g.ids } }, data: { fechaPagoAnterior: g.anterior, ...(g.mueve ? { fechaPago: t.fecha } : {}) } });
      }
      // La caja o la subcuenta del banco, en el plan (el asiento solo admite cuentas del plan).
      await asegurarCuentas(tx, companyId, [{ codigo: t.cuenta, nombre: t.bankAccountId === null ? NOMBRES_CUENTAS.caja : t.nombre }]);
      const creado = await crearAsientoConApuntes(companyId, {
        tx,
        fecha: t.fecha,
        concepto,
        apuntes,
        origen: 'NOMINA_PAGO',
        invoiceId: `${ejercicio}-${mm(mes)}`,
        invoiceType: 'NOMINA_PAGO',
        referencia: `PAGO NOM ${periodoTexto(ejercicio, mes)}`,
        exigirCuadre: true,
      });
      const asientoId = String(creado.asiento.idasiento);
      await tx.nomina.updateMany({ where: { id: { in: idsPago } }, data: { asientoPagoId: asientoId } });
      await conciliarMovimiento(tx, companyId, t, refPagoNominas(asientoId));
      if (actor?.userId) {
        await registrarAuditoriaEnTransaccion(tx, {
          userId: actor.userId,
          companyId,
          action: 'PAGAR_NOMINAS',
          resourceType: 'NOMINA',
          resourceId: `${ejercicio}-${mm(mes)}`,
          meta: { asiento: String(creado.asiento.numero), importe: euros(total), nominas: idsPago.length, movimientoId: t.movimiento?.id ?? null },
        });
      }
      return {
        ejercicio,
        mes,
        pagadas: idsPago.length,
        nominaIds: idsPago,
        importe: euros(total),
        embargos: euros(embargos),
        fecha: t.fecha,
        cuentaTesoreria: t.cuenta,
        asiento: { id: asientoId, numero: String(creado.asiento.numero) },
        movimientoId: t.movimiento?.id ?? null,
        avisos,
      };
    }, OPCIONES_TX),
  );
}

export interface ResultadoAnulacionPago {
  ejercicio: number;
  mes: number;
  nominas: number;
  nominaIds: string[];
  /** Nominas que no se indicaron pero iban en el mismo pago (un pago se anula entero). */
  arrastradas: number;
  asientosRevertidos: string[];
  contraasientos: Array<{ id: string; numero: string }>;
  movimientosDesconciliados: number;
  avisos: string[];
}

/**
 * Anula el pago de las nominas pagadas de un mes (o de las indicadas). Un pago
 * se anula entero: si incluia otras nominas, tambien vuelven a CONTABILIZADA.
 * Su fecha de pago vuelve a la que tenian antes del pago (la del pago anulado
 * ya no es real), salvo que eso las mueva de un 111 presentado o pagado.
 */
export async function anularPagoNominas(
  companyId: string,
  ejercicio: number,
  mes: number,
  opciones: { nominaIds?: string[]; fecha?: string; userId?: string; motivo?: string | null } = {},
): Promise<ResultadoAnulacionPago> {
  const ids = opciones.nominaIds?.length ? [...new Set(opciones.nominaIds)] : undefined;
  const seleccion = await prisma.nomina.findMany({
    where: { companyId, ejercicio, mes, ...(ids ? { id: { in: ids } } : {}) },
    select: { id: true, estado: true, asientoPagoId: true },
  });
  if (ids && seleccion.length !== ids.length) throw badRequest(`Alguna de las nóminas indicadas no es de ${periodoTexto(ejercicio, mes)} en esta empresa.`);
  const pagadas = seleccion.filter((n) => n.estado === 'PAGADA');
  if (ids && pagadas.length !== ids.length) throw conflict(`${ids.length - pagadas.length} de las nóminas indicadas no están pagadas.`);
  if (!pagadas.length) throw conflict(`No hay nóminas pagadas en ${periodoTexto(ejercicio, mes)}.`);

  const asientoIds = [...new Set(pagadas.map((n) => n.asientoPagoId).filter((x): x is string => !!x))];
  const afectadas = await prisma.nomina.findMany({
    where: { companyId, estado: 'PAGADA', OR: [{ id: { in: pagadas.map((n) => n.id) } }, ...(asientoIds.length ? [{ asientoPagoId: { in: asientoIds } }] : [])] },
    select: { id: true, fechaPago: true, fechaPagoAnterior: true, fechaDevengo: true },
  });
  const originales = asientoIds.length ? await prisma.journalEntry.findMany({ where: { companyId, id: { in: asientoIds } }, select: { id: true, fecha: true } }) : [];
  const fechaDe = new Map(originales.map((a) => [a.id, a.fecha.toISOString().slice(0, 10)]));
  const { abiertos, fechaAnulacion } = await fechaAnulacionPara(companyId, [...fechaDe.values()], opciones.fecha);

  // Fecha de pago a la que vuelve cada nomina: la de antes del pago (o, si no se
  // guardo, la de devengo), si no cruza un 111 ya presentado o pagado.
  const estadoDe = consultor111(companyId);
  const restaurar = new Map<string, string[]>();
  const mantenidas = new Map<string, { q: Estado111; nominas: number }>();
  for (const n of afectadas) {
    const anterior = n.fechaPagoAnterior ?? n.fechaDevengo;
    if (anterior === n.fechaPago) continue;
    const [qActual, qAnterior] = await Promise.all([estadoDe(n.fechaPago), estadoDe(anterior)]);
    if (!mismoTrimestre(qActual, qAnterior)) {
      const cerrado = qActual.cerrado ? qActual : qAnterior.cerrado ? qAnterior : null;
      if (cerrado) {
        const k = textoTrimestre(cerrado);
        mantenidas.set(k, { q: cerrado, nominas: (mantenidas.get(k)?.nominas ?? 0) + 1 });
        continue;
      }
    }
    restaurar.set(anterior, [...(restaurar.get(anterior) ?? []), n.id]);
  }
  const avisos = [...mantenidas.values()].map(
    ({ q, nominas }) =>
      `El 111 del ${textoTrimestre(q)} ya está ${q.motivo}: ${nominas === 1 ? 'una nómina conserva' : `${nominas} nóminas conservan`} la fecha de pago del pago anulado para no cambiar ese 111. ` +
      'Al registrar el pago bueno, revisa en qué trimestre declaras su IRPF.',
  );

  return conReintento(() =>
    prisma.$transaction(async (tx) => {
      await bloquearFechasDeAnulacion(tx, companyId, abiertos, fechaAnulacion);
      const asientosRevertidos: string[] = [];
      const contraasientos: Array<{ id: string; numero: string }> = [];
      let movimientos = 0;
      for (const id of asientoIds) {
        const r = await revertirAsiento(tx, companyId, id, {
          abierto: abiertos.get(fechaDe.get(id) ?? '') ?? true,
          fechaAnulacion,
          origen: 'NOMINA_PAGO',
          invoiceType: 'NOMINA_PAGO',
          invoiceId: `${ejercicio}-${mm(mes)}`,
          userId: opciones.userId ?? 'SYSTEM',
          motivo: opciones.motivo?.trim() || `Anulación del pago de las nóminas de ${periodoTexto(ejercicio, mes)}`,
        });
        if (r.revertido) asientosRevertidos.push(r.revertido);
        if (r.contraasiento) contraasientos.push(r.contraasiento);
        movimientos += await desconciliarMovimiento(tx, companyId, refPagoNominas(id));
      }
      const idsAfectadas = afectadas.map((n) => n.id);
      const r = await tx.nomina.updateMany({
        where: { id: { in: idsAfectadas }, estado: 'PAGADA' },
        data: { estado: 'CONTABILIZADA', asientoPagoId: null, cuentaPago: null, fechaPagoAnterior: null },
      });
      if (r.count !== idsAfectadas.length) throw conflict('Alguna nómina ha cambiado de estado mientras tanto: vuelve a cargar el mes.');
      for (const [fecha, ids] of restaurar) await tx.nomina.updateMany({ where: { id: { in: ids } }, data: { fechaPago: fecha } });
      if (opciones.userId) {
        await registrarAuditoriaEnTransaccion(tx, {
          userId: opciones.userId,
          companyId,
          action: 'ANULAR_PAGO_NOMINAS',
          resourceType: 'NOMINA',
          resourceId: `${ejercicio}-${mm(mes)}`,
          meta: { motivo: opciones.motivo ?? null, nominas: idsAfectadas.length, revertidos: asientosRevertidos, contraasientos: contraasientos.map((c) => c.numero) },
        });
      }
      return {
        ejercicio,
        mes,
        nominas: idsAfectadas.length,
        nominaIds: idsAfectadas,
        arrastradas: idsAfectadas.length - pagadas.length,
        asientosRevertidos,
        contraasientos,
        movimientosDesconciliados: movimientos,
        avisos,
      };
    }, OPCIONES_TX),
  );
}

// ---------------------------------------------------------------------------
// Pago del 111 (IRPF trimestral)
// ---------------------------------------------------------------------------

const TIPO_PAGO_111 = 'MODELO_111';
const TIPO_PAGO_111_ANULADO = 'MODELO_111_ANULADO';

/**
 * Subcuenta donde estan las retenciones de profesionales: la 4751 (distinta de
 * la de trabajo) mas usada al haber en los asientos de la empresa; si no hay,
 * la de las reglas contables (475100).
 */
export async function cuentaRetencionesProfesionales(companyId: string, irpfTrabajo: string): Promise<string> {
  const lineas = await prisma.journalEntryLine.findMany({
    where: { companyId, accountCode: { startsWith: '4751', not: irpfTrabajo }, haber: { gt: 0 }, entry: { estado: { not: 'REVERSED' } } },
    select: { accountCode: true },
    take: 5000,
  });
  const veces = new Map<string, number>();
  for (const l of lineas) veces.set(l.accountCode, (veces.get(l.accountCode) ?? 0) + 1);
  const masUsada = [...veces].sort((a, b) => b[1] - a[1])[0]?.[0];
  return masUsada ?? (await obtenerReglas(companyId)).cuentaRetencionesProfesionales ?? '475100';
}

/** Asiento del pago del 111 de un periodo, si esta pagado. */
export async function pagoModelo111(companyId: string, ejercicio: number, periodo: string) {
  return prisma.journalEntry.findFirst({
    where: { companyId, invoiceType: TIPO_PAGO_111, invoiceId: `${ejercicio}-${periodo}`, estado: { not: 'REVERSED' } },
    select: { id: true, numeroAsiento: true, fecha: true },
  });
}

export interface ImportePago111 {
  /** De donde sale el importe: el 111 presentado, el editado a mano en Impuestos o el calculo. */
  fuente: 'presentado' | 'editado' | 'calculado';
  /** Retenciones e ingresos a cuenta de las nominas por trabajador (4751 de trabajo). */
  trabajoNominas: number;
  /** IRPF de los meses que solo tienen el resumen antiguo (se abono en otra 4751). */
  trabajoResumenAntiguo: number;
  /** Retenciones de profesionales (4751 de profesionales). */
  profesionales: number;
  total: number;
  /** Nominas con pago en el periodo aun en borrador: su IRPF no esta en la 4751. */
  borradores: number;
  avisos: string[];
}

/**
 * Lo que se paga del 111 de un periodo: las casillas del 111 presentado o
 * editado a mano en Impuestos (lo que se ingresa es lo declarado) y, si no, el
 * calculo. El trabajo se reparte entre la 4751 de las nominas y la del IRPF del
 * resumen antiguo (que nunca paso por la 4751 de trabajo).
 */
export async function importePago111(companyId: string, periodo: ReturnType<typeof periodoFiscal>): Promise<ImportePago111> {
  const d = await calcularModelo111(companyId, periodo);
  const c = (v: unknown) => aCentimos(Number(v ?? 0) || 0);
  const modelo = await prisma.modeloImpuesto.findUnique({
    where: { companyId_codigo_ejercicio_periodo: { companyId, codigo: '111', ejercicio: periodo.ejercicio, periodo: periodo.periodo } },
  });
  const guardadas = (modelo?.casillas ?? null) as Record<string, unknown> | null;
  const usaGuardadas = !!guardadas && '03_retenciones_trabajo' in guardadas && (modelo!.estado === 'presentado' || modelo!.origen === 'manual-mixto');
  const avisos = [...(d.avisos ?? [])];
  let trabajo: number;
  let profesionales: number;
  let fuente: ImportePago111['fuente'] = 'calculado';
  if (usaGuardadas) {
    fuente = modelo!.estado === 'presentado' ? 'presentado' : 'editado';
    trabajo = c(guardadas!['03_retenciones_trabajo']) + c(guardadas!['06_ingresos_a_cuenta']);
    profesionales = c(guardadas!['09_retenciones_actividades']);
    const calculado = c(d.retencionesTrabajo) + c(d.ingresosACuentaEspecie) + c(d.retencionesActividades);
    if (calculado !== trabajo + profesionales) {
      avisos.push(
        `Se paga lo ${fuente === 'presentado' ? 'presentado' : 'editado a mano en Impuestos'} (${fmtEuros(euros(trabajo + profesionales))}); ` +
          `con las nóminas y facturas de hoy saldría ${fmtEuros(euros(calculado))}. Si han cambiado después de presentarlo, hace falta una complementaria.`,
      );
    }
  } else {
    trabajo = c(d.retencionesTrabajo) + c(d.ingresosACuentaEspecie);
    profesionales = c(d.retencionesActividades);
  }
  const resumen = Math.min(c(d.resumenAntiguo?.irpf), trabajo);
  return {
    fuente,
    trabajoNominas: euros(trabajo - resumen),
    trabajoResumenAntiguo: euros(resumen),
    profesionales: euros(profesionales),
    total: euros(trabajo + profesionales),
    borradores: d.borradores ?? 0,
    avisos,
  };
}

/**
 * Paga el 111 de un periodo (lo presentado o, si no, lo calculado): Debe 4751
 * de trabajo (retenciones e ingresos a cuenta de las nominas), la 4751 del
 * resumen antiguo y la de profesionales / Haber 572 o 570. No se paga con
 * nominas del periodo en borrador: su IRPF aun no esta en la 4751.
 */
export async function pagarModelo111(
  companyId: string,
  ejercicio: number,
  periodoTxt: string,
  opciones: MedioPago & { cuentaProfesionales?: string; cuentaResumenAntiguo?: string } = {},
  actor?: ActorPago,
) {
  const periodo = periodoFiscal(ejercicio, periodoTxt);
  // Una empresa no establecida en Espana no presenta el 111 (como en Impuestos).
  if (!(await esEmpresaEspanolaFiscal(companyId))) throw badRequest(MENSAJE_SIN_MODELOS);
  const ya = await pagoModelo111(companyId, ejercicio, periodo.periodo);
  if (ya) throw conflict(`El 111 de ${periodo.periodo}/${ejercicio} ya está pagado (asiento ${ya.numeroAsiento}).`);
  const imp = await importePago111(companyId, periodo);
  if (imp.borradores) {
    throw conflict(
      `Hay ${imp.borradores} nómina(s) con pago en el ${periodo.periodo}/${ejercicio} en borrador: contabilízalas antes de pagar el 111 (su IRPF aún no está en la 4751).`,
    );
  }
  const trabajo = aCentimos(imp.trabajoNominas);
  const resumen = aCentimos(imp.trabajoResumenAntiguo);
  const profesionales = aCentimos(imp.profesionales);
  const total = trabajo + resumen + profesionales;
  if (total <= 0) throw badRequest(`El 111 de ${periodo.periodo}/${ejercicio} sale a cero: no hay nada que pagar.`);

  const { cuentas } = await cuentasNominasEmpresa(companyId);
  const generica = profesionales || resumen ? await cuentaRetencionesProfesionales(companyId, cuentas.irpfTrabajo) : '';
  const cuentaProf = opciones.cuentaProfesionales?.trim() || (profesionales ? generica : '');
  const cuentaResumen = opciones.cuentaResumenAntiguo?.trim() || (resumen ? generica : '');
  if (profesionales && !/^4751\d{0,6}$/.test(cuentaProf)) throw badRequest('La cuenta de las retenciones de profesionales tiene que ser una 4751.');
  if (resumen && !/^4751\d{0,6}$/.test(cuentaResumen)) throw badRequest('La cuenta del IRPF del resumen antiguo de nóminas tiene que ser una 4751.');
  const t = await resolverMedioPago(companyId, opciones, cuentas);
  comprobarImporteMovimiento(t, total, `el ${imp.fuente === 'calculado' ? 'resultado' : 'importe presentado'} del 111`);
  await comprobarFechaAbierta(companyId, t.fecha);
  await prepararBloqueoFecha(companyId, t.fecha);
  await prepararPlanEmpresa(companyId);

  // Una linea por cuenta (la del resumen antiguo puede ser la misma que la de profesionales).
  const debePor = new Map<string, { concepto: string; centimos: number }>();
  const sumar = (cuenta: string, concepto: string, centimos: number) => {
    if (!centimos) return;
    const v = debePor.get(cuenta) ?? { concepto, centimos: 0 };
    v.centimos += centimos;
    debePor.set(cuenta, v);
  };
  sumar(cuentas.irpfTrabajo, NOMBRES_CUENTAS.irpfTrabajo, trabajo);
  sumar(cuentaResumen, 'HP acreedora por retenciones (nóminas del resumen antiguo)', resumen);
  sumar(cuentaProf, 'HP acreedora por retenciones de profesionales', profesionales);
  const apuntes: Array<{ subcuenta: string; concepto: string; debe: number; haber: number }> = [...debePor].map(([subcuenta, v]) => ({
    subcuenta,
    concepto: v.concepto,
    debe: euros(v.centimos),
    haber: 0,
  }));
  apuntes.push({ subcuenta: t.cuenta, concepto: t.nombre, debe: 0, haber: euros(total) });

  return conReintento(() =>
    prisma.$transaction(async (tx) => {
      // B9-2-02-R3: la fecha se comprobo arriba, fuera de la transaccion. Otra vez aqui, con el
      // ejercicio y el mes bloqueados: si los cerraron o bloquearon entretanto, no se graba.
      await bloquearYComprobarFechaAbierta(tx, companyId, t.fecha);
      const otro = await tx.journalEntry.findFirst({
        where: { companyId, invoiceType: TIPO_PAGO_111, invoiceId: `${ejercicio}-${periodo.periodo}`, estado: { not: 'REVERSED' } },
        select: { numeroAsiento: true },
      });
      if (otro) throw conflict(`El 111 de ${periodo.periodo}/${ejercicio} ya está pagado (asiento ${otro.numeroAsiento}).`);
      await asegurarCuentas(tx, companyId, [
        ...(trabajo ? [{ codigo: cuentas.irpfTrabajo, nombre: NOMBRES_CUENTAS.irpfTrabajo }] : []),
        ...[...debePor].filter(([codigo]) => codigo !== cuentas.irpfTrabajo).map(([codigo, v]) => ({ codigo, nombre: v.concepto })),
        { codigo: t.cuenta, nombre: t.bankAccountId === null ? NOMBRES_CUENTAS.caja : t.nombre },
      ]);
      const creado = await crearAsientoConApuntes(companyId, {
        tx,
        fecha: t.fecha,
        concepto: `Pago modelo 111 ${periodo.periodo}/${ejercicio}`,
        apuntes,
        origen: 'TESORERIA',
        invoiceId: `${ejercicio}-${periodo.periodo}`,
        invoiceType: TIPO_PAGO_111,
        referencia: `111 ${periodo.periodo}/${ejercicio}`,
        exigirCuadre: true,
      });
      const asientoId = String(creado.asiento.idasiento);
      await conciliarMovimiento(tx, companyId, t, `modelo111-pago:${asientoId}`);
      if (actor?.userId) {
        await registrarAuditoriaEnTransaccion(tx, {
          userId: actor.userId,
          companyId,
          action: 'PAGAR_MODELO_111',
          resourceType: 'NOMINA',
          resourceId: `${ejercicio}-${periodo.periodo}`,
          meta: { asiento: String(creado.asiento.numero), importe: euros(total) },
        });
      }
      return {
        ejercicio,
        periodo: periodo.periodo,
        importe: euros(total),
        fuente: imp.fuente,
        trabajo: euros(trabajo + resumen),
        trabajoResumenAntiguo: euros(resumen),
        profesionales: euros(profesionales),
        cuentaProfesionales: profesionales ? cuentaProf : null,
        cuentaResumenAntiguo: resumen ? cuentaResumen : null,
        fecha: t.fecha,
        cuentaTesoreria: t.cuenta,
        asiento: { id: asientoId, numero: String(creado.asiento.numero) },
        movimientoId: t.movimiento?.id ?? null,
        avisos: imp.avisos,
      };
    }, OPCIONES_TX),
  );
}

/** Anula el pago del 111 de un periodo (REVERSED o contraasiento). */
export async function anularPagoModelo111(
  companyId: string,
  ejercicio: number,
  periodoTxt: string,
  opciones: { fecha?: string; userId?: string; motivo?: string | null } = {},
) {
  const periodo = periodoFiscal(ejercicio, periodoTxt);
  const pago = await pagoModelo111(companyId, ejercicio, periodo.periodo);
  if (!pago) throw conflict(`El 111 de ${periodo.periodo}/${ejercicio} no está pagado.`);
  const fechaAsiento = pago.fecha.toISOString().slice(0, 10);
  const { abiertos, fechaAnulacion } = await fechaAnulacionPara(companyId, [fechaAsiento], opciones.fecha);
  return conReintento(() =>
    prisma.$transaction(async (tx) => {
      await bloquearFechasDeAnulacion(tx, companyId, abiertos, fechaAnulacion);
      const r = await revertirAsiento(tx, companyId, pago.id, {
        abierto: abiertos.get(fechaAsiento) ?? true,
        fechaAnulacion,
        origen: 'TESORERIA',
        invoiceType: TIPO_PAGO_111_ANULADO,
        invoiceId: `${ejercicio}-${periodo.periodo}`,
        userId: opciones.userId ?? 'SYSTEM',
        motivo: opciones.motivo?.trim() || `Anulación del pago del 111 de ${periodo.periodo}/${ejercicio}`,
      });
      // Con contraasiento el original sigue POSTED: deja de contar como pago del periodo.
      if (r.contraasiento) await tx.journalEntry.update({ where: { id: pago.id }, data: { invoiceType: TIPO_PAGO_111_ANULADO } });
      const movimientos = await desconciliarMovimiento(tx, companyId, `modelo111-pago:${pago.id}`);
      if (opciones.userId) {
        await registrarAuditoriaEnTransaccion(tx, {
          userId: opciones.userId,
          companyId,
          action: 'ANULAR_PAGO_MODELO_111',
          resourceType: 'NOMINA',
          resourceId: `${ejercicio}-${periodo.periodo}`,
          meta: { motivo: opciones.motivo ?? null, revertido: r.revertido, contraasiento: r.contraasiento?.numero ?? null },
        });
      }
      return { ejercicio, periodo: periodo.periodo, asientoRevertido: r.revertido, contraasiento: r.contraasiento, movimientosDesconciliados: movimientos };
    }, OPCIONES_TX),
  );
}
