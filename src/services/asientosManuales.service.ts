/**
 * Asiento manual (MC-01): crear y corregir un borrador, y anularlo.
 *
 * Crear y editar dejan un BORRADOR; contabilizar es la ruta de aprobar de
 * siempre (POST /journal-entries/:id/approve), que vuelve a mirar el periodo,
 * el cuadre, la forma y las cuentas. Nunca se borra un asiento: uno
 * contabilizado se anula (REVERSED con el periodo abierto; con contraasiento si
 * no), como el resto de la app (art. 29.1 CCom).
 */
import { Prisma } from '@prisma/client';
import { prisma, type TransaccionBD } from '../config/database';
import { badRequest, conflict, notFound } from '../utils/http-errors';
import {
  esAsientoManual,
  TIPO_MANUAL,
  TIPO_MANUAL_ANULACION,
  TIPO_MANUAL_ANULADO,
  validarAsientoManual,
  type LineaManual,
} from '../domain/asiento-manual.model';
import { TEXTO_SUSTITUIDO } from '../domain/asientosCierre';
import { bloquearYComprobarFechaAbierta, comprobarFechaAbierta, prepararBloqueoFecha } from './periodos.service';
import { asegurarPlanContableEmpresa } from './chart-of-accounts.service';
import { crearAsientoConApuntes } from './asientos.service';
import { conReintento, fechaAnulacionPara, OPCIONES_TX, revertirAsiento, validarDatosAnulacion } from './nominas/tesoreria';
import { registrarAuditoriaEnTransaccion } from './auditoria.service';
import { soltarMovimientosDeAsiento } from './movimientosDeAsientos';

const EN_BORRADOR = ['DRAFT', 'PENDING_REVIEW'];

/**
 * Cuentas del asiento: tienen que estar en el plan de la empresa y activas (400
 * en la primera que falle, con su campo). Avisos que no bloquean, uno por tipo:
 * IVA, clientes y proveedores, bancos y cuentas con subcuentas.
 */
export async function comprobarCuentasManual(companyId: string, lineas: LineaManual[]): Promise<{ nombres: Map<string, string>; avisos: string[] }> {
  await asegurarPlanContableEmpresa(companyId);
  const codigos = [...new Set(lineas.map((l) => l.cuenta))];
  const plan = await prisma.chartOfAccounts.findMany({ where: { companyId, codigo: { in: codigos } }, select: { codigo: true, nombre: true, activo: true } });
  const porCodigo = new Map(plan.map((c) => [c.codigo, c]));
  lineas.forEach((l, i) => {
    const c = porCodigo.get(l.cuenta);
    if (!c) throw badRequest(`La cuenta ${l.cuenta} no está en el plan contable de la empresa.`, { campo: `lineas.${i}.cuenta` });
    if (!c.activo) throw badRequest(`La cuenta ${l.cuenta} está desactivada en el plan contable.`, { campo: `lineas.${i}.cuenta` });
  });

  const avisos: string[] = [];
  if (codigos.some((c) => c.startsWith('472') || c.startsWith('477'))) {
    avisos.push('Los apuntes en la 472 o la 477 no entran en el libro de IVA ni en el 303: el 303 sale de las facturas.');
  }
  if (codigos.some((c) => /^(430|400|410)/.test(c))) {
    avisos.push('Un apunte en la cuenta de un cliente o proveedor cambia su saldo en el mayor, pero no lo pendiente de sus facturas.');
  }
  if (codigos.some((c) => c.startsWith('57'))) avisos.push('Un apunte en bancos o caja no concilia ningún movimiento del banco.');
  const conHijas = await prisma.chartOfAccounts.findMany({
    where: { companyId, activo: true, parentCodigo: { in: codigos } },
    select: { parentCodigo: true },
    distinct: ['parentCodigo'],
  });
  for (const h of conHijas) if (h.parentCodigo) avisos.push(`La cuenta ${h.parentCodigo} tiene subcuentas: lo habitual es apuntar en la subcuenta.`);

  return { nombres: new Map(plan.map((c) => [c.codigo, c.nombre])), avisos };
}

const lineasParaAuditoria = (lineas: Array<{ cuenta: string; debe: number; haber: number; concepto: string | null }>) =>
  lineas.map((l) => ({ cuenta: l.cuenta, debe: l.debe, haber: l.haber, concepto: l.concepto }));

