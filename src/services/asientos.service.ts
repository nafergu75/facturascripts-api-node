import { getFsClientForCompany, FsClient } from './facturascripts-client';
import { prisma, type TransaccionBD } from '../config/database';
import { aCentimos } from '../utils/money';
import { ReglasContablesEmpresa } from '../domain/reglas-contables.model';
import { obtenerReglas } from './reglasContables.service';
import { FacturaContable, LineaFacturaContable } from '../domain/factura.model';
import { AsientoContableGenerado } from '../domain/asiento.model';
import {
  generarAsientoVentaDesdeFactura,
  generarAsientoCompraDesdeFactura,
} from './contabilidadReglas.service';
import { badRequest, notFound } from '../utils/http-errors';
import { exigirFechaContabilizable } from './periodos.service';
import { crearVencimientos, generarVencimientosDesdeFactura } from './vencimientos.service';

const round2 = (n: number): number => Math.round((n + Number.EPSILON) * 100) / 100;

/** Recurso FS de documento y de lineas, y campo del tercero, segun tipo. */
const DOC_MAP = {
  venta: { doc: 'facturaclientes', lineas: 'lineafacturaclientes', tercero: 'codcliente' },
  compra: { doc: 'facturaproveedores', lineas: 'lineafacturaproveedores', tercero: 'codproveedor' },
} as const;

/**
 * PASO 1 — Lee la factura completa de FacturaScripts (cabecera + lineas) y la
 * convierte al modelo contable (FacturaContable) con base e IVA por linea.
 */
async function leerFacturaContable(
  fs: FsClient,
  facturaId: string,
  tipo: 'venta' | 'compra',
): Promise<{ factura: FacturaContable; header: Record<string, unknown> }> {
  const map = DOC_MAP[tipo];

  const header = (await fs.getOne(map.doc, facturaId)) as Record<string, unknown>;
  if (!header || header.idfactura === undefined) {
    throw notFound('Factura no encontrada en FacturaScripts.');
  }

  const { items } = await fs.listWithMeta(map.lineas, {
    'filter[idfactura]': facturaId,
    limit: 1000,
  });

  const factura = construirFacturaContable(header, items as Array<Record<string, unknown>>, tipo, facturaId);
  return { factura, header };
}

/**
 * Construye una FacturaContable a partir de cabecera + lineas YA LEIDAS (puro,
 * sin peticiones). Reutilizado por leerFacturaContable y por el calculo fiscal
 * en lote (sin N+1). Nombres de campos VERIFICADOS contra el codigo fuente de
 * FacturaScripts (Core/Model/Base/BusinessDocument[Line].php): cabecera
 * dtopor1/dtopor2/coddivisa/tasaconv (totaleuros = total / tasaconv); linea
 * pvptotal/pvpunitario/iva/irpf/recargo.
 */
