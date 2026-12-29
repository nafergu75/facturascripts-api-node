/**
 * CONTROLADOR DEL MOTOR CONTABLE - Orquestador
 *
 * Responsabilidades:
 * - Orquestar llamadas al motor contable (AccountingEngineService)
 * - Gestionar transacciones atómicas con Prisma
 * - Validar datos (empresa, plan contable, reglas)
 * - Retornar errores claros para usuarios no-contables
 * - Registrar auditoría de todas las operaciones
 */

import { badRequest, conflict, notFound } from '../utils/http-errors';
import { Prisma } from '@prisma/client';
import type { PaginationParams } from '../utils/pagination';
import { diaCompleto, MAX_LISTADO_SIN_PAGINAR } from '../utils/listadoAsientos';
import { errorFalloBD, type QueHacerFalloBD } from '../utils/errores-bd';
import { registrarAuditoriaEnTransaccion } from '../services/auditoria.service';
import { esAmortizacionSuelta } from '../services/asientosManuales.service';
import { accountingEngineService, desgloseIvaPorTipo } from '../services/accounting-engine.service';
import { prisma, type ClienteBD, type TransaccionBD } from '../config/database';
import { nombresDeCuentas } from '../services/cuentasLinea.service';
import { conNumeroOrden } from '../services/numeroAsiento.service';
import { aAsientoInforme } from '../services/informesContables.calculo';
import { asientosDeNominaAgrupados, detalleAgrupado, lineasSinTrabajador, type AsientoAgrupado } from '../services/nominas/asientosAgrupados';
import { esAsientoDeNomina, whereNoAsientoDeNomina, type LectorContable } from '../services/nominas/lecturaAgrupada';
import { repartoIngresos } from '../domain/ieepnr';
import { aCentimos, cuadraEnCentimos } from '../utils/money';
import { asegurarPlanContableEmpresa } from '../services/chart-of-accounts.service';
import { asegurarCuentasDelPgc } from '../services/puestaEnMarcha/planCuentas';
import { bloquearYComprobarFechaAbierta, comprobarFechaAbierta, exigirFechaContabilizable, periodoNoAbierto, prepararBloqueoFecha } from '../services/periodos.service';
import { esEmpresaEspanola, perfilEmpresa } from '../services/perfilEmpresa.service';
import { motivoSinTipoFijado, notaDivisa } from '../domain/divisas';
import { esTipoOperacion, fechaDevengoVenta } from '../domain/tipo-operacion.model';
import { fechaContableGasto } from '../domain/factura-gasto.model';
import { esAsientoManual, TIPO_MANUAL, TIPO_MANUAL_ANULACION, TIPO_MANUAL_ANULADO, validarAsientoManual } from '../domain/asiento-manual.model';
import {
  abonoReduceIva,
  bloqueoPeriodoGasto,
  confirmacion303Vigente,
  cuentaAcreedorDePagos,
  datosContablesGastoConSubcuenta,
  nombresCuentasGasto,
  detallesRectificar303,
  marcarRectificar303,
  retencionDe,
  textoRectificar303,
  type BloqueoPeriodo,
} from '../services/expense-invoices.service';
import { crearCompensacionesAuto } from '../services/compensacionesGasto.service';
import { bloquearFacturasGasto } from '../services/rectificativasGasto.service';
import {
  aplicarSubcuentaPreparada,
  conReintentoSubcuenta,
  fichaDeSubcuenta,
  prepararSubcuentaCliente,
  prepararSubcuentaProveedor,
  subcuentaClienteParaApunte,
  type FichaDeSubcuenta,
} from '../services/terceros/subcuentas';
import { esSubcuentaGenerica } from '../services/terceros/numeracion';
import { ESTADO_SUSTITUIDO, TEXTO_SUSTITUIDO } from '../domain/asientosCierre';
import { diferenciaSustitucion, textoRectificaVenta, type DiferenciaSustitucion, type MotivoVenta } from '../domain/rectificativa-venta.model';
import { enlacesDeVentas, lineasImportesDe } from '../services/rectificativasVenta.service';

/** Que hacer si la base de datos falla al contabilizar una factura (boton «Contabilizar»). */
export const QUE_HACER_CONTABILIZAR: QueHacerFalloBD = {
  resultado: 'El asiento no se ha creado',
  repetir: 'vuelve a pulsar «Contabilizar» dentro de un momento',
};

/** D13: por qué no se aprueba un borrador de amortización que ningún cálculo en vigor tiene. */
const TEXTO_AMORTIZACION_SUELTA =
  'Este asiento de amortización ya no pertenece a ningún cálculo en vigor: no se puede aprobar. Anúlalo con el botón «Anular» de este mismo asiento.';

/** Que hacer si la base de datos falla al aprobar un asiento. */
const QUE_HACER_APROBAR: QueHacerFalloBD = {
  resultado: 'El asiento sigue en borrador',
  repetir: 'vuelve a aprobarlo dentro de un momento',
};

/** Que hacer si la base de datos falla al cambiar la cuenta o el importe de una linea de un borrador. */
const QUE_HACER_AJUSTAR_LINEA: QueHacerFalloBD = {
  resultado: 'La línea no se ha cambiado',
  repetir: 'vuelve a intentarlo dentro de un momento',
};

/** Que hacer si la base de datos falla al abrir un asiento o la lista de asientos (solo lectura). */
const QUE_HACER_VER_ASIENTO: QueHacerFalloBD = {
  resultado: 'No se ha podido cargar el asiento',
  repetir: 'vuelve a intentarlo dentro de un momento',
};
const QUE_HACER_LISTAR_ASIENTOS: QueHacerFalloBD = {
  resultado: 'No se han podido cargar los asientos',
  repetir: 'vuelve a intentarlo dentro de un momento',
};

/** Filtros del listado de asientos: los de la ruta (consultaListadoAsientos) o los de una llamada interna. */
export interface FiltrosListarAsientos {
  estado?: string;
  estados?: string[];
  /** Desde ese dia (AAAA-MM-DD) o esa fecha. */
  desde?: string | Date;
  /** Hasta ese dia entero (AAAA-MM-DD): se filtra con < el dia siguiente. */
  hasta?: string;
  /** Ya calculado: el dia siguiente a «hasta» (se filtra con lt). */
  hastaExcl?: Date;
  origen?: string;
}

/** Fecha en texto de una llamada interna que no es AAAA-MM-DD (p. ej. con hora): tal cual, si es valida. */
function fechaTexto(v: string, campo: string): Date {
  const f = new Date(v);
  if (Number.isNaN(f.getTime())) throw badRequest(`Fecha no válida en «${campo}»: usa AAAA-MM-DD.`);
  return f;
}

/**
 * where del listado. «hasta» (AAAA-MM-DD) es de dia completo: se filtra con <
 * el dia siguiente. Antes era <= ese dia a las 00:00 y se perdia lo grabado con
 * hora ese mismo dia.
 */
function whereListado(companyId: string, filtros: FiltrosListarAsientos): Prisma.JournalEntryWhereInput {
  const where: Prisma.JournalEntryWhereInput = { companyId };
  if (filtros.estados && filtros.estados.length > 1) where.estado = { in: filtros.estados };
  else if (filtros.estados && filtros.estados.length === 1) where.estado = filtros.estados[0];
  else if (filtros.estado) where.estado = filtros.estado;
  if (filtros.origen) where.origen = filtros.origen;

  const fecha: Prisma.DateTimeFilter = {};
  if (filtros.desde instanceof Date) fecha.gte = filtros.desde;
  else if (filtros.desde) fecha.gte = diaCompleto(filtros.desde)?.inicio ?? fechaTexto(filtros.desde, 'desde');
  if (filtros.hastaExcl) fecha.lt = filtros.hastaExcl;
  else if (filtros.hasta) {
    const dia = diaCompleto(filtros.hasta);
    if (dia) fecha.lt = dia.siguiente;
    else fecha.lte = fechaTexto(filtros.hasta, 'hasta');
  }
  if (Object.keys(fecha).length) where.fecha = fecha;
  return where;
}