/** Crea el asiento como borrador (numero AJUSTE-NNNNN). */
export async function crearAsientoManual(
  companyId: string,
  datos: unknown,
  userId: string,
): Promise<{ journalEntryId: string; numeroAsiento: string; estado: 'DRAFT'; avisos: string[] }> {
  const v = validarAsientoManual(datos);
  const { nombres, avisos } = await comprobarCuentasManual(companyId, v.lineas);
  // Tambien para el borrador: no crear borradores que luego no se pueden aprobar.
  await comprobarFechaAbierta(companyId, v.fecha, 'crear el asiento');

  let creado: Awaited<ReturnType<typeof crearAsientoConApuntes>>;
  try {
    creado = await conReintento(() =>
      prisma.$transaction(async (tx) => {
        const nuevo = await crearAsientoConApuntes(companyId, {
          tx,
          fecha: v.fecha,
          concepto: v.descripcion,
          apuntes: v.lineas.map((l) => ({ subcuenta: l.cuenta, concepto: nombres.get(l.cuenta) ?? '', debe: l.debe, haber: l.haber, referencia: l.concepto ?? undefined })),
          origen: 'AJUSTE_MANUAL',
          invoiceType: TIPO_MANUAL,
          estado: 'DRAFT',
          exigirCuadre: true,
        });
        // D37: el rastro, en la misma transacción. Si no se puede grabar, no hay asiento.
        await registrarAuditoriaEnTransaccion(tx, {
          userId,
          companyId,
          action: 'CREAR_ASIENTO_MANUAL',
          resourceType: 'JournalEntry',
          resourceId: String(nuevo.asiento.idasiento),
          meta: { numeroAsiento: String(nuevo.asiento.numero), fecha: v.fecha, descripcion: v.descripcion, lineas: lineasParaAuditoria(v.lineas) },
        });
        return nuevo;
      }, OPCIONES_TX),
    );
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
      throw conflict('No se ha podido numerar el asiento porque se estaban creando otros a la vez. Vuelve a intentarlo.');
    }
    throw e;
  }
  const journalEntryId = String(creado.asiento.idasiento);
  const numeroAsiento = String(creado.asiento.numero);
  return { journalEntryId, numeroAsiento, estado: 'DRAFT', avisos };
}

async function leerAsiento(companyId: string, id: string) {
  const asiento = await prisma.journalEntry.findFirst({ where: { id, companyId }, include: { lineas: true } });
  if (!asiento) throw notFound(`Asiento ${id} no encontrado.`);
  return asiento;
}

/** Cambia un borrador manual entero (fecha, concepto y lineas). El numero y el estado no cambian. */
export async function editarAsientoManual(
  companyId: string,
  journalEntryId: string,
  datos: unknown,
  userId: string,
): Promise<{ journalEntryId: string; numeroAsiento: string; estado: string; avisos: string[] }> {
  const actual = await leerAsiento(companyId, journalEntryId);
  if (actual.estado === 'SUSTITUIDO') throw conflict(TEXTO_SUSTITUIDO, { estado: actual.estado });
  if (!esAsientoManual(actual)) throw conflict('Este asiento no es manual: se cambia desde su documento (factura, cobro, nómina...).');
  if (!EN_BORRADOR.includes(actual.estado)) throw conflict('Solo se puede cambiar un asiento en borrador. Para corregir uno contabilizado, anúlalo y haz otro.');

  const v = validarAsientoManual(datos);
  const { nombres, avisos } = await comprobarCuentasManual(companyId, v.lineas);
  // Solo la fecha nueva: asi un borrador que se quedo en un mes ya bloqueado se saca cambiandole la fecha.
  await comprobarFechaAbierta(companyId, v.fecha, 'guardar el asiento');

  await prisma.$transaction(async (tx) => {
    const { count } = await tx.journalEntry.updateMany({
      where: { id: journalEntryId, companyId, origen: 'AJUSTE_MANUAL', invoiceType: TIPO_MANUAL, estado: { in: EN_BORRADOR } },
      data: { fecha: new Date(`${v.fecha}T00:00:00.000Z`), descripcion: v.descripcion },
    });
    if (count !== 1) throw conflict('El asiento ya no está en borrador.');
    await tx.journalEntryLine.deleteMany({ where: { entryId: journalEntryId, companyId } });
    await tx.journalEntryLine.createMany({
      data: v.lineas.map((l) => ({
        entryId: journalEntryId,
        companyId,
        accountCode: l.cuenta,
        accountName: (nombres.get(l.cuenta) || `Subcuenta ${l.cuenta}`).slice(0, 190),
        debe: l.debe,
        haber: l.haber,
        referencia: l.concepto,
      })),
    });
    // D37: el rastro, en la misma transacción. Si no se puede grabar, el borrador no cambia.
    await registrarAuditoriaEnTransaccion(tx, {
      userId,
      companyId,
      action: 'EDITAR_ASIENTO_MANUAL',
      resourceType: 'JournalEntry',
      resourceId: journalEntryId,
      meta: {
        numeroAsiento: actual.numeroAsiento,
        antes: {
          fecha: actual.fecha.toISOString().slice(0, 10),
          descripcion: actual.descripcion,
          lineas: actual.lineas.map((l) => ({ cuenta: l.accountCode, debe: Number(l.debe), haber: Number(l.haber), concepto: l.referencia })),
        },
        despues: { fecha: v.fecha, descripcion: v.descripcion, lineas: lineasParaAuditoria(v.lineas) },
      },
    });
  }, OPCIONES_TX);

  return { journalEntryId, numeroAsiento: actual.numeroAsiento, estado: actual.estado, avisos };
}