export function construirFacturaContable(
  header: Record<string, unknown>,
  items: Array<Record<string, unknown>>,
  tipo: 'venta' | 'compra',
  facturaId: string,
): FacturaContable {
  const map = DOC_MAP[tipo];

  // Hallazgo 5: descuento GLOBAL de cabecera (dtopor1/dtopor2).
  const dtoPor1 = Number(header.dtopor1 ?? 0);
  const dtoPor2 = Number(header.dtopor2 ?? 0);
  const factorDtoGlobal = (1 - dtoPor1 / 100) * (1 - dtoPor2 / 100);

  // Hallazgo 6: divisa -> EUR. FS: totaleuros = total / tasaconv.
  const divisaOriginal = (header.coddivisa as string) ?? 'EUR';
  const tipoCambio = Number(header.tasaconv ?? 1) || 1;
  const factorDivisa = divisaOriginal === 'EUR' ? 1 : tipoCambio;

  const lineas: LineaFacturaContable[] = items.map((l) => {
    const baseBruta = Number(l.pvptotal ?? 0); // neto de linea (tras dto de linea)
    const baseImponible = round2((baseBruta * factorDtoGlobal) / factorDivisa); // dto global + EUR
    const tipoIva = Number(l.iva ?? 0);
    const tipoIrpf = Number(l.irpf ?? 0); // Hallazgo 4
    const tipoRecargo = Number(l.recargo ?? 0); // Hallazgo 4
    return {
      productoCodigo: (l.referencia as string) ?? undefined,
      descripcion: (l.descripcion as string) ?? '',
      cantidad: Number(l.cantidad ?? 0),
      precioUnitario: round2(Number(l.pvpunitario ?? 0) / factorDivisa),
      tipoIva,
      baseImponible,
      importeIva: round2((baseImponible * tipoIva) / 100),
      irpf: tipoIrpf,
      importeIrpf: round2((baseImponible * tipoIrpf) / 100),
      recargoEquivalencia: tipoRecargo,
      importeRecargo: round2((baseImponible * tipoRecargo) / 100),
    };
  });

  const totalBase = round2(lineas.reduce((a, l) => a + l.baseImponible, 0));
  const totalIva = round2(lineas.reduce((a, l) => a + (l.importeIva ?? 0), 0));
  const totalIrpf = round2(lineas.reduce((a, l) => a + (l.importeIrpf ?? 0), 0));
  const totalRecargo = round2(lineas.reduce((a, l) => a + (l.importeRecargo ?? 0), 0));

  return {
    idFactura: (header.codigo as string) ?? facturaId,
    tipo,
    codigoTercero: (header[map.tercero] as string) ?? '',
    fecha: (header.fecha as string) ?? '',
    formaPago: (header.codpago as string) ?? '',
    lineas,
    totalBase,
    totalIva,
    totalIrpf,
    totalRecargo,
    // Total a pagar: base + IVA + recargo - retencion IRPF.
    totalFactura: round2(totalBase + totalIva + totalRecargo - totalIrpf),
    divisaOriginal,
    tipoCambio,
  };
}

/**
 * Hallazgo 1: desglosa las lineas de IVA de una FacturaContable por tipo, usando
 * la misma fuente que la contabilidad (lineas ya leidas/normalizadas). Reemplaza
 * la reconstruccion del tipo de IVA desde la cabecera (totaliva/neto).
 */
export function obtenerLineasIvaDesdeFactura(
  factura: FacturaContable,
): Array<{ tipoIva: number; base: number; cuota: number }> {
  const porTipo = new Map<number, { base: number; cuota: number }>();
  for (const l of factura.lineas) {
    if (!l.tipoIva || l.tipoIva <= 0) continue; // exentas/0% no llevan cuota
    const acc = porTipo.get(l.tipoIva) ?? { base: 0, cuota: 0 };
    acc.base += l.baseImponible;
    acc.cuota += l.importeIva ?? 0;
    porTipo.set(l.tipoIva, acc);
  }
  return [...porTipo.entries()].map(([tipoIva, acc]) => ({
    tipoIva,
    base: round2(acc.base),
    cuota: round2(acc.cuota),
  }));
}

/** Lee una FacturaContable (cabecera+lineas desglosadas) por su id. Reutilizable. */
export async function cargarFacturaContable(
  companyId: string,
  facturaId: string,
  tipo: 'venta' | 'compra',
): Promise<FacturaContable> {
  const fs = await getFsClientForCompany(companyId);
  const { factura } = await leerFacturaContable(fs, facturaId, tipo);
  return factura;
}

/** Longitud de subcuenta del ejercicio (FS Spanish suele ser 10). */
async function obtenerLongSubcuenta(fs: FsClient, codejercicio: string): Promise<number> {
  const { items } = await fs.listWithMeta('ejercicios', {
    'filter[codejercicio]': codejercicio,
    limit: 1,
  });
  const long = Number((items[0] as Record<string, unknown> | undefined)?.longsubcuenta ?? 10);
  return Number.isFinite(long) && long > 0 ? long : 10;
}