/**
 * D22: el listado para quien no tiene Nóminas: los asientos que no son de nómina
 * (condición para la base) y, aparte, los de nómina agrupados por mes.
 */
async function listadoSinNominas(companyId: string, filtros: FiltrosListarAsientos): Promise<{ where: Prisma.JournalEntryWhereInput; agrupados: AsientoAgrupado[] }> {
  const where = whereListado(companyId, filtros);
  const { gte, lt, lte } = (where.fecha ?? {}) as { gte?: Date; lt?: Date; lte?: Date };
  const estados = filtros.estados?.length ? filtros.estados : filtros.estado ? [filtros.estado] : undefined;
  const agrupados = await asientosDeNominaAgrupados(companyId, {
    desde: gte,
    hastaExcl: lt ?? (lte && new Date(lte.getTime() + 1)),
    estados,
    origen: filtros.origen,
  });
  return { where: { AND: [where, whereNoAsientoDeNomina()] }, agrupados };
}

/** Mismo cliente o proveedor. */
const mismaFicha = (a: { tipo: string; id: string } | null | undefined, b: { tipo: string; id: string } | null | undefined) =>
  !!a && !!b && a.tipo === b.tipo && a.id === b.id;

/**
 * Al cambiar la cuenta de una linea de cliente (43x) o de proveedor (40x/41x)
 * de un borrador, la nueva tiene que ser del mismo grupo y del MISMO tercero:
 * la deuda no se pasa a otro cliente o proveedor desde aqui. En proveedores,
 * su subcuenta (400N o 410N) o la generica; en clientes, una 43x que no sea de
 * otro cliente. Y cualquier otra linea (700, 477, 572...) solo puede pasar a la
 * subcuenta de un cliente o proveedor si es el del asiento (el de su factura o
 * el de otra de sus lineas); en un asiento sin tercero, a la de cualquiera.
 * Devuelve el texto del error o null.
 */
async function problemaCuentaTercero(
  companyId: string,
  asiento: { invoiceId: string | null; invoiceType: string | null; origen: string; lineas: Array<{ id: string; accountCode: string }> },
  lineaId: string,
  original: string,
  nueva: string,
): Promise<string | null> {
  const esCliente = original.startsWith('43');
  const esProveedor = /^4[01]/.test(original);
  if (esCliente && !nueva.startsWith('43')) return `Esta línea es la del cliente (${original}): solo puede ir a una cuenta de clientes (43).`;
  if (esProveedor && !/^4[01]/.test(nueva)) return `Esta línea es la del proveedor (${original}): solo puede ir a una cuenta de proveedores o acreedores (400 o 410).`;
  const fichas = await fichaDeSubcuenta(companyId);
  const deLaNueva: FichaDeSubcuenta | undefined = fichas.get(nueva);
  if (!esCliente && !esProveedor && !deLaNueva) return null;
  let deLaLinea: { tipo: string; id: string } | null = fichas.get(original) ?? null;
  if (!deLaLinea && asiento.invoiceId) {
    if (asiento.invoiceType === 'GASTO' || asiento.origen === 'FACTURA_GASTO') {
      const f = await prisma.expenseInvoice.findFirst({ where: { id: asiento.invoiceId, companyId }, select: { supplierId: true } });
      if (f) deLaLinea = { tipo: 'proveedor', id: f.supplierId };
    } else {
      const f = await prisma.incomeInvoice.findFirst({ where: { id: asiento.invoiceId, companyId }, select: { customerId: true } });
      if (f) deLaLinea = { tipo: 'cliente', id: f.customerId };
    }
  }
  if (!esCliente && !esProveedor) {
    // Linea que no es de tercero: el tercero del asiento sale de la factura o de otra linea.
    const delAsiento = deLaLinea ?? asiento.lineas.filter((l) => l.id !== lineaId).map((l) => fichas.get(l.accountCode)).find((f) => !!f) ?? null;
    return delAsiento && !mismaFicha(deLaNueva, delAsiento)
      ? `La subcuenta ${nueva} es de ${deLaNueva!.nombre}, no del cliente o proveedor de este asiento.`
      : null;
  }
  if (esCliente) {
    if (deLaNueva && deLaLinea && !mismaFicha(deLaNueva, deLaLinea)) return `La subcuenta ${nueva} es de ${deLaNueva.nombre}, no del cliente de este asiento.`;
    return null;
  }
  if (esSubcuentaGenerica(nueva) || mismaFicha(deLaNueva, deLaLinea)) return null;
  return deLaNueva
    ? `La subcuenta ${nueva} es de ${deLaNueva.nombre}, no del proveedor de este asiento.`
    : `La cuenta ${nueva} no es una subcuenta del proveedor de este asiento: usa la suya (400 o 410) o la genérica.`;
}

/**
 * Base de la venta por cuenta de ingresos (la de cada linea; sin ella, la 700),
 * con el nombre del plan. baseLine ya lleva el IEEPNR de la plantilla A: sin
 * `cuentaIeepnr` va a la cuenta de su linea, como una venta mas; con ella (la
 * empresa fuera contribuyente), a esa cuenta, y la linea por el resto
 * (domain/ieepnr, repartoIngresos). undefined si ninguna linea lleva cuenta ni
 * hay IEEPNR que separar: el asiento de siempre, todo a la 700 «Ventas». Solo
 * lee: va antes de la transaccion.
 */
async function ingresosPorCuenta(
  db: ClienteBD | TransaccionBD,
  companyId: string,
  lineas: Array<{ accountCode: string | null; baseLine: number; ieepnrImporte?: number | null }>,
  cuentaIeepnr: string | null,
): Promise<Array<{ cuenta: string; nombre: string; base: number }> | undefined> {
  const separaIeepnr = !!cuentaIeepnr && lineas.some((l) => aCentimos(Number(l.ieepnrImporte ?? 0)) !== 0);
  if (!lineas.some((l) => l.accountCode) && !separaIeepnr) return undefined;
  const reparto = repartoIngresos(
    lineas.map((l) => ({ cuenta: l.accountCode, baseLine: Number(l.baseLine), ieepnrImporte: l.ieepnrImporte ?? null })),
    cuentaIeepnr,
    '700',
  );
  const nombres = await nombresDeCuentas(db, companyId, reparto.map((r) => r.cuenta));
  return reparto.map((r) => ({ ...r, nombre: nombres.get(r.cuenta) ?? 'Ventas' }));
}

/** Rectificativa de venta: lo que rectifica, para la descripcion del asiento y el libro de expedidas, y la diferencia si es por sustitucion. */
interface ContabilidadRectificativa {
  /** «; rectifica A-12» (la descripcion del asiento). */
  nota: string;
  /** «Rectificativa (R1, por diferencias) de A-12 de 03/02/2027. Causa: ...» (libro de expedidas). */
  libro: string;
  /** Por sustitucion con la original en la app: lo que cuenta es la diferencia con ella (observacion 17). */
  sustitucion: DiferenciaSustitucion | null;
}

