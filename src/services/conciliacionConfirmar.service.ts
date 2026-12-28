import { obtenerMovimiento, listarCuentasBancarias } from './bancos.service';
import { registrarCobroFactura, type ResumenCobros, type TipoDocumento } from './cobrosPagos.service';
import { crearAsientoConApuntes } from './asientos.service';
import { EstadoCobro, EstadoCobroFactura } from '../domain/cobros.model';
import { TEXTO_SUSTITUIDO } from '../domain/asientosCierre';
import { badRequest, conflict, notFound } from '../utils/http-errors';
import { bloquearYComprobarFechaAbierta, comprobarFechaAbierta, prepararBloqueoFecha } from './periodos.service';
import { exigirSubcuentaDeBanco, nombreSubcuentaBanco } from './subcuentaBanco.service';
import { prisma } from '../config/database';
import { conReintento, fechaAnulacionPara, OPCIONES_TX, revertirAsiento, type Reversion } from './nominas/tesoreria';
import { asegurarCuentas } from './nominas/plan';
import { registrarAuditoriaEnTransaccion } from './auditoria.service';
import { perfilEmpresa } from './perfilEmpresa.service';
import { esCuentaDeSueldos, idsMovimientosDeNomina, TEXTO_PAGO_NOMINAS } from './movimientosNomina';

/** invoiceType del asiento de una conciliacion contra cuenta (invoiceId = id del movimiento). */
export const TIPO_CONCILIACION_CUENTA = 'CONCILIACION_CUENTA';
/** Y el de esa conciliacion ya deshecha (el original con contraasiento, y el contraasiento). */
const TIPO_CONCILIACION_CUENTA_ANULADA = 'CONCILIACION_CUENTA_ANULADA';

const round2 = (n: number): number => Math.round((n + Number.EPSILON) * 100) / 100;

/**
 * El dinero va en el sentido de la factura: una entrada cobra una venta (o es la
 * devolucion de un abono de proveedor); una salida paga un gasto (o devuelve un
 * abono a un cliente). Sin esto, un cargo del banco se apuntaria como un cobro.
 */
async function comprobarSentido(companyId: string, tipo: TipoDocumento, facturaId: string, importe: number): Promise<void> {
  const consulta = { where: { id: facturaId, companyId }, select: { totalFactura: true } };
  const f = tipo === 'INGRESO' ? await prisma.incomeInvoice.findFirst(consulta) : await prisma.expenseInvoice.findFirst(consulta);
  if (!f) throw notFound('Factura no encontrada.');
  const esAbono = Number(f.totalFactura) < 0;
  const entra = (tipo === 'INGRESO') !== esAbono;
  if (entra === importe > 0) return;
  const que = tipo === 'INGRESO' ? (esAbono ? 'un abono a un cliente se devuelve' : 'una factura de venta se cobra') : esAbono ? 'un abono de un proveedor se cobra' : 'una factura de gasto se paga';
  throw badRequest(`El movimiento es ${importe > 0 ? 'una entrada' : 'una salida'} de dinero y ${que} con ${entra ? 'una entrada' : 'una salida'}.`);
}

/** El importe de un movimiento en otra moneda no es el que se aplica a la factura. */
async function comprobarMonedaCuenta(companyId: string, cuentaBancariaId: string): Promise<void> {
  const [cuenta, { monedaCuenta }] = await Promise.all([
    prisma.bankAccount.findFirst({ where: { id: cuentaBancariaId, companyId }, select: { moneda: true } }),
    perfilEmpresa(companyId),
  ]);
  if (cuenta?.moneda && cuenta.moneda !== monedaCuenta) {
    throw badRequest(`Esta cuenta del banco está en ${cuenta.moneda}: registra el cobro o el pago desde la factura, con su cambio, y después casa el movimiento con ese asiento.`);
  }
}

/** Estado de cobro (pendiente, parcial, cobrada, vencida) a partir del resumen de cobros. */
function estadoDeResumen(r: ResumenCobros): EstadoCobroFactura {
  const activos = r.cobros.filter((c) => c.estado === 'ACTIVO');
  const estadoCobro: EstadoCobro =
    r.estado === 'PAID' ? 'cobrada' : r.estado === 'OVERDUE' ? 'vencida' : r.importeCobrado > 0 ? 'parcial' : 'pendiente';
  return {
    estadoCobro,
    importeCobrado: r.importeCobrado,
    importePendiente: r.importePendiente,
    ...(activos.length ? { fechaUltimoCobro: activos[activos.length - 1].fecha } : {}),
  };
}