/**
 * Asegura que existe la subcuenta (y su cuenta padre) en el ejercicio, creandolas
 * si hace falta. El codigo logico (ej. "700000") se rellena con ceros a la derecha
 * hasta longsubcuenta. Devuelve { codsubcuenta, idsubcuenta }.
 *
 * NOTA: en produccion el plan contable estaria pre-cargado; este get-or-create
 * hace el flujo autosuficiente sobre una instalacion limpia.
 */
async function asegurarSubcuenta(
  fs: FsClient,
  codejercicio: string,
  codLogico: string,
  longsubcuenta: number,
  descripcion: string,
): Promise<{ codsubcuenta: string; idsubcuenta: number }> {
  const codsubcuenta = codLogico.padEnd(longsubcuenta, '0');

  const existente = await fs.listWithMeta('subcuentas', {
    'filter[codejercicio]': codejercicio,
    'filter[codsubcuenta]': codsubcuenta,
    limit: 1,
  });
  if (existente.items.length) {
    return { codsubcuenta, idsubcuenta: Number((existente.items[0] as Record<string, unknown>).idsubcuenta) };
  }

  // get-or-create cuenta padre (grupo de 3 digitos del PGC)
  const codcuenta = codLogico.substring(0, 3);
  const cuentas = await fs.listWithMeta('cuentas', {
    'filter[codejercicio]': codejercicio,
    'filter[codcuenta]': codcuenta,
    limit: 1,
  });
  let idcuenta: number;
  if (cuentas.items.length) {
    idcuenta = Number((cuentas.items[0] as Record<string, unknown>).idcuenta);
  } else {
    const nuevaCuenta = (await fs.create('cuentas', {
      codejercicio,
      codcuenta,
      descripcion: `Cuenta ${codcuenta}`,
    })) as Record<string, unknown>;
    idcuenta = Number(nuevaCuenta.idcuenta);
  }

  const nuevaSub = (await fs.create('subcuentas', {
    codejercicio,
    codcuenta,
    codsubcuenta,
    idcuenta,
    descripcion,
  })) as Record<string, unknown>;

  return { codsubcuenta, idsubcuenta: Number(nuevaSub.idsubcuenta) };
}

/**
 * Crea en FacturaScripts el asiento contable correspondiente a una factura.
 * Flujo completo (Pasos 1-5):
 *  1. Leer factura (cabecera + lineas) -> FacturaContable.
 *  2. Cargar ReglasContablesEmpresa (TODO: desde BD por empresa; ahora por defecto).
 *  3. Generar el asiento con el motor de reglas (venta/compra).
 *  4. Asegurar las subcuentas implicadas (get-or-create) y mapear los apuntes.
 *  5. Crear la cabecera Asiento y sus Partidas via la API de FacturaScripts.
 *
 * @deprecated FacturaScripts ya no se usa: las facturas se contabilizan con el
 * motor propio (accounting-engine) contra la subcuenta del tercero
 * (services/terceros/subcuentas.ts). Sin llamadores; se borrara en otra tarea.
 */