/**
 * D13: de estos asientos, los ids de los de amortización que no pertenecen a ningún cálculo en vigor
 * de esta empresa (de cuando dos cálculos seguidos creaban cada uno el suyo, B9-2-03). Una consulta
 * para todos.
 */
export async function amortizacionesSueltas(companyId: string, asientos: Array<{ id: string; origen: string }>): Promise<Set<string>> {
  const ids = asientos.filter((a) => a.origen === 'AMORTIZACION').map((a) => a.id);
  if (!ids.length) return new Set();
  const enVigor = await prisma.dotacionAmortizacion.findMany({ where: { companyId, journalEntryId: { in: ids }, anulada: false }, select: { journalEntryId: true } });
  const conCalculo = new Set(enVigor.map((d) => d.journalEntryId));
  return new Set(ids.filter((id) => !conCalculo.has(id)));
}

/** D13: true si este asiento es una amortización suelta (ver amortizacionesSueltas). */
export async function esAmortizacionSuelta(companyId: string, asiento: { id: string; origen: string }): Promise<boolean> {
  return (await amortizacionesSueltas(companyId, [asiento])).has(asiento.id);
}

/**
 * D13: el borrador de amortización suelto no se puede aprobar ni lo alcanza «Anular ese mes» de
 * Inmovilizado, así que se anula desde el propio asiento (si no, impediría cerrar el ejercicio).
 */
async function anularAmortizacionSuelta(
  companyId: string,
  asiento: { id: string; numeroAsiento: string; estado: string },
  motivo: string | undefined,
  userId: string,
): Promise<{ revertido: string; contraasiento: null }> {
  await prisma.$transaction(async (tx) => {
    const { count } = await tx.journalEntry.updateMany({
      where: { id: asiento.id, companyId, origen: 'AMORTIZACION', estado: { in: EN_BORRADOR } },
      data: { estado: 'REVERSED' },
    });
    if (count !== 1) throw conflict('El asiento ha cambiado mientras tanto: vuelve a cargarlo.');
    await registrarAuditoriaEnTransaccion(tx, {
      userId,
      companyId,
      action: 'ANULAR_AMORTIZACION_SUELTA',
      resourceType: 'JournalEntry',
      resourceId: asiento.id,
      meta: { numeroAsiento: asiento.numeroAsiento, estadoAnterior: asiento.estado, motivo },
    });
  }, OPCIONES_TX);
  return { revertido: asiento.numeroAsiento, contraasiento: null };
}

/**
 * Anula un asiento manual (o un borrador de amortización suelto, D13). Borrador: REVERSED (no cuenta en nada). Contabilizado
 * con el periodo abierto: REVERSED. Con el periodo cerrado o bloqueado:
 * contraasiento con la fecha indicada (o hoy), que tiene que estar abierta; el
 * original sigue POSTED marcado como anulado.
 */