/**
 * Confirma la conciliacion de un movimiento bancario CON UNA FACTURA, de venta
 * o de gasto: registra el cobro (o el pago) por la misma via que la pantalla de
 * cobros (cobrosPagos.registrarCobroFactura: InvoicePayment + asiento 572 contra
 * la subcuenta del tercero que uso la factura) con la cuenta bancaria y la fecha
 * del movimiento, y lo marca conciliado con ese cobro (`cobro:<id>`). Las dos
 * cosas en la misma transaccion: dos conciliaciones a la vez no cobran dos veces.
 */
export async function conciliarMovimientoConFactura(
  companyId: string,
  movimientoId: string,
  facturaId: string,
  tipo: TipoDocumento = 'INGRESO',
  userId?: string,
): Promise<{ estado: EstadoCobroFactura; movimientoConciliado: boolean; cobroId: string }> {
  const mov = await obtenerMovimiento(companyId, movimientoId);
  // B7-C2-04: 409 y no 400, como al enlazar con un asiento: la peticion esta bien, es que ya esta hecho.
  if (mov.conciliado) throw conflict('El movimiento ya está conciliado.');
  if (!mov.importe) throw badRequest('El movimiento es de 0 €: no cobra ni paga ninguna factura.');
  // El cobro se apunta con la fecha del movimiento: ni en un mes bloqueado ni en un ejercicio cerrado.
  await comprobarFechaAbierta(companyId, mov.fecha, 'conciliar el movimiento');
  await comprobarSentido(companyId, tipo, facturaId, mov.importe);
  await comprobarMonedaCuenta(companyId, mov.cuentaBancariaId);
  const { cobro, resumen } = await registrarCobroFactura(
    companyId,
    tipo,
    facturaId,
    {
      fecha: mov.fecha,
      importe: round2(Math.abs(mov.importe)),
      cuentaBancariaId: mov.cuentaBancariaId,
      nota: `Conciliado con el movimiento del banco: ${mov.concepto}`.slice(0, 200),
      userId,
    },
    async (tx, cobroId) => {
      const { count } = await tx.bankMovement.updateMany({
        where: { id: movimientoId, companyId, conciliado: false },
        data: { conciliado: true, referencia: `cobro:${cobroId}` },
      });
      if (count !== 1) throw conflict('El movimiento se ha conciliado mientras tanto: vuelve a cargarlo.');
      // B9-5-02: crea un cobro con su asiento, asi que queda anotado quien lo hizo, como las otras
      // conciliaciones. Dentro de la transaccion: o quedan el cobro y su rastro, o ninguno de los dos.
      await registrarAuditoriaEnTransaccion(tx, {
        userId: userId || 'unknown',
        companyId,
        action: 'CONCILIAR_CON_FACTURA',
        resourceType: 'BankMovement',
        resourceId: movimientoId,
        meta: { cobroId, facturaId, tipo, importe: mov.importe, fecha: mov.fecha, cuentaBancariaId: mov.cuentaBancariaId },
      });
    },
  );
  return { estado: estadoDeResumen(resumen), movimientoConciliado: true, cobroId: cobro.id };
}

/**
 * Concilia un movimiento SIN documento contra una CUENTA CONTABLE (la 555
 * "partidas pendientes de aplicacion" por defecto, o cualquier cuenta del plan,
 * ej. 526 dividendos): crea el asiento 57x <-> esa cuenta. La cuenta tiene que
 * existir y estar activa en el plan de la empresa; el banco va con el codigo
 * real de su subcuenta de tesoreria.
 *
 * Todo en una transaccion: primero se reclama el movimiento (si otro lo
 * concilia a la vez, 409) y despues se crea el asiento; si falla, no queda
 * ninguna de las dos cosas. El asiento lleva invoiceType CONCILIACION_CUENTA
 * e invoiceId = el movimiento, para poder deshacerlo.
 */