export async function crearAsientoEnFacturascriptsDesdeFactura(
  companyId: string,
  facturaId: string,
  tipo: 'venta' | 'compra',
): Promise<unknown> {
  const fs = await getFsClientForCompany(companyId);

  // Paso 1
  const { factura } = await leerFacturaContable(fs, facturaId, tipo);

  // Paso 2 — reglas contables de la empresa (BD propia; defaults si no hay)
  const reglas: ReglasContablesEmpresa = await obtenerReglas(companyId);

  // Paso 3
  const asiento: AsientoContableGenerado =
    tipo === 'venta'
      ? generarAsientoVentaDesdeFactura(factura, reglas)
      : generarAsientoCompraDesdeFactura(factura, reglas);

  // Pasos 4-5 — crear el asiento en Prisma (JournalEntry POSTED) desde los apuntes
  const resultado = await crearAsientoConApuntes(companyId, {
    fecha: factura.fecha,
    concepto: asiento.descripcion,
    apuntes: asiento.lineas,
    origen: tipo === 'venta' ? 'FACTURA_INGRESO' : 'FACTURA_GASTO',
    invoiceId: String(factura.idFactura),
    invoiceType: tipo === 'venta' ? 'INGRESO' : 'GASTO',
  });

  // Paso 6 (Hallazgo 2) — vencimientos coherentes con la forma de pago. Lee el
  // plazo real de FS (FormaPago.plazovencimiento/tipovencimiento, verificado en
  // Core/Model/FormaPago.php: vencimiento = fecha + plazo). Media 11.
  let plazoDias = 0;
  if (factura.formaPago) {
    const fp = await fs.listWithMeta('formapagos', { 'filter[codpago]': factura.formaPago, limit: 1 });
    const row = fp.items[0] as Record<string, unknown> | undefined;
    const plazo = Number(row?.plazovencimiento ?? 0);
    const tipoPlazo = String(row?.tipovencimiento ?? 'days');
    plazoDias = tipoPlazo === 'months' ? plazo * 30 : plazo; // aproximacion meses->dias
  }
  const tipoVto = tipo === 'venta' ? 'cobro' : 'pago';
  const vencimientos = await crearVencimientos(
    companyId,
    String(factura.idFactura),
    tipoVto,
    generarVencimientosDesdeFactura(factura, plazoDias),
  );

  return {
    ...resultado,
    resumen: {
      idFactura: factura.idFactura,
      debeTotal: asiento.debeTotal,
      haberTotal: asiento.haberTotal,
      numApuntes: asiento.lineas.length,
      vencimientos: vencimientos.length,
    },
  };
}

/**
 * Hallazgo 2 — crea un asiento de TESORERIA (cobro/pago) a partir de lineas
 * debe/haber (572/570 <-> 430/400). MIGRADO a Prisma: delega en
 * crearAsientoConApuntes con origen TESORERIA (ya no consulta FS).
 */
export async function crearAsientoTesoreria(
  companyId: string,
  params: { fecha: string; descripcion: string; lineas: ApunteAsiento[] },
): Promise<{ asiento: Record<string, unknown>; partidas: unknown[] }> {
  return crearAsientoConApuntes(companyId, {
    fecha: params.fecha,
    concepto: params.descripcion,
    apuntes: params.lineas,
    origen: 'TESORERIA',
  });
}

export interface ApunteAsiento {
  subcuenta: string;
  debe: number;
  haber: number;
  concepto: string;
  /** Referencia de este apunte (el concepto de la linea en el asiento manual); manda sobre la general. */
  referencia?: string;
}

const PREFIJO_ORIGEN: Record<string, string> = {
  TESORERIA: 'TES',
  FACTURA_INGRESO: 'FAC-ING',
  FACTURA_GASTO: 'FAC-GAST',
  CIERRE: 'CIERRE',
  REGULARIZACION: 'REGUL',
  APERTURA: 'APERT',
  AJUSTE_MANUAL: 'AJUSTE',
  NOMINA: 'NOM',
  NOMINA_PAGO: 'NOM-PAG',
  SEG_SOCIAL: 'SS',
};

/**
 * Lo que tiene que cumplir todo asiento antes de grabarse (MC-08): dos apuntes
 * o mas, importes no negativos, cada apunte al debe o al haber (no a los dos),
 * debe = haber al centimo y con importe, y cada cuenta en el plan de la empresa
 * y activa. Los contraasientos (`permitirInactivas`) pueden usar cuentas
 * desactivadas despues: anulan lo que ya estaba apuntado en ellas.
 */