export async function anularAsientoManual(
  companyId: string,
  journalEntryId: string,
  opciones: { fecha?: string | null; motivo?: string | null },
  userId: string,
): Promise<{ revertido: string | null; contraasiento: { id: string; numero: string } | null }> {
  // MC-07: quien y por que, obligatorios (400 sin motivo), antes de mirar el asiento.
  const datosAnulacion = validarDatosAnulacion({ userId, motivo: opciones.motivo });
  const asiento = await leerAsiento(companyId, journalEntryId);
  if (asiento.estado === 'SUSTITUIDO') throw conflict(TEXTO_SUSTITUIDO, { estado: asiento.estado });
  if (asiento.invoiceType === TIPO_MANUAL_ANULADO || asiento.estado === 'REVERSED') throw conflict('El asiento ya está anulado.');
  if (asiento.invoiceType === TIPO_MANUAL_ANULACION) throw conflict('Este asiento es la anulación de otro: no se anula.');
  if (EN_BORRADOR.includes(asiento.estado) && (await esAmortizacionSuelta(companyId, asiento))) {
    return anularAmortizacionSuelta(companyId, asiento, datosAnulacion.motivo, userId);
  }
  if (!esAsientoManual(asiento)) throw conflict('Este asiento no es manual: se anula desde su documento (factura, cobro, nómina...).');

  type Resultado = { revertido: string | null; contraasiento: { id: string; numero: string } | null };
  // D37: el rastro, en la misma transacción que la anulación. Si no se puede grabar, no se anula nada.
  const dejarRastro = async (tx: TransaccionBD, r: Resultado): Promise<Resultado> => {
    await registrarAuditoriaEnTransaccion(tx, {
      userId,
      companyId,
      action: 'ANULAR_ASIENTO_MANUAL',
      resourceType: 'JournalEntry',
      resourceId: journalEntryId,
      meta: {
        numeroAsiento: asiento.numeroAsiento,
        estadoAnterior: asiento.estado,
        motivo: datosAnulacion.motivo,
        contraasiento: r.contraasiento,
      },
    });
    return r;
  };
  let resultado: Resultado;
  if (EN_BORRADOR.includes(asiento.estado)) {
    resultado = await prisma.$transaction(async (tx) => {
      const { count } = await tx.journalEntry.updateMany({
        where: { id: journalEntryId, companyId, invoiceType: TIPO_MANUAL, estado: { in: EN_BORRADOR } },
        data: { estado: 'REVERSED' },
      });
      if (count !== 1) throw conflict('El asiento ha cambiado mientras tanto: vuelve a cargarlo.');
      return dejarRastro(tx, { revertido: asiento.numeroAsiento, contraasiento: null });
    }, OPCIONES_TX);
  } else {
    const f = asiento.fecha.toISOString().slice(0, 10);
    const fecha = typeof opciones.fecha === 'string' && opciones.fecha ? opciones.fecha : undefined;
    const { abiertos, fechaAnulacion } = await fechaAnulacionPara(companyId, [f], fecha);
    const abierto = abiertos.get(f) ?? false;
    // B9-2-02: la fecha en la que se va a tocar el diario (la del asiento si su mes sigue
    // abierto; si no, la del contraasiento) se comprueba otra vez dentro, bloqueada. Si
    // entretanto bloquearon el mes o cerraron el ejercicio, no se anula nada: al repetir ya
    // sale por el contraasiento.
    const fechaDelCambio = abierto ? f : fechaAnulacion;
    await prepararBloqueoFecha(companyId, fechaDelCambio);
    resultado = await conReintento(() =>
      prisma.$transaction(async (tx) => {
        await bloquearYComprobarFechaAbierta(tx, companyId, fechaDelCambio, 'anular el asiento');
        if (abierto) {
          const { count } = await tx.journalEntry.updateMany({
            where: { id: journalEntryId, companyId, estado: 'POSTED', invoiceType: TIPO_MANUAL },
            data: { estado: 'REVERSED' },
          });
          if (count !== 1) throw conflict('El asiento ya está anulado.');
          await soltarMovimientosDeAsiento(tx, companyId, journalEntryId);
          return dejarRastro(tx, { revertido: asiento.numeroAsiento, contraasiento: null });
        }
        // Primero la marca: dos anulaciones a la vez no hacen dos contraasientos.
        const { count } = await tx.journalEntry.updateMany({
          where: { id: journalEntryId, companyId, estado: 'POSTED', invoiceType: TIPO_MANUAL },
          data: { invoiceType: TIPO_MANUAL_ANULADO },
        });
        if (count !== 1) throw conflict('El asiento ya está anulado.');
        const revertido = await revertirAsiento(tx, companyId, journalEntryId, {
          abierto: false,
          fechaAnulacion,
          origen: 'AJUSTE_MANUAL',
          invoiceType: TIPO_MANUAL_ANULACION,
          invoiceId: journalEntryId,
          ...datosAnulacion,
        });
        return dejarRastro(tx, revertido);
      }, OPCIONES_TX),
    );
  }

  return resultado;
}