export async function conciliarMovimientoConCuenta(
  companyId: string,
  movimientoId: string,
  subcuenta = '555',
  concepto?: string,
  userId?: string,
): Promise<{ asiento: unknown; movimientoConciliado: boolean }> {
  const mov = await obtenerMovimiento(companyId, movimientoId);
  // B7-C2-04: 409 y no 400, como al enlazar con un asiento: la peticion esta bien, es que ya esta hecho.
  if (mov.conciliado) throw conflict('El movimiento ya está conciliado.');
  await comprobarFechaAbierta(companyId, mov.fecha, 'conciliar el movimiento');

  const codigo = String(subcuenta ?? '').trim();
  if (/^\d{1,2}$/.test(codigo)) {
    throw badRequest(`La ${codigo} es un grupo o subgrupo del plan y no lleva apuntes: elige una cuenta de 3 o más dígitos.`, { campo: 'subcuenta' });
  }
  const enPlan = codigo ? await prisma.chartOfAccounts.findFirst({ where: { companyId, codigo }, select: { activo: true } }) : null;
  if (!enPlan) throw badRequest(`La cuenta ${codigo || '(vacía)'} no está en el plan contable de la empresa: elige una que exista.`, { campo: 'subcuenta' });
  if (!enPlan.activo) throw badRequest(`La cuenta ${codigo} está desactivada en el plan contable: elige otra o actívala antes.`, { campo: 'subcuenta' });

  const cuentas = await listarCuentasBancarias(companyId);
  const cuenta = cuentas.find((c) => c.id === mov.cuentaBancariaId);
  if (!cuenta?.subcuentaCodigo) throw badRequest('La cuenta bancaria del movimiento no tiene subcuenta de tesorería (572): ponla en Tesorería > Cuentas bancarias.');
  exigirSubcuentaDeBanco(cuenta, 'conciliar el movimiento');
  const subBanco = cuenta.subcuentaCodigo;
  // B7-C2-01: la contrapartida no puede ser la cuenta del propio banco: saldria un asiento de la
  // 572 contra si misma, que no mueve nada, y el movimiento quedaria «conciliado» sin explicar.
  if (codigo === subBanco) {
    throw badRequest('Esa es la cuenta de este mismo banco: elige la cuenta de la contrapartida (en un traspaso, la 572 de la otra cuenta).', { campo: 'subcuenta' });
  }

  const importe = round2(Math.abs(mov.importe));
  // D23: el diario, el mayor y los apuntes los ve quien tiene Contabilidad sin Nominas, asi que el
  // asiento de un pago de nomina no copia el texto del banco (puede llevar el nombre del trabajador).
  // Quien tiene Nominas lo sigue leyendo en el movimiento.
  const deNomina = concepto === undefined && (esCuentaDeSueldos(codigo) || (await idsMovimientosDeNomina(companyId, { id: movimientoId })).has(movimientoId));
  const desc = concepto ?? `Conciliacion ${deNomina ? TEXTO_PAGO_NOMINAS : mov.concepto}`.slice(0, 80);
  // Abono (entrada): banco al debe, contrapartida al haber. Cargo: al reves.
  const lineas =
    mov.importe >= 0
      ? [
          { subcuenta: subBanco, debe: importe, haber: 0, concepto: desc },
          { subcuenta: codigo, debe: 0, haber: importe, concepto: desc },
        ]
      : [
          { subcuenta: codigo, debe: importe, haber: 0, concepto: desc },
          { subcuenta: subBanco, debe: 0, haber: importe, concepto: desc },
        ];

  await prepararBloqueoFecha(companyId, mov.fecha);
  const asiento = await conReintento(() =>
    prisma.$transaction(async (tx) => {
      // B9-2-02-R3: la fecha se comprobo arriba, fuera de la transaccion. Otra vez aqui, con el
      // ejercicio y el mes bloqueados: si los cerraron o bloquearon entretanto, no se graba.
      await bloquearYComprobarFechaAbierta(tx, companyId, mov.fecha, 'conciliar el movimiento');
      const reclamado = await tx.bankMovement.updateMany({
        where: { id: movimientoId, companyId, conciliado: false },
        data: { conciliado: true, referencia: `subcuenta:${codigo}` },
      });
      if (reclamado.count !== 1) throw conflict('El movimiento se ha conciliado mientras tanto: vuelve a cargarlo.');
      // La subcuenta del banco, en el plan (el asiento solo admite cuentas del plan).
      // B8-ABD-06: sin nombre de banco, «Banco …1234» y no el IBAN completo.
      await asegurarCuentas(tx, companyId, [{ codigo: subBanco, nombre: cuenta.bancoNombre || nombreSubcuentaBanco(null, cuenta.iban) }]);
      const creado = await crearAsientoConApuntes(companyId, {
        tx,
        fecha: mov.fecha,
        concepto: desc,
        apuntes: lineas,
        origen: 'TESORERIA',
        invoiceType: TIPO_CONCILIACION_CUENTA,
        invoiceId: movimientoId,
      });
      const asiento = creado.asiento;
      // B7-C2-02: crea un asiento, asi que queda anotado quien lo hizo y con que cuenta
      // (como enlazar con un asiento y como los dos «deshacer»).
      // D37: en la misma transaccion; si el rastro no se puede grabar, no queda ni el asiento ni la conciliacion.
      await registrarAuditoriaEnTransaccion(tx, {
        userId: userId || 'unknown',
        companyId,
        action: 'CONCILIAR_CON_CUENTA',
        resourceType: 'BankMovement',
        resourceId: movimientoId,
        meta: { subcuenta: codigo, importe: mov.importe, asiento: (asiento as { numeroAsiento?: string; numero?: string } | null)?.numeroAsiento ?? (asiento as { numero?: string } | null)?.numero ?? null },
      });
      return asiento;
    }, OPCIONES_TX),
  );
  return { asiento, movimientoConciliado: true };
}