async function validarAsiento(
  db: TransaccionBD,
  companyId: string,
  concepto: string,
  apuntes: ApunteAsiento[],
  permitirInactivas: boolean,
): Promise<void> {
  if (apuntes.length < 2) throw badRequest(`El asiento "${concepto}" necesita al menos dos apuntes.`);
  apuntes.forEach((ap, i) => {
    const n = i + 1;
    if (!Number.isFinite(ap.debe) || !Number.isFinite(ap.haber)) throw badRequest(`El apunte ${n} del asiento "${concepto}" no tiene un importe válido.`);
    if (ap.debe < 0 || ap.haber < 0) throw badRequest(`El apunte ${n} del asiento "${concepto}" tiene un importe negativo: pásalo al otro lado.`);
    if (aCentimos(ap.debe) !== 0 && aCentimos(ap.haber) !== 0) throw badRequest(`El apunte ${n} del asiento "${concepto}" lleva importe al debe y al haber a la vez.`);
    if (!String(ap.subcuenta ?? '').trim()) throw badRequest(`El apunte ${n} del asiento "${concepto}" no tiene cuenta.`);
  });
  const debe = apuntes.reduce((a, ap) => a + aCentimos(ap.debe), 0);
  const haber = apuntes.reduce((a, ap) => a + aCentimos(ap.haber), 0);
  if (debe === 0) throw badRequest(`El asiento "${concepto}" no tiene importes.`);
  if (debe !== haber) {
    throw badRequest(`El asiento "${concepto}" no cuadra: Debe ${(debe / 100).toFixed(2)} y Haber ${(haber / 100).toFixed(2)}.`);
  }
  const codigos = [...new Set(apuntes.map((ap) => ap.subcuenta))];
  const plan = await db.chartOfAccounts.findMany({ where: { companyId, codigo: { in: codigos } }, select: { codigo: true, activo: true } });
  const porCodigo = new Map(plan.map((c) => [c.codigo, c.activo]));
  for (const codigo of codigos) {
    const activo = porCodigo.get(codigo);
    if (activo === undefined) throw badRequest(`La cuenta ${codigo} del asiento "${concepto}" no está en el plan contable de la empresa.`);
    if (!activo && !permitirInactivas) throw badRequest(`La cuenta ${codigo} del asiento "${concepto}" está desactivada en el plan contable.`);
  }
}

/**
 * Siguiente numero de un prefijo dentro de una transaccion: el mayor existente
 * + 1 (no el recuento, que repite numeros si se borra alguno). Se recuerda por
 * transaccion para no releer todos los numeros en cada asiento de un lote.
 * "NOM-PAG-00001" no cuenta para "NOM": su resto no es un numero.
 */
const contadoresTx = new WeakMap<object, Map<string, number>>();
async function siguienteNumeroEnTx(tx: TransaccionBD, companyId: string, prefijo: string): Promise<string> {
  let porPrefijo = contadoresTx.get(tx);
  if (!porPrefijo) {
    porPrefijo = new Map();
    contadoresTx.set(tx, porPrefijo);
  }
  const clave = `${companyId}|${prefijo}`;
  let siguiente = porPrefijo.get(clave);
  if (siguiente === undefined) {
    const existentes = await tx.journalEntry.findMany({
      where: { companyId, numeroAsiento: { startsWith: `${prefijo}-` } },
      select: { numeroAsiento: true },
    });
    let max = 0;
    for (const e of existentes) {
      const resto = e.numeroAsiento.slice(prefijo.length + 1);
      const n = /^\d+$/.test(resto) ? Number(resto) : NaN;
      if (Number.isInteger(n) && n < 10_000_000 && n > max) max = n;
    }
    siguiente = max + 1;
  }
  porPrefijo.set(clave, siguiente + 1);
  return `${prefijo}-${String(siguiente).padStart(5, '0')}`;
}