async function contabilidadRectificativa(
  companyId: string,
  factura: Parameters<typeof enlacesDeVentas>[1][number] & {
    lineas: Array<{ tipoIva: number; accountCode: string | null; baseLine: number; ivaImporte: number; retencionImporte: number; ieepnrImporte?: number | null }>;
  },
  // Cuenta del IEEPNR de la factura (null: el IEEPNR va a la cuenta de su linea).
  cuentaIeepnr: string | null = null,
): Promise<ContabilidadRectificativa | null> {
  if (!factura.esRectificativa) return null;
  const r = (await enlacesDeVentas(prisma, [factura])).get(factura.id);
  if (!r) return null;
  const numeros = r.periodo ? `las ventas del ${r.periodo.desde.split('-').reverse().join('/')} al ${r.periodo.hasta.split('-').reverse().join('/')}` : r.originales.map((o) => o.numeroCompleto).filter(Boolean).join(', ');
  const nota = numeros ? `; rectifica ${numeros.length > 60 ? `${numeros.slice(0, 57)}...` : numeros}` : '';
  const libro = textoRectificaVenta({
    tipoFactura: factura.tipoFactura,
    forma: r.forma,
    originales: r.originales.map((o) => ({ numero: o.numeroCompleto, fecha: o.fecha })),
    periodo: r.periodo,
    motivo: (r.motivo as MotivoVenta | null) ?? null,
  });
  let sustitucion: DiferenciaSustitucion | null = null;
  const originalId = r.forma === 'S' ? r.originales.find((o) => o.id)?.id : null;
  if (originalId) {
    const original = await prisma.incomeInvoice.findFirst({ where: { id: originalId, companyId }, include: { lineas: true } });
    if (original) sustitucion = diferenciaSustitucion(lineasImportesDe(factura), lineasImportesDe(original), cuentaIeepnr);
  }
  return { nota, libro, sustitucion };
}

/** Base de la diferencia de una sustitucion por cuenta de ingresos, con el nombre del plan. */
async function ingresosDeDiferencia(db: ClienteBD | TransaccionBD, companyId: string, porCuenta: Array<{ cuenta: string; base: number }>) {
  const nombres = await nombresDeCuentas(db, companyId, porCuenta.map((r) => r.cuenta));
  return porCuenta.map((r) => ({ ...r, nombre: nombres.get(r.cuenta) ?? 'Ventas' }));
}

export class AccountingEngineController {
  /**
   * Contabilizar factura de ingreso (VENTA)
   *
   * Genera automáticamente un asiento contable con:
   * - Cliente (DEBE)
   * - Ventas (HABER)
   * - IVA repercutido (HABER)
   * - IRPF retenido (DEBE) [si aplica]
   *
   * Estado inicial: DRAFT o PENDING_REVIEW según mode
   */
  async contabilizarFacturaIngreso(
    companyId: string,
    invoiceId: string,
    mode: 'AUTO' | 'MANUAL' = 'AUTO',
  ): Promise<{
    journalEntryId: string;
    estado: 'POSTED' | 'DRAFT' | 'PENDING_REVIEW';
    advertencias?: string[];
  }> {
    try {
      // Validar empresa existe
      const empresa = await prisma.company.findUnique({
        where: { id: companyId },
      });
      if (!empresa) {
        throw badRequest('Empresa no encontrada.');
      }

      // El plan de cuentas se crea (o se completa) solo: antes se exigia que un
      // admin lo inicializara a mano y, si no, no se podia contabilizar nada.
      await asegurarPlanContableEmpresa(companyId);

      // Obtener factura de ingreso
      const factura = await prisma.incomeInvoice.findUnique({
        where: { id: invoiceId },
        include: { customer: true, lineas: true, readerDocument: { select: { id: true } } },
      });
      if (!factura || factura.companyId !== companyId) {
        throw notFound(`Factura de ingreso ${invoiceId} no encontrada.`);
      }
      // Las facturas emitidas en la app se contabilizan en firme; las que vienen
      // del lector OCR quedan en borrador hasta revisarlas en Motor contable.
      const desdeOcr = !!factura.readerDocument;
      if (factura.estadoDocumento !== 'FINAL') {
        throw badRequest('La factura está en borrador: emítela antes de contabilizarla.');
      }
      // En otra moneda solo con el tipo de cambio fijado: si no, sus importes en
      // la moneda de cuenta no son de fiar y no se llevan a la contabilidad.
      const { monedaCuenta } = await perfilEmpresa(companyId);
      const sinTipo = motivoSinTipoFijado(factura, monedaCuenta);
      if (sinTipo) throw badRequest(sinTipo);

      // Validar que no esté ya contabilizada
      // Los asientos de cobro (TESORERIA) tambien llevan invoiceId: no cuentan.
      const entryExistente = await prisma.journalEntry.findFirst({
        where: {
          companyId,
          invoiceId,
          origen: { not: 'TESORERIA' },
          estado: { in: ['POSTED', 'PENDING_REVIEW', 'DRAFT'] },
        },
      });
      if (entryExistente) {
        throw badRequest(`Esta factura ya ha sido contabilizada con el asiento ${entryExistente.numeroAsiento}.`, {
          codigo: 'YA_CONTABILIZADA',
          journalEntryId: entryExistente.id,
        });
      }
      // Ni en un mes bloqueado ni en un ejercicio cerrado (tambien desde el hook AUTO).
      await comprobarFechaAbierta(companyId, factura.fechaEmision, 'contabilizar la factura');
      await prepararBloqueoFecha(companyId, factura.fechaEmision);
      // Cuenta del IEEPNR (plantilla A): la que la factura guardo al emitirse
      // (la de los ajustes de entonces o, en una rectificativa, la de su
      // original), no la de hoy. null = la de ingresos de cada linea.
      const ieepnrCuenta = factura.ieepnrCuenta ?? null;
      // Rectificativa: lo que rectifica y, por sustitucion, solo la diferencia con la original.
      const rect = await contabilidadRectificativa(companyId, factura, ieepnrCuenta);
      const dif = rect?.sustitucion ?? null;

      // Transacción atómica: subcuenta del cliente (430N, asignada y en el plan
      // si falta) + asiento + líneas + VATBook. Las rectificativas van a la del
      // cliente de la original (es el mismo customerId).
      // Lo que solo se lee (nombres de las cuentas, la subcuenta del cliente y su
      // estado en el plan) va antes: en produccion cada consulta dentro de la
      // transaccion es un viaje de red y la transaccion tiene un tiempo maximo.
      // Dentro solo se escribe. Si otro proceso da de alta la misma subcuenta
      // entretanto, salta el indice unico y se repite todo, lecturas incluidas.
      const ingresoPorCuenta = dif
        ? await ingresosDeDiferencia(prisma, companyId, dif.porCuenta)
        : await ingresosPorCuenta(prisma, companyId, factura.lineas, ieepnrCuenta);
      const result = await conReintentoSubcuenta(async () => {
        const preparada = await prepararSubcuentaCliente(companyId, factura.customer);
        return prisma.$transaction(async (tx) => {
          // B9-2-02: la fecha se comprobo arriba, fuera de la transaccion. Otra vez aqui, con el
          // ejercicio y el mes bloqueados: si los cerraron o bloquearon entretanto, no se graba.
          await bloquearYComprobarFechaAbierta(tx, companyId, factura.fechaEmision, 'contabilizar la factura');
          const cliente = preparada ? await aplicarSubcuentaPreparada(tx, companyId, preparada) : await subcuentaClienteParaApunte(tx, companyId, factura.customerId);
          const asiento = await accountingEngineService.contabilizarFacturaIngreso(
            companyId,
            invoiceId,
            {
              baseTotal: dif ? dif.base : factura.baseTotal,
              ivaTotal: dif ? dif.cuota : factura.ivaTotal,
              ivaRate: factura.lineas[0]?.tipoIva ?? 21,
              retencionTotal: dif ? dif.retencion : factura.retencionTotal,
              retencionRate: factura.lineas[0]?.tipoRetencion ?? 0,
              desgloseIva: dif ? dif.porTipoIva : desgloseIvaPorTipo(factura.lineas),
              totalFactura: dif ? dif.total : factura.totalFactura,
              fechaEmision: factura.fechaEmision,
              fechaDevengo: fechaDevengoVenta(factura),
              numeroFactura: factura.numeroCompleto ?? '',
              clienteId: factura.customerId,
              clienteNif: factura.customer.nifCif,
              clienteNombre: factura.customer.nombreFiscal,
              cuentaCliente: cliente.codigo,
              nombreCuentaCliente: cliente.nombre,
              ...(ingresoPorCuenta ? { ingresoPorCuenta } : {}),
              clientePais: factura.customer.pais,
              // El tipo guardado; las facturas anteriores (sin tipo) se contabilizan como siempre.
              tipoOperacion: esTipoOperacion(factura.tipoOperacion) ? factura.tipoOperacion : undefined,
              causaExencion: factura.causaExencion,
              notaDescripcion: `${rect?.nota ?? ''}${notaDivisa(factura, monedaCuenta)}`,
              ...(rect ? { observacionesLibro: rect.libro } : {}),
              estadoAsiento: desdeOcr ? 'DRAFT' : 'POSTED',
              // Ya comprobada arriba, dentro de esta transaccion.
              fechaComprobada: true,
            },
            tx,
          );

          // El `estado` de una factura de venta es su estado de COBRO (PENDING,
          // PAID, OVERDUE): contabilizarla no lo cambia. Antes se ponia ACCOUNTED y
          // la factura dejaba de verse como pendiente de cobro.

          // D37: el rastro, en la misma transacción que el asiento. Si no se puede grabar, no hay asiento.
          await registrarAuditoriaEnTransaccion(tx, {
            userId: 'SYSTEM',
            companyId,
            action: 'CONTABILIZAR_FACTURA_INGRESO_AUTO',
            resourceType: 'IncomeInvoice',
            resourceId: invoiceId,
            meta: { journalEntryId: asiento.asientoId, modo: mode },
          });

          return asiento;
        });
      });

      return {
        journalEntryId: result.asientoId,
        estado: desdeOcr ? 'DRAFT' : 'POSTED',
        advertencias: [],
      };
    } catch (err) {
      if (err instanceof Error && 'statusCode' in err) {
        throw err;
      }
      // Un fallo de la base de datos (transaccion caducada, conexion...) no se
      // ensena tal cual: la causa en castellano y el detalle, al log.
      // Un error no previsto sigue tal cual (sin envolverlo en un 400 con su
      // texto): la ruta responde 500 generico y deja el detalle en el log (AUTZA-10).
      throw (
        errorFalloBD(err, QUE_HACER_CONTABILIZAR, `contabilizar la factura de venta ${invoiceId}`) ??
        err
      );
    }
  }