/**
 * Deshace la conciliacion de un movimiento contra una cuenta: con el periodo
 * del asiento abierto, el asiento pasa a REVERSED; con el periodo cerrado,
 * contraasiento con la fecha de anulacion (opciones.fecha, o hoy), que tiene
 * que estar abierta. El movimiento vuelve a quedar sin conciliar. Todo en una
 * transaccion, y queda en la auditoria.
 */
export async function desconciliarMovimientoConCuenta(
  companyId: string,
  movimientoId: string,
  userId: string,
  opciones: { fecha?: string; motivo?: string | null } = {},
): Promise<{ movimientoConciliado: false; asientoRevertido: string | null; contraasiento: Reversion['contraasiento'] }> {
  const mov = await obtenerMovimiento(companyId, movimientoId);
  const referencia = mov.referencia ?? '';
  if (!mov.conciliado || !referencia.startsWith('subcuenta:')) throw badRequest('El movimiento no está conciliado contra una cuenta.');
  const original = await prisma.journalEntry.findFirst({
    where: { companyId, invoiceType: TIPO_CONCILIACION_CUENTA, invoiceId: movimientoId, estado: { not: 'REVERSED' } },
    select: { id: true, fecha: true, numeroAsiento: true, estado: true },
  });
  // Retirado al traer la contabilidad de la gestoria: no cuenta, asi que un contraasiento descuadraria el banco.
  if (original?.estado === 'SUSTITUIDO') throw conflict(TEXTO_SUSTITUIDO, { estado: original.estado });
  if (!original) {
    // Conciliaciones de antes de enlazar el asiento con el movimiento.
    throw conflict('No se encuentra el asiento de esta conciliación (es anterior a poder deshacerla): anúlalo con un asiento manual.');
  }
  const fechaAsiento = original.fecha.toISOString().slice(0, 10);
  const { abiertos, fechaAnulacion } = await fechaAnulacionPara(companyId, [fechaAsiento], opciones.fecha);
  const abierto = abiertos.get(fechaAsiento) ?? true;
  // B9-2-02-R3: la fecha en la que se va a tocar el diario (la del asiento si su mes sigue abierto;
  // si no, la del contraasiento) se comprueba otra vez dentro, bloqueada. Si entretanto
  // bloquearon el mes o cerraron el ejercicio, no se deshace nada: al repetir sale el contraasiento.
  const fechaDelCambio = abierto ? fechaAsiento : fechaAnulacion;
  await prepararBloqueoFecha(companyId, fechaDelCambio);
  const r = await conReintento(() =>
    prisma.$transaction(async (tx) => {
      await bloquearYComprobarFechaAbierta(tx, companyId, fechaDelCambio, 'deshacer la conciliación');
      const liberado = await tx.bankMovement.updateMany({
        where: { id: movimientoId, companyId, conciliado: true, referencia },
        data: { conciliado: false, referencia: null },
      });
      if (liberado.count !== 1) throw conflict('El movimiento ha cambiado mientras tanto: vuelve a cargarlo.');
      const rev = await revertirAsiento(tx, companyId, original.id, {
        abierto,
        fechaAnulacion,
        origen: 'TESORERIA',
        invoiceType: TIPO_CONCILIACION_CUENTA_ANULADA,
        invoiceId: movimientoId,
        userId,
        motivo: opciones.motivo?.trim() || 'Deshacer la conciliación del movimiento bancario contra una cuenta',
      });
      if (!rev.revertido && !rev.contraasiento) throw conflict('La conciliación se ha deshecho mientras tanto: vuelve a cargar el movimiento.');
      // Con contraasiento el original sigue POSTED: deja de contar como la conciliacion del movimiento.
      if (rev.contraasiento) await tx.journalEntry.update({ where: { id: original.id }, data: { invoiceType: TIPO_CONCILIACION_CUENTA_ANULADA } });
      // D37: el rastro, en la misma transaccion; si no se puede grabar, la conciliacion no se deshace.
      await registrarAuditoriaEnTransaccion(tx, {
        userId,
        companyId,
        action: 'DESHACER_CONCILIACION_CUENTA',
        resourceType: 'BankMovement',
        resourceId: movimientoId,
        meta: { referencia, asiento: original.numeroAsiento, asientoRevertido: rev.revertido, contraasiento: rev.contraasiento?.numero ?? null, fechaAnulacion: fechaAnulacion || null },
      });
      return rev;
    }, OPCIONES_TX),
  );
  return { movimientoConciliado: false, asientoRevertido: r.revertido, contraasiento: r.contraasiento };
}