/**
 * Crea un asiento contable en PRISMA (JournalEntry + JournalEntryLine) a partir de
 * apuntes (subcuenta + debe/haber). MIGRADO desde FacturaScripts (ADR-002): el
 * asiento queda POSTED (salvo que se pida DRAFT, como el asiento manual) y por
 * tanto es visible para informes/libros/impuestos (obtenerAsientosEjercicio lee
 * JournalEntry POSTED). Lo reutilizan la contabilizacion de facturas, la
 * tesoreria/conciliacion y el asiento manual; el cierre, la apertura, la
 * importacion y las amortizaciones usan grabarAsientos (puestaEnMarcha/asientosEnBloque). El retorno conserva la forma
 * legacy `{ asiento:{idasiento,...}, partidas }` por compatibilidad con los callers.
 */
export async function crearAsientoConApuntes(
  companyId: string,
  params: {
    fecha: string;
    concepto: string;
    apuntes: ApunteAsiento[];
    origen?: string;
    invoiceId?: string;
    invoiceType?: string;
    /** Referencia de los apuntes (por defecto, invoiceId). */
    referencia?: string;
    /**
     * Transaccion en curso: el asiento se crea dentro de ella (y se deshace si
     * falla otra cosa), con numero = mayor existente + 1. Sin ella se abre una
     * solo para el asiento: cabecera y apuntes se graban juntos o nada.
     */
    tx?: TransaccionBD;
    /** Ya no cambia nada: el cuadre se exige siempre (MC-08). Se acepta por compatibilidad. */
    exigirCuadre?: boolean;
    /** Contraasientos: aceptar cuentas desactivadas en el plan despues del asiento original. */
    permitirInactivas?: boolean;
    /** POSTED por defecto; DRAFT para el asiento manual. */
    estado?: 'POSTED' | 'DRAFT';
    // codejercicio/idempresa: ya no se usan (eran de FS); se aceptan por compat.
    codejercicio?: string;
    idempresa?: unknown;
  },
): Promise<{ asiento: Record<string, unknown>; partidas: unknown[] }> {
  // Sin transaccion de quien llama, una propia: cabecera y apuntes juntos o nada.
  if (!params.tx) {
    return prisma.$transaction((tx) => crearAsientoConApuntes(companyId, { ...params, tx }), { timeout: 120_000, maxWait: 15_000 });
  }
  const tx = params.tx;
  const origen = params.origen ?? 'AJUSTE_MANUAL';
  const importe = round2(params.apuntes.reduce((a, ap) => a + ap.debe, 0));

  // Un año llevado por la gestoria es de solo lectura (red de seguridad de comprobarFechaAbierta).
  // Dentro de una transaccion, con su tx (con una sola conexion, el global se queda esperando).
  await exigirFechaContabilizable(companyId, params.fecha, tx);
  await validarAsiento(tx, companyId, params.concepto, params.apuntes, params.permitirInactivas ?? false);

  const fecha = /^\d{4}-\d{2}-\d{2}$/.test(params.fecha) ? new Date(`${params.fecha}T00:00:00.000Z`) : new Date(params.fecha);
  const creado = await tx.journalEntry.create({
    data: {
      companyId,
      fecha,
      numeroAsiento: await siguienteNumeroEnTx(tx, companyId, PREFIJO_ORIGEN[origen] ?? 'AS'),
      descripcion: params.concepto.slice(0, 190),
      origen,
      estado: params.estado ?? 'POSTED',
      invoiceId: params.invoiceId,
      invoiceType: params.invoiceType,
      lineas: {
        createMany: {
          data: params.apuntes.map((ap) => ({
            accountCode: ap.subcuenta,
            accountName: (ap.concepto || `Subcuenta ${ap.subcuenta}`).slice(0, 190),
            debe: round2(ap.debe),
            haber: round2(ap.haber),
            referencia: (ap.referencia ?? params.referencia ?? params.invoiceId ?? null)?.slice(0, 190) ?? null,
            companyId,
          })),
        },
      },
    },
    include: { lineas: true },
  });
  return {
    asiento: {
      idasiento: creado.id,
      numero: creado.numeroAsiento,
      concepto: creado.descripcion,
      fecha: params.fecha,
      importe,
      estado: creado.estado,
      origen: creado.origen,
    },
    partidas: creado.lineas,
  };
}