  /**
   * Contabilizar factura de gasto (COMPRA/SERVICIO)
   *
   * Genera asiento PGC de gastos:
   * - 600/622/621/623 DEBE  (gasto según tipoGasto)
   * - 472             DEBE  (IVA soportado deducible)
   * - 4751            HABER (IRPF retenido al proveedor, deuda con AEAT — si aplica)
   * - 400             HABER (proveedor acreedor = base + IVA - retención)
   */
  async contabilizarFacturaGasto(
    companyId: string,
    invoiceId: string,
    mode: 'AUTO' | 'MANUAL' = 'AUTO',
  ): Promise<{
    journalEntryId: string;
    estado: 'POSTED' | 'DRAFT' | 'PENDING_REVIEW';
    advertencias?: string[];
  }> {
    try {
      // Validar empresa
      const empresa = await prisma.company.findUnique({ where: { id: companyId } });
      if (!empresa) throw badRequest('Empresa no encontrada.');

      // El plan de cuentas se crea (o se completa) solo: antes se exigia que un
      // admin lo inicializara a mano y, si no, no se podia contabilizar nada.
      await asegurarPlanContableEmpresa(companyId);

      // Obtener factura de gasto con proveedor
      const factura = await prisma.expenseInvoice.findUnique({
        where: { id: invoiceId },
        include: { supplier: true, lineas: true },
      });
      if (!factura || factura.companyId !== companyId) {
        throw notFound(`Factura de gasto ${invoiceId} no encontrada.`);
      }

      // Validar estado contabilizable. Las facturas de gasto se crean PENDING u
      // OVERDUE (segun su vencimiento): tambien se contabilizan. Solo se rechaza
      // la que ya esta contabilizada.
      if (factura.estado === 'ACCOUNTED') {
        throw badRequest(
          `La factura de gasto está en estado "${factura.estado}" (ya contabilizada) y no puede contabilizarse otra vez.`,
        );
      }
      if (factura.estado === 'ANULADA' || factura.estado === 'DRAFT') {
        throw badRequest(
          factura.estado === 'ANULADA'
            ? 'La factura está anulada: no se contabiliza.'
            : 'La factura está pendiente de revisar: su asiento en borrador está en el Motor contable.',
        );
      }

      // Evitar doble contabilización
      const entryExistente = await prisma.journalEntry.findFirst({
        where: {
          companyId,
          invoiceId,
          invoiceType: 'GASTO',
          origen: { not: 'TESORERIA' },
          estado: { in: ['POSTED', 'PENDING_REVIEW', 'DRAFT'] },
        },
      });
      if (entryExistente) {
        throw badRequest(`Esta factura de gasto ya ha sido contabilizada con el asiento ${entryExistente.numeroAsiento}.`, {
          codigo: 'YA_CONTABILIZADA',
          journalEntryId: entryExistente.id,
        });
      }
      // Ni en un mes bloqueado ni en un ejercicio cerrado. Cuenta la fecha del
      // asiento (la de registro si se recibio mas tarde), no la de expedicion.
      await comprobarFechaAbierta(companyId, fechaContableGasto(factura), 'contabilizar la factura de gasto');
      await prepararBloqueoFecha(companyId, fechaContableGasto(factura));

      // Transacción atómica: crear asiento + líneas + VATBook + RetentionBook + marcar factura
      // Los mismos datos que el alta: la fecha de registro (si se recibio mas
      // tarde), la cuenta de cada linea, la base de las lineas con retencion y,
      // si ya tiene pagos, la cuenta del proveedor que usaron (400 o 410).
      // Sin pagos, la subcuenta del proveedor (400N o 410N segun el tipo de gasto).
      const cuentaAcreedor = await cuentaAcreedorDePagos(companyId, invoiceId);
      // Lo que solo se lee va antes de la transaccion (ver contabilizarFacturaIngreso).
      const sinLibroIva = !(await esEmpresaEspanola(companyId));
      const nombresCuentas = await nombresCuentasGasto(prisma, companyId, factura);
      const result = await conReintentoSubcuenta(async () => {
        const subcuenta = cuentaAcreedor ? null : await prepararSubcuentaProveedor(companyId, factura.supplier, factura.tipoGasto);
        return prisma.$transaction(async (tx) => {
          // B9-2-02 y B9-2-01-R1: la fecha se comprobo arriba, fuera de la transaccion. Otra vez
          // aqui, con el ejercicio y el mes bloqueados: si entretanto cerraron el ejercicio o
          // bloquearon el mes, el asiento no se confirma en un periodo que ya no admite apuntes.
          await bloquearYComprobarFechaAbierta(tx, companyId, fechaContableGasto(factura), 'contabilizar la factura de gasto');
          // B9-2-06: la factura se leyo arriba, fuera de la transaccion. Bloqueada y marcada solo si
          // sigue sin contabilizar ni anular: si la anularon mientras tanto, no vuelve a ACCOUNTED
          // con un asiento definitivo (misma guarda que aprobarAsiento).
          await bloquearFacturasGasto(tx, [invoiceId]);
          const marcada = await tx.expenseInvoice.updateMany({
            // updatedAt: tampoco si la han corregido entretanto (el asiento saldria con los importes leidos antes).
            where: { id: invoiceId, companyId, updatedAt: factura.updatedAt, estado: { notIn: ['ACCOUNTED', 'ANULADA', 'DRAFT'] } },
            data: { estado: 'ACCOUNTED' },
          });
          if (marcada.count !== 1) {
            throw conflict('La factura ha cambiado mientras se contabilizaba (la han modificado, la han anulado o ya está contabilizada). Vuelve a cargarla.');
          }
          const datos = await datosContablesGastoConSubcuenta(tx, companyId, factura, factura.supplier, { estadoAsiento: 'POSTED', cuentaAcreedor }, { subcuenta, nombresCuentas });
          const asiento = await accountingEngineService.contabilizarFacturaGasto(
            companyId,
            invoiceId,
            // Fecha ya comprobada arriba, dentro de esta transaccion.
            { ...datos, sinLibroIva, fechaComprobada: true },
            tx,
          );

          // D37: el rastro, en la misma transacción que el asiento y la marca de la factura.
          await registrarAuditoriaEnTransaccion(tx, {
            userId: 'SYSTEM',
            companyId,
            action: 'CONTABILIZAR_FACTURA_GASTO_AUTO',
            resourceType: 'ExpenseInvoice',
            resourceId: invoiceId,
            meta: { journalEntryId: asiento.asientoId, modo: mode },
          });

          return asiento;
        });
      });

      return {
        journalEntryId: result.asientoId,
        estado: 'POSTED',
        advertencias: [],
      };
    } catch (err) {
      if (err instanceof Error && 'statusCode' in err) throw err;
      throw (
        errorFalloBD(err, QUE_HACER_CONTABILIZAR, `contabilizar la factura de gasto ${invoiceId}`) ??
        err
      );
    }
  }

  /**
   * Aprobar un asiento (PENDING_REVIEW → POSTED)
   *
   * Transiciona un asiento a estado definitivo.
   * Validaciones finales:
   * - Asiento en PENDING_REVIEW
   * - Debe = Haber
   * - Todas las cuentas existen y activas
   */
  async aprobarAsiento(
    companyId: string,
    journalEntryId: string,
    userId: string,
    observaciones?: string,
    /** confirmaRectificar303: la pantalla lo manda tras el 409 rectificar_303 (abono que reduce el IVA de un 303 presentado). */
    opciones: { confirmaRectificar303?: boolean } = {},
  ): Promise<{
    journalEntryId: string;
    estado: 'POSTED';
    contabilizadoEn: Date;
  }> {
    try {
      // Obtener asiento
      const asiento = await prisma.journalEntry.findFirst({
        where: { id: journalEntryId, companyId },
        include: { lineas: true },
      });

      if (!asiento) {
        throw notFound(`Asiento ${journalEntryId} no encontrado.`);
      }

      // Validar estado: los asientos AUTO se crean en DRAFT y los MANUAL en
      // PENDING_REVIEW; ambos son aprobables (mismo criterio que ajustarLineaAsiento).
      if (asiento.estado === 'SUSTITUIDO') throw conflict(TEXTO_SUSTITUIDO, { estado: asiento.estado });
      if (!['DRAFT', 'PENDING_REVIEW'].includes(asiento.estado)) {
        throw badRequest(
          `No se puede aprobar un asiento en estado ${asiento.estado}. Solo se pueden aprobar asientos en DRAFT o PENDING_REVIEW.`
        );
      }
      // D13: el borrador de amortización tiene que seguir siendo el de un cálculo en vigor de esta
      // empresa. Uno suelto (de cuando dos cálculos seguidos creaban cada uno el suyo, B9-2-03) no
      // se aprueba: contaría el gasto dos veces.
      if (await esAmortizacionSuelta(companyId, asiento)) {
        throw conflict(TEXTO_AMORTIZACION_SUELTA, {
          codigo: 'AMORTIZACION_SIN_CALCULO',
        });
      }

      // Un borrador (p. ej. del lector) no pasa a definitivo en un mes bloqueado
      // ni en un ejercicio cerrado. El de una factura de gasto tampoco en un
      // periodo con el 303 (o el 111/115) ya presentado; para ese, un 409 que
      // lleva a la factura: su fecha de registro (si se recibio mas tarde) se
      // cambia, la fecha que puso el proveedor no.
      const fechaAsiento = asiento.fecha.toISOString().slice(0, 10);
      // Un año llevado por la gestoria es de solo lectura, tambien para los borradores.
      await exigirFechaContabilizable(companyId, fechaAsiento);
      const gasto =
        asiento.origen === 'FACTURA_GASTO' && asiento.invoiceId
          ? await prisma.expenseInvoice.findFirst({
              where: { id: asiento.invoiceId, companyId },
              select: {
                tipoGasto: true,
                retencionTotal: true,
                ivaTotal: true,
                esRectificativa: true,
                fechaImputacionIva: true,
                rectificar303ConfirmadoEn: true,
                fechaEmision: true,
                fechaRegistro: true,
              },
            })
          : null;
      // El 409 del borrador de una factura de gasto cuyo periodo no admite apuntes. campo y facturaId: la
      // pantalla abre la factura con «¿La recibiste más tarde?» desplegado. Si el mes solo esta bloqueado
      // (no presentado), la factura puede ser de ese mes: se dice como desbloquearlo.
      const errorPeriodoGasto = async (motivo: string, db: ClienteBD | TransaccionBD = prisma) => {
        const periodo = await periodoNoAbierto(companyId, fechaAsiento, db);
        const siTeLlego = !periodo
          ? ''
          : periodo.motivo === 'periodo_bloqueado'
            ? ' Si te llegó en ese mes, desbloquéalo antes en Configuración > Ejercicios y periodos.'
            : ' Si te llegó en ese periodo, consúltalo con tu asesor: está cerrado.';
        return conflict(
          `${motivo}. Si la factura te llegó más tarde, ábrela y pon la fecha de recepción en «¿La recibiste más tarde?». Después aprueba el asiento.${siTeLlego}`,
          { campo: 'fechaRegistro', facturaId: asiento.invoiceId },
        );
      };
      // Abono que reduce el IVA de un 303 ya presentado, confirmado ahora (seccion 11): se guarda la marca al aprobar.
      let confirmado303: BloqueoPeriodo | null = null;
      if (gasto && asiento.invoiceId) {
        // El 303, con la fecha de su IVA (la de la original en una ERROR_IVA que reduce). Una compra
        // intracomunitaria con el IVA en un periodo de la gestoria ya se confirmo al leerla: cuenta su fecha.
        const fechaIva = gasto.esRectificativa ? (gasto.fechaImputacionIva ?? fechaAsiento) : fechaAsiento;
        const b = await bloqueoPeriodoGasto(companyId, fechaAsiento, retencionDe(gasto), fechaIva, abonoReduceIva(gasto));
        const abonoQueReduce = b?.modelo === '303' && abonoReduceIva(gasto);
        if (b && abonoQueReduce && !(await confirmacion303Vigente(companyId, gasto))) {
          if (!opciones.confirmaRectificar303) {
            throw conflict(textoRectificar303(b.motivo, !!gasto.fechaImputacionIva), {
              ...detallesRectificar303(b, gasto.fechaImputacionIva ? 'rectificativa' : 'fechaRegistro'),
              facturaId: asiento.invoiceId,
            });
          }
          confirmado303 = b;
        }
        const motivo = b && !abonoQueReduce ? b.motivo : null;
        if (motivo) throw await errorPeriodoGasto(motivo);
      } else {
        await comprobarFechaAbierta(companyId, fechaAsiento, 'aprobar el asiento');
      }
      await prepararBloqueoFecha(companyId, fechaAsiento);
      // El borrador de una factura de gasto tiene sus propias reglas de periodo (arriba): lo presentado
      // se mira solo fuera, pero el mes y el ejercicio abiertos los exigen siempre (bloqueoPeriodoGasto
      // empieza por comprobarFechaAbierta), asi que dentro se vuelven a mirar como en los demas
      // borradores (B9-2-02-R3), con su mismo 409.
      const esBorradorDeGasto = !!(gasto && asiento.invoiceId);

      // Validar debe = haber
      const totalDebe = asiento.lineas.reduce((s, l) => s + (l.debe || 0), 0);
      const totalHaber = asiento.lineas.reduce((s, l) => s + (l.haber || 0), 0);
      if (!cuadraEnCentimos(totalDebe, totalHaber)) {
        throw badRequest(
          `Asiento desequilibrado: debe ${totalDebe} ≠ haber ${totalHaber}. Contacta al equipo de soporte.`
        );
      }
      // Asiento manual (MC-01): la misma forma que al crearlo (el PATCH de una linea admite negativos y debe y haber a la vez).
      if (esAsientoManual(asiento)) {
        validarAsientoManual({
          fecha: fechaAsiento,
          descripcion: asiento.descripcion,
          lineas: asiento.lineas.map((l) => ({ cuenta: l.accountCode, debe: Number(l.debe), haber: Number(l.haber), concepto: l.referencia })),
        });
      }

      // Borradores de amortizacion creados antes de que el alta del bien dejara sus cuentas en el plan (MC-05).
      if (asiento.origen === 'AMORTIZACION') {
        const cuentas = asiento.lineas.map((l) => l.accountCode).filter((c) => /^(28|68)\d/.test(c));
        if (cuentas.length) {
          await asegurarPlanContableEmpresa(companyId);
          await prisma.$transaction((tx) => asegurarCuentasDelPgc(tx, companyId, cuentas.map((codigo) => ({ codigo }))));
        }
      }

      // Validar todas las cuentas existen y están activas
      for (const linea of asiento.lineas) {
        const cuenta = await prisma.chartOfAccounts.findFirst({
          where: {
            companyId,
            codigo: linea.accountCode,
          },
        });
        if (!cuenta) {
          throw badRequest(
            `Cuenta PGC ${linea.accountCode} no encontrada. No se puede contabilizar.`
          );
        }
        if (!cuenta.activo) {
          throw badRequest(
            `Cuenta PGC ${linea.accountCode} está inactiva. Solicita a tu asesor que la active.`
          );
        }
      }

      // Originales de la app de un abono del lector: se bloquean con el abono al aprobarlo.
      const originalesAbono =
        asiento.origen === 'FACTURA_GASTO' && asiento.invoiceId
          ? (
              await prisma.expenseInvoiceRectificada.findMany({
                where: { companyId, rectificativaId: asiento.invoiceId, originalId: { not: null } },
                select: { originalId: true },
              })
            ).map((e) => e.originalId as string)
          : [];

      // Actualizar estado. Si es el borrador de una factura de gasto del lector,
      // la factura pasa a contabilizada en la misma transaccion.
      const ahora = new Date();
      await prisma.$transaction(async (tx) => {
        // Lo primero, antes de leer nada: la factura y sus originales bloqueadas
        // (en orden de id, como el alta y los pagos). Si no, la compensacion se
        // calculaba con una foto de antes de un pago confirmado mientras tanto y
        // la original quedaba pagada dos veces.
        // En READ COMMITTED (B8-TIDB-03): en TiDB, si no, lo que se lee despues del bloqueo es la foto del
        // inicio de la transaccion y la que espera no ve el pago que la otra acaba de confirmar.
        // B9-2-02: y antes que eso, la fecha otra vez, con el ejercicio y el mes bloqueados: si los
        // cerraron o bloquearon despues de la comprobacion de arriba, el borrador no pasa a definitivo.
        if (!esBorradorDeGasto) await bloquearYComprobarFechaAbierta(tx, companyId, fechaAsiento, 'aprobar el asiento');
        else {
          await bloquearYComprobarFechaAbierta(tx, companyId, fechaAsiento).catch(async (e: unknown) => {
            // Mes bloqueado o ejercicio cerrado (400): el motivo, como lo da bloqueoPeriodoGasto. El año de la gestoria (409) sigue igual.
            if (!(e instanceof Error) || (e as { statusCode?: number }).statusCode !== 400) throw e;
            throw await errorPeriodoGasto(e.message.replace(/: no se pueden añadir asientos con esa fecha\.?$/, '').replace(/\.$/, ''), tx);
          });
        }
        if (asiento.origen === 'FACTURA_GASTO' && asiento.invoiceId) await bloquearFacturasGasto(tx, [asiento.invoiceId, ...originalesAbono]);
        // Solo si sigue sin aprobar: dos aprobaciones a la vez no pasan las dos.
        const aprobado = await tx.journalEntry.updateMany({
          where: { id: journalEntryId, companyId, estado: { in: ['DRAFT', 'PENDING_REVIEW'] } },
          data: {
            estado: 'POSTED',
            updatedAt: ahora,
          },
        });
        if (aprobado.count !== 1) throw conflict('El asiento ya está aprobado.');
        if (asiento.origen === 'FACTURA_GASTO') {
          await tx.expenseInvoice.updateMany({
            where: { id: asiento.invoiceId ?? '', companyId, estado: 'DRAFT' },
            data: { estado: 'ACCOUNTED', ...(confirmado303 ? { rectificar303ConfirmadoEn: ahora.toISOString() } : {}) },
          });
          // Un abono del lector resta de lo pendiente de su original al aprobarlo.
          if (asiento.invoiceId) await crearCompensacionesAuto(tx, companyId, asiento.invoiceId, { userId });
        }
        // D37: el rastro (y la marca del 303 que hay que rectificar), en la misma transacción. Si no se
        // puede grabar, el asiento sigue sin aprobar.
        await registrarAuditoriaEnTransaccion(tx, {
          userId,
          companyId,
          action: 'APROBAR_ASIENTO',
          resourceType: 'JournalEntry',
          resourceId: journalEntryId,
          meta: { observaciones },
        });
        if (confirmado303 && gasto && asiento.invoiceId) await marcarRectificar303(companyId, asiento.invoiceId, confirmado303, Number(gasto.ivaTotal), userId, tx);
      }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });

      return {
        journalEntryId,
        estado: 'POSTED',
        contabilizadoEn: ahora,
      };
    } catch (err) {
      if (err instanceof Error && 'statusCode' in err) {
        throw err;
      }
      throw (
        errorFalloBD(err, QUE_HACER_APROBAR, `aprobar el asiento ${journalEntryId}`) ??
        err
      );
    }
  }

  /**
   * Obtener asiento con contexto completo
   *
   * Retorna:
   * - Asiento + líneas
   * - Factura asociada
   * - Validaciones (debe=haber, cuentas, etc.)
   * - Permisos (permitidoAprobar, permitidoAjustar)
   *
   * D22: con un `lector` sin Nóminas, un asiento de nómina responde como si no
   * existiera y el id de uno agrupado («nominas-...») da el del mes. Sin lector
   * (usos internos) no se tapa nada: la RUTA lo pasa siempre.
   */
  async obtenerAsientoDetallado(
    companyId: string,
    journalEntryId: string,
    lector?: LectorContable,
  ): Promise<{
    asiento: any;
    lineas: any[];
    factura?: any;
    validaciones: {
      cuadrado: boolean;
      errores: string[];
      advertencias: string[];
    };
    permitidoAprobar: boolean;
    permitidoAjustar: boolean;
    esManual: boolean;
    permitidoEditar: boolean;
    permitidoAnular: boolean;
    /** Original de un asiento manual anulado con contraasiento: el contraasiento. */
    anuladoPor?: { id: string; numeroAsiento: string } | null;
  }> {
    try {
      const sinNominas = lector?.verNominas === false;
      const agrupado = sinNominas ? await detalleAgrupado(companyId, journalEntryId) : null;
      if (agrupado) return agrupado;

      const leido = await prisma.journalEntry.findFirst({
        where: { id: journalEntryId, companyId },
        include: { lineas: true },
      });

      if (!leido || (sinNominas && esAsientoDeNomina(aAsientoInforme(leido)))) {
        throw notFound(`Asiento ${journalEntryId} no encontrado.`);
      }
      const { lineas, fundidas } = sinNominas ? lineasSinTrabajador(leido) : { lineas: leido.lineas, fundidas: false };
      const asiento = { ...leido, lineas };

      // Obtener factura asociada buscando en la tabla correcta según invoiceType
      let factura: any = null;
      // El invoiceId de la anulacion de un asiento manual es el id del asiento anulado, no de una factura.
      if (asiento.invoiceId && !(asiento.invoiceType ?? '').startsWith(TIPO_MANUAL)) {
        if (asiento.invoiceType === 'GASTO' || asiento.origen === 'FACTURA_GASTO') {
          factura = await prisma.expenseInvoice.findUnique({
            where: { id: asiento.invoiceId },
            include: { supplier: true },
          });
        } else {
          factura = await prisma.incomeInvoice.findUnique({
            where: { id: asiento.invoiceId },
            include: { customer: true },
          });
        }
      }

      // Validar debe = haber
      const totalDebe = asiento.lineas.reduce((s: number, l: any) => s + (l.debe || 0), 0);
      const totalHaber = asiento.lineas.reduce((s: number, l: any) => s + (l.haber || 0), 0);
      const cuadrado = cuadraEnCentimos(totalDebe, totalHaber);

      const errores: string[] = [];
      if (!cuadrado) {
        errores.push(
          `Asiento desequilibrado: debe ${totalDebe} ≠ haber ${totalHaber}`
        );
      }

      // Asiento manual (MC-01): se corrige mientras es borrador y se anula (borrador o contabilizado).
      const esManual = esAsientoManual(asiento);
      const enBorrador = ['DRAFT', 'PENDING_REVIEW'].includes(asiento.estado);
      // D13: el borrador de amortización suelto no se aprueba; solo se anula.
      const amortizacionSuelta = enBorrador && (await esAmortizacionSuelta(companyId, asiento));
      if (amortizacionSuelta) errores.push(TEXTO_AMORTIZACION_SUELTA);
      const anuladoPor =
        asiento.invoiceType === TIPO_MANUAL_ANULADO
          ? await prisma.journalEntry.findFirst({
              where: { companyId, invoiceType: TIPO_MANUAL_ANULACION, invoiceId: asiento.id },
              select: { id: true, numeroAsiento: true },
            })
          : undefined;

      return {
        asiento,
        lineas: asiento.lineas,
        factura,
        validaciones: {
          cuadrado,
          errores,
          advertencias: [],
        },
        esManual,
        // Con las líneas de los trabajadores fundidas (D22) no se edita: se perdería el detalle de cada uno.
        permitidoEditar: esManual && !fundidas && ['DRAFT', 'PENDING_REVIEW'].includes(asiento.estado),
        // D13: también el borrador de amortización suelto, que no tiene otra salida.
        permitidoAnular: esManual ? enBorrador || asiento.estado === 'POSTED' : amortizacionSuelta,
        ...(anuladoPor !== undefined ? { anuladoPor } : {}),
        // Lo mismo que acepta aprobarAsiento.
        permitidoAprobar: enBorrador && !amortizacionSuelta,
        permitidoAjustar: !fundidas && ['DRAFT', 'PENDING_REVIEW'].includes(asiento.estado),
        ...(asiento.estado === 'SUSTITUIDO' ? { estadoTexto: ESTADO_SUSTITUIDO } : {}),
      };
    } catch (err) {
      if (err instanceof Error && 'statusCode' in err) {
        throw err;
      }
      // Un fallo de la base de datos, con la causa en castellano (503), no con el texto de Prisma.
      throw (
        errorFalloBD(err, QUE_HACER_VER_ASIENTO, `abrir el asiento ${journalEntryId}`) ??
        err
      );
    }
  }

  /**
   * Listar asientos con filtros (modo antiguo, sin paginar): un array con las
   * lineas completas y, como mucho, MAX_LISTADO_SIN_PAGINAR asientos (CAL-03).
   *
   * Filtros:
   * - estado (uno) o estados (varios): DRAFT, PENDING_REVIEW, POSTED, REVERSED...
   * - desde/hasta: rango de fechas de dia completo (hasta entra entero); o
   *   desde/hastaExcl ya calculados (consultaListadoAsientos)
   * - origen: FACTURA_INGRESO, FACTURA_GASTO, etc.
   */
  async listarAsientos(companyId: string, filtros: FiltrosListarAsientos): Promise<any[]> {
    return (await this.listarAsientosConTope(companyId, filtros)).asientos;
  }

  /**
   * El listado sin paginar y si se ha recortado: pide un asiento mas del tope
   * para saberlo sin contar (con justo `max` asientos no esta recortado).
   * D22: con un `lector` sin Nóminas, las nóminas van agrupadas por mes, en su fecha.
   */
  async listarAsientosConTope(
    companyId: string,
    filtros: FiltrosListarAsientos,
    max: number = MAX_LISTADO_SIN_PAGINAR,
    lector?: LectorContable,
  ): Promise<{ asientos: any[]; recortado: boolean }> {
    try {
      const sinNominas = lector?.verNominas === false ? await listadoSinNominas(companyId, filtros) : null;
      // Con await: si no, un fallo de la consulta no pasaba por este catch.
      const asientos = await prisma.journalEntry.findMany({
        where: sinNominas?.where ?? whereListado(companyId, filtros),
        include: { lineas: true },
        orderBy: [{ fecha: 'desc' }, { id: 'desc' }],
        take: max + 1,
      });
      if (sinNominas) {
        const reales = (await conNumeroOrden(companyId, asientos)).map((a) => ({ ...a, lineas: lineasSinTrabajador(a).lineas }));
        const todos = [...sinNominas.agrupados, ...reales].sort((a, b) => b.fecha.getTime() - a.fecha.getTime());
        return { asientos: todos.slice(0, max), recortado: todos.length > max };
      }
      const recortado = asientos.length > max;
      // MC-06: Nº correlativo del ejercicio en los contabilizados.
      return { asientos: await conNumeroOrden(companyId, recortado ? asientos.slice(0, max) : asientos), recortado };
    } catch (err) {
      throw (
        errorFalloBD(err, QUE_HACER_LISTAR_ASIENTOS, 'listar los asientos') ??
        err
      );
    }
  }

  /**
   * Listado paginado ({ items, total, limit, offset, page }, como
   * proveedoresService.list). Primero los que esperan aprobacion: el orden por
   * estado (DRAFT < PENDING_REVIEW < POSTED < REVERSED...) y, dentro, de mas
   * nuevo a mas antiguo; el id desempata para que las paginas no se solapen.
   * Las lineas llevan solo debe y haber: es lo unico que suma la pantalla.
   *
   * D22: con un `lector` sin Nóminas, las nóminas agrupadas por mes van al final,
   * detrás de los demás asientos: así las páginas y el total son exactos.
   */
  async listarAsientosPagina(companyId: string, filtros: FiltrosListarAsientos, pagina: PaginationParams, lector?: LectorContable) {
    try {
      if (lector?.verNominas === false) {
        const { where, agrupados } = await listadoSinNominas(companyId, filtros);
        const [reales, numReales] = await Promise.all([
          prisma.journalEntry.findMany({
            where,
            orderBy: [{ estado: 'asc' }, { fecha: 'desc' }, { id: 'desc' }],
            skip: pagina.offset,
            take: pagina.limit,
            include: { lineas: true },
          }),
          prisma.journalEntry.count({ where }),
        ]);
        const soloImportes = (lineas: Array<{ debe: unknown; haber: unknown }>) => lineas.map(({ debe, haber }) => ({ debe, haber }));
        const items = [
          ...(await conNumeroOrden(companyId, reales)).map((a) => ({ ...a, lineas: soloImportes(lineasSinTrabajador(a).lineas) })),
          ...agrupados
            .slice(Math.max(0, pagina.offset - numReales), Math.max(0, pagina.offset + pagina.limit - numReales))
            .map((a) => ({ ...a, lineas: soloImportes(a.lineas) })),
        ];
        return { items, total: numReales + agrupados.length, limit: pagina.limit, offset: pagina.offset, page: pagina.page };
      }
      const where = whereListado(companyId, filtros);
      const [items, total] = await Promise.all([
        prisma.journalEntry.findMany({
          where,
          orderBy: [{ estado: 'asc' }, { fecha: 'desc' }, { id: 'desc' }],
          skip: pagina.offset,
          take: pagina.limit,
          include: { lineas: { select: { debe: true, haber: true } } },
        }),
        prisma.journalEntry.count({ where }),
      ]);
      // MC-06: Nº correlativo del ejercicio en los contabilizados.
      return { items: await conNumeroOrden(companyId, items), total, limit: pagina.limit, offset: pagina.offset, page: pagina.page };
    } catch (err) {
      throw (
        errorFalloBD(err, QUE_HACER_LISTAR_ASIENTOS, 'listar los asientos') ??
        err
      );
    }
  }

  /**
   * Ajustar línea de asiento (cambiar cuenta, debe/haber)
   *
   * Restricciones:
   * - Solo si asiento en DRAFT o PENDING_REVIEW
   * - Después de ajuste, debe = haber (validación)
   * - Auditoría del cambio
   */
  async ajustarLineaAsiento(
    companyId: string,
    journalEntryId: string,
    lineId: string,
    cambios: { accountCode?: string; debe?: number; haber?: number },
    userId: string,
  ): Promise<{
    lineaActualizada: any;
    asientoValidado: boolean;
  }> {
    try {
      // Obtener asiento
      const asiento = await prisma.journalEntry.findFirst({
        where: { id: journalEntryId, companyId },
        include: { lineas: true },
      });

      if (!asiento) {
        throw notFound(`Asiento ${journalEntryId} no encontrado.`);
      }

      // Validar que la línea pertenece a este asiento
      const lineaExiste = asiento.lineas.some((l) => l.id === lineId);
      if (!lineaExiste) {
        throw notFound(`Línea ${lineId} no pertenece a este asiento.`);
      }

      // Validar estado
      if (asiento.estado === 'SUSTITUIDO') throw conflict(TEXTO_SUSTITUIDO, { estado: asiento.estado });
      if (!['DRAFT', 'PENDING_REVIEW'].includes(asiento.estado)) {
        throw badRequest(
          `No se puede ajustar un asiento en estado ${asiento.estado}. Solo se pueden ajustar asientos en DRAFT o PENDING_REVIEW.`
        );
      }

      // Solo cuenta, debe y haber. La cuenta tiene que existir y estar activa en
      // el plan (su nombre pasa a la linea); la de un cliente o proveedor, del
      // mismo tercero (problemaCuentaTercero).
      const linea = asiento.lineas.find((l) => l.id === lineId)!;
      const data: { accountCode?: string; accountName?: string; debe?: number; haber?: number } = {};
      if (cambios.accountCode !== undefined && String(cambios.accountCode).trim() !== linea.accountCode) {
        const codigo = String(cambios.accountCode).trim();
        if (/^\d{1,2}$/.test(codigo)) {
          throw badRequest(`La ${codigo} es un grupo o subgrupo del plan y no lleva apuntes: elige una cuenta de 3 o más dígitos.`);
        }
        const cuenta = codigo ? await prisma.chartOfAccounts.findFirst({ where: { companyId, codigo }, select: { nombre: true, activo: true } }) : null;
        if (!cuenta) throw badRequest(`La cuenta ${codigo || '(vacía)'} no está en el plan contable de la empresa.`);
        if (!cuenta.activo) throw badRequest(`La cuenta ${codigo} está desactivada en el plan contable.`);
        const problema = await problemaCuentaTercero(companyId, asiento, lineId, linea.accountCode, codigo);
        if (problema) throw badRequest(problema);
        data.accountCode = codigo;
        data.accountName = cuenta.nombre.slice(0, 190);
      }
      for (const campo of ['debe', 'haber'] as const) {
        if (cambios[campo] === undefined) continue;
        const n = Number(cambios[campo]);
        if (!Number.isFinite(n)) throw badRequest(`El ${campo} no es un número.`);
        data[campo] = Math.round(n * 100) / 100;
      }
      // D12: en un borrador que no es manual, la línea que resulta no lleva importes negativos ni
      // debe y haber a la vez. Solo si la petición toca un importe: el cambio de cuenta de un
      // borrador antiguo no se bloquea. El manual se valida entero al aprobarlo (validarAsientoManual).
      if (!esAsientoManual(asiento) && (data.debe !== undefined || data.haber !== undefined)) {
        const debe = data.debe ?? Number(linea.debe);
        const haber = data.haber ?? Number(linea.haber);
        if (debe < 0 || haber < 0) {
          throw badRequest('La línea no puede llevar un importe negativo: pásalo al otro lado (debe o haber).', { campo: debe < 0 ? 'debe' : 'haber' });
        }
        if (aCentimos(debe) !== 0 && aCentimos(haber) !== 0) {
          throw badRequest('La línea lleva importe al debe y al haber a la vez: deja uno de los dos a cero.', { campo: data.haber !== undefined ? 'haber' : 'debe' });
        }
      }

      // Debe = haber con el cambio aplicado, ANTES de guardarlo (antes se
      // guardaba y luego se avisaba, y el asiento quedaba descuadrado).
      const conCambio = asiento.lineas.map((l) => (l.id === lineId ? { ...l, ...data } : l));
      const totalDebe = conCambio.reduce((s, l) => s + (l.debe || 0), 0);
      const totalHaber = conCambio.reduce((s, l) => s + (l.haber || 0), 0);
      const cuadrado = cuadraEnCentimos(totalDebe, totalHaber);
      if (!cuadrado) {
        throw badRequest(
          `Ajuste desequilibra el asiento: debe ${totalDebe} ≠ haber ${totalHaber}`
        );
      }

      // Actualizar línea. B9-2-04: con el asiento bloqueado y su estado releido, porque
      // entre la lectura de arriba y esta escritura pueden haberlo aprobado (o anulado) y
      // quedaba un asiento definitivo con la linea cambiada despues. El estado sale de la
      // propia lectura con bloqueo, que da lo ultimo confirmado tambien en TiDB.
      const lineaActualizada = await prisma.$transaction(async (tx) => {
        const [ahora] = await tx.$queryRaw<Array<{ estado: string }>>`
          SELECT estado FROM JournalEntry WHERE id = ${journalEntryId} AND companyId = ${companyId} FOR UPDATE`;
        if (!ahora) throw notFound(`Asiento ${journalEntryId} no encontrado.`);
        if (ahora.estado === 'SUSTITUIDO') throw conflict(TEXTO_SUSTITUIDO, { estado: ahora.estado });
        if (!['DRAFT', 'PENDING_REVIEW'].includes(ahora.estado)) {
          throw badRequest(
            `No se puede ajustar un asiento en estado ${ahora.estado}. Solo se pueden ajustar asientos en DRAFT o PENDING_REVIEW.`
          );
        }
        // D39: la línea tal como está ahora, ya con el asiento bloqueado: es el «antes» del rastro.
        const anterior = await tx.journalEntryLine.findFirst({ where: { id: lineId, entryId: journalEntryId, companyId } });
        if (!anterior) throw notFound(`Línea ${lineId} no pertenece a este asiento.`);
        const actualizada = await tx.journalEntryLine.update({
          where: { id: lineId },
          data,
        });
        const foto = (l: typeof actualizada) => ({ accountCode: l.accountCode, accountName: l.accountName, debe: Number(l.debe), haber: Number(l.haber) });
        // D37: el rastro, en la misma transacción. Si no se puede grabar, la línea no cambia.
        // D39: además de lo pedido (`cambios`), de qué asiento era y qué había antes y después.
        await registrarAuditoriaEnTransaccion(tx, {
          userId,
          companyId,
          action: 'AJUSTAR_LINEA_ASIENTO',
          resourceType: 'JournalEntryLine',
          resourceId: lineId,
          meta: {
            cambios,
            journalEntryId,
            numeroAsiento: asiento.numeroAsiento,
            origen: asiento.origen,
            antes: foto(anterior),
            despues: foto(actualizada),
          },
        });
        return actualizada;
      });

      return {
        lineaActualizada,
        asientoValidado: cuadrado,
      };
    } catch (err) {
      if (err instanceof Error && 'statusCode' in err) {
        throw err;
      }
      throw (
        errorFalloBD(err, QUE_HACER_AJUSTAR_LINEA, `ajustar la línea ${lineId} del asiento ${journalEntryId}`) ??
        err
      );
    }
  }
}

export const accountingEngineController = new AccountingEngineController();
