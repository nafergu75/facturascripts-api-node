/**
 * MOTOR CONTABLE AUTOMÁTICO - Basado en PGC Español
 *
 * Responsabilidades principales:
 * 1. Contabilizar facturas (ingresos y gastos) automáticamente
 * 2. Mantener libros de IVA y retenciones
 * 3. Generar borradores para Hacienda
 * 4. Alimentar informes y analíticas
 * 5. Integración con tesorería
 */

import { badRequest, notFound, notImplemented } from '../utils/http-errors';
import { exigirFechaContabilizable } from './periodos.service';
import { prisma, type ClienteBD, type TransaccionBD } from '../config/database';
import { aCentimos, cuadraEnCentimos } from '../utils/money';
import { esTipoOperacion, REGLA_OPERACION, type TipoOperacionVenta } from '../domain/tipo-operacion.model';
import { tipoRetencionLibro } from '../domain/factura-gasto.model';
import { esEmpresaEspanola } from './perfilEmpresa.service';
import { logger } from '../config/logger';

// Cliente compartido o el de una transaccion (los importes se leen como number).
type DbClient = ClienteBD | TransaccionBD;

/** Base y cuota de IVA de una factura para un tipo concreto (0, 4, 10, 21). */
export interface DesgloseIva {
  tipoIva: number;
  base: number;
  cuota: number;
}

const centimos = (n: number) => Math.round(n * 100) / 100;

/**
 * Agrupa las lineas de una factura por tipo de IVA. El libro registro necesita
 * un apunte por tipo: una factura con lineas al 21% y al 10% son dos apuntes,
 * y una exenta es un apunte al 0% (no al 21%).
 */
export function desgloseIvaPorTipo(
  lineas: Array<{ tipoIva: number; baseLine: number; ivaImporte: number }>,
): DesgloseIva[] {
  const porTipo = new Map<number, DesgloseIva>();
  for (const l of lineas) {
    const actual = porTipo.get(l.tipoIva) ?? { tipoIva: l.tipoIva, base: 0, cuota: 0 };
    actual.base += l.baseLine;
    actual.cuota += l.ivaImporte;
    porTipo.set(l.tipoIva, actual);
  }
  return [...porTipo.values()].map((d) => ({ tipoIva: d.tipoIva, base: centimos(d.base), cuota: centimos(d.cuota) }));
}

/** Apunte de un asiento antes de escribirlo. */
interface LineaAsiento {
  accountCode: string;
  accountName: string;
  debe: number;
  haber: number;
  referencia: string;
  companyId: string;
}

/**
 * Las lineas con su hora de alta una tras otra (1 ms entre cada una): escritas
 * de una vez llevarian todas la misma, y el libro diario, que las ordena por
 * ella, podria mostrarlas en otro orden.
 */
function conOrden<T extends object>(lineas: T[]): Array<T & { createdAt: Date }> {
  const ahora = Date.now();
  return lineas.map((l, i) => ({ ...l, createdAt: new Date(ahora + i) }));
}

/** Apuntes del libro de IVA: el desglose si viene, o los totales al tipo de la factura. */
function apuntesLibroIva(d: { desgloseIva?: DesgloseIva[]; ivaRate: number; baseTotal: number; ivaTotal: number }): DesgloseIva[] {
  if (d.desgloseIva && d.desgloseIva.length > 0) return d.desgloseIva;
  return [{ tipoIva: d.ivaRate, base: d.baseTotal, cuota: d.ivaTotal }];
}

// ============================================================================
// TIPOS Y CONFIGURACIÓN
// ============================================================================

/**
 * Reglas de mapeo: Factura → Cuentas PGC
 *
 * Determina qué cuentas contables usar según tipo de operación, IVA, IRPF
 */
export const CONTABLE_RULES = {
  // FACTURAS DE INGRESO (VENTAS). La cuenta de ingreso es la 700 en todos los
  // tipos de operacion: el tipo decide el IVA (477), el libro de IVA y los
  // modelos, no la cuenta (701, 702 y 705 son productos terminados,
  // semiterminados y servicios en el PGC, no "ventas al extranjero").
  VENTA_NACIONAL: {
    ingreso: '700', // Ventas de mercaderías
    clienteDeudor: '430', // Clientes
    ivaRepercutido: '477', // IVA repercutido
    // 473 = "HP retenciones y pagos a cuenta" (ACTIVO: Hacienda nos debe devolver).
    // 4751 sería PASIVO (nosotros debemos a Hacienda), que es el caso del GASTO, no del ingreso.
    irpfRetenido: '473',
  },
  VENTA_INTRACOMUNITARIA: {
    ingreso: '700', // Entrega intracomunitaria exenta: sin 477
    clienteDeudor: '430',
    ivaRepercutido: '477',
    irpfRetenido: '473',
  },
  VENTA_EXPORTACION: {
    ingreso: '700', // Exportacion exenta: sin 477
    clienteDeudor: '430',
    ivaRepercutido: '477',
    irpfRetenido: '473',
  },
  VENTA_SERVICIOS_EXTRANJERO: {
    ingreso: '700', // No sujeta por reglas de localizacion: sin 477
    clienteDeudor: '430',
    ivaRepercutido: '477',
    irpfRetenido: '473',
  },
  VENTA_EXENTA: {
    ingreso: '700', // Exenta (art. 20 LIVA y otros): sin 477
    clienteDeudor: '430',
    ivaRepercutido: '477',
    irpfRetenido: '473',
  },
  VENTA_ISP_NACIONAL: {
    ingreso: '700', // Inversion del sujeto pasivo: la cuota la declara el cliente
    clienteDeudor: '430',
    ivaRepercutido: '477',
    irpfRetenido: '473',
  },
  VENTA_EMPRESA_EXTRANJERA: {
    ingreso: '700', // Empresa no establecida en Espana: sin IVA ni libro de IVA
    clienteDeudor: '430',
    ivaRepercutido: '477',
    irpfRetenido: '473',
  },

  // FACTURAS DE GASTO (COMPRAS)
  COMPRA_NACIONAL: {
    gasto: '600', // Compra de mercaderías
    proveedorAcreedor: '400', // Proveedores
    ivaSoportado: '472', // IVA soportado
    irpfAsumido: '4751', // IRPF asumido
  },
  // Los servicios (profesionales, alquileres, suministros) van a la 410
  // «Acreedores por prestaciones de servicios»; la 400 es solo de compras.
  SERVICIO_PROFESIONAL: {
    // 623 = servicios de profesionales independientes (la 622 es reparaciones).
    gasto: '623',
    proveedorAcreedor: '410',
    ivaSoportado: '472',
    irpfAsumido: '4751', // Generalmente 15%
  },
  ALQUILER: {
    gasto: '621', // Arrendamiento
    proveedorAcreedor: '410',
    ivaSoportado: '472',
    irpfAsumido: '4751',
  },
  SUMINISTROS: {
    gasto: '628', // Suministros (la 623 es profesionales)
    proveedorAcreedor: '410',
    ivaSoportado: '472',
    irpfAsumido: '4751',
  },

  // TESORERÍA
  BANCO: {
    cuenta: '572', // Bancos e instituciones de crédito
  },
  CAJA: {
    cuenta: '570', // Caja
  },

  // COBROS Y PAGOS EN DIVISA: diferencia entre el tipo de la factura y el del cobro.
  DIFERENCIAS_CAMBIO: {
    positiva: '768', // Diferencias positivas de cambio (ingreso)
    negativa: '668', // Diferencias negativas de cambio (gasto)
  },
  // Comision que el banco descuenta de un cobro en divisa.
  COMISION_BANCARIA: {
    cuenta: '626', // Servicios bancarios y similares
  },
};

// ============================================================================
// SERVICIOS DE CONTABILIZACIÓN
// ============================================================================

/**
 * Contabilizar una factura de ingreso (VENTA)
 *
 * Genera automáticamente:
 * - Asiento de ingresos + IVA repercutido
 * - Cuentas de clientes deudores
 * - Registra en libro de facturas emitidas
 *
 * Los importes son SIEMPRE los de la moneda de cuenta de la empresa (las
 * columnas de siempre de la factura), nunca los de la moneda del documento.
 *
 * Tipo de operacion (domain/tipo-operacion.model.ts):
 *  - Sin tipo (facturas anteriores a esta funcion): igual que siempre, como
 *    NACIONAL y con el libro de IVA sin tipo.
 *  - Con tipo: los que no llevan cuota no admiten IVA (400) y no tienen 477;
 *    el libro de IVA guarda el tipo y la causa de exencion (E2 exportacion, E5
 *    intracomunitaria...), y la empresa extranjera no escribe libro de IVA.
 *  - Las cuotas y retenciones negativas (rectificativas) van con su signo en
 *    la misma columna, como la 430 y la 700.
 */
export async function contabilizarFacturaIngreso(
  companyId: string,
  invoiceId: string,
  invoiceData: {
    baseTotal: number;
    ivaTotal: number;
    ivaRate: number; // 0, 4, 10, 21
    retencionTotal: number;
    retencionRate: number; // 0, 7, 15, 19
    totalFactura: number;
    fechaEmision: string;
    /**
     * Fecha de devengo del IVA (domain/tipo-operacion.model.ts fechaDevengoVenta)
     * si es distinta de la de emision: con ella se anota en el libro de IVA, para
     * que el 303 la lleve al periodo de la operacion. El asiento va con la de emision.
     */
    fechaDevengo?: string | null;
    numeroFactura: string;
    clienteId: string;
    clienteNif: string;
    clienteNombre: string;
    /**
     * Subcuenta propia del cliente (430N, de services/terceros/subcuentas.ts) y
     * su nombre. Sin ella, la 430 generica: solo tests antiguos (deja un aviso).
     */
    cuentaCliente?: string;
    nombreCuentaCliente?: string;
    /**
     * Base por cuenta de ingresos (la cuenta de cada linea: 700, 705,
     * 7050001...). Sin el, o si no suma la base, todo a la 700.
     */
    ingresoPorCuenta?: Array<{ cuenta: string; nombre?: string; base: number }>;
    /** Sin el: factura anterior a los tipos de operacion (como NACIONAL, libro de IVA sin tipo). */
    tipoOperacion?: TipoOperacionVenta;
    /** Solo con EXENTA: E1, E3, E4 o E6. */
    causaExencion?: string | null;
    /** Pais del cliente (para la casilla de los servicios a extranjeros). */
    clientePais?: string | null;
    /** Base y cuota por tipo de IVA. Sin el, se registra todo al tipo `ivaRate`. */
    desgloseIva?: DesgloseIva[];
    /** Texto que se anade a la descripcion (p. ej. la nota de divisa). */
    notaDescripcion?: string;
    /** Rectificativas: que rectifican, su tipo, forma y causa (observaciones del libro de expedidas). */
    observacionesLibro?: string;
    /** POSTED (por defecto): la factura emitida es definitiva. DRAFT: pendiente de revisar (OCR). */
    estadoAsiento?: 'POSTED' | 'DRAFT';
    /**
     * Quien llama ya ha comprobado la fecha (comprobarFechaAbierta, antes de la
     * transaccion): no se vuelve a leer dentro, donde cada consulta cuenta.
     */
    fechaComprobada?: boolean;
  },
  tx?: TransaccionBD,
): Promise<{ asientoId: string; lineas: any[] }> {
  const db: DbClient = tx ?? prisma;
  const tipoOp = invoiceData.tipoOperacion ?? 'NACIONAL';
  if (!esTipoOperacion(tipoOp)) throw badRequest(`Tipo de operación desconocido: ${tipoOp}`);
  const regla = CONTABLE_RULES[`VENTA_${tipoOp}`];
  const reglaIva = REGLA_OPERACION[tipoOp];

  // Un tipo sin cuota (exenta, intracomunitaria, exportacion, ISP...) con IVA es
  // una contradiccion: el asiento llevaria una 477 que el libro de IVA no tiene.
  if (invoiceData.tipoOperacion && !reglaIva.llevaCuota && aCentimos(invoiceData.ivaTotal) !== 0) {
    throw badRequest(
      `Una factura de tipo "${reglaIva.etiqueta.es}" no lleva IVA y esta tiene ${invoiceData.ivaTotal} de cuota: revísala.`,
    );
  }

  // La descripcion cabe en 190 caracteres: se recorta el nombre, nunca la nota.
  const nota = invoiceData.notaDescripcion ?? '';
  const descripcion = `Factura de ingreso #${invoiceData.numeroFactura} - ${invoiceData.clienteNombre}`.slice(0, 190 - nota.length) + nota;

  // Un año llevado por la gestoria es de solo lectura (red de seguridad de comprobarFechaAbierta).
  if (!invoiceData.fechaComprobada) await exigirFechaContabilizable(companyId, invoiceData.fechaEmision, db);

  // Las lineas se preparan antes y se escriben con el asiento en una sola
  // operacion (antes, una sentencia por linea: en TiDB cada una es un viaje de
  // red dentro de la transaccion). Si no cuadra, no se escribe nada.
  const lineas: LineaAsiento[] = [];
  let totalDebe = 0;
  let totalHaber = 0;
  const apunte = (accountCode: string, accountName: string, debe: number, haber: number) => {
    lineas.push({ accountCode, accountName: accountName.slice(0, 190), debe, haber, referencia: invoiceData.numeroFactura, companyId });
    totalDebe += debe;
    totalHaber += haber;
  };

  // Línea 1: Deudor cliente (DEBE), en su subcuenta propia.
  if (!invoiceData.cuentaCliente) {
    logger.warn('venta contabilizada contra la 430 generica', { companyId, invoiceId, factura: invoiceData.numeroFactura });
  }
  apunte(invoiceData.cuentaCliente ?? regla.clienteDeudor, invoiceData.nombreCuentaCliente ?? 'Clientes', invoiceData.totalFactura, 0);

  // Línea 2: Ingresos (HABER), una por cuenta. Si el reparto por lineas no
  // suma la base de la factura (datos antiguos), todo a la 700.
  const porCuenta = invoiceData.ingresoPorCuenta?.filter((g) => aCentimos(g.base) !== 0) ?? [];
  const repartoCuadra = porCuenta.length > 0 && porCuenta.reduce((a, g) => a + aCentimos(g.base), 0) === aCentimos(invoiceData.baseTotal);
  // Base a cero sin reparto (una rectificativa que solo cambia el tipo de IVA): sin linea de ingresos vacia.
  const ingresos = repartoCuadra ? porCuenta : aCentimos(invoiceData.baseTotal) === 0 ? [] : [{ cuenta: regla.ingreso, nombre: 'Ventas', base: invoiceData.baseTotal }];
  for (const g of ingresos) apunte(g.cuenta, g.nombre ?? 'Ventas', 0, g.base);

  // Línea 3: IVA repercutido (HABER), si hay cuota. Una rectificativa la lleva
  // negativa, como la 430 y la 700 (antes no se apuntaba y el asiento no cuadraba).
  if (aCentimos(invoiceData.ivaTotal) !== 0) apunte(regla.ivaRepercutido, 'IVA repercutido', 0, invoiceData.ivaTotal);

  // Línea 4: Retención IRPF (DEBE, cuenta 473 HP retenciones — ACTIVO).
  // El cliente nos retiene parte del pago y lo ingresa a Hacienda en nuestro nombre.
  // 473 = crédito frente a AEAT (nos lo devolverán o compensarán con el IS).
  if (aCentimos(invoiceData.retencionTotal) !== 0) apunte(regla.irpfRetenido, 'HP retenciones y pagos a cuenta', invoiceData.retencionTotal, 0);

  // Validar que debe = haber (asiento equilibrado)
  if (!cuadraEnCentimos(totalDebe, totalHaber)) {
    throw badRequest(
      `Asiento desequilibrado: debe ${totalDebe} ≠ haber ${totalHaber}`,
    );
  }

  // Crear asiento con sus lineas
  const asiento = await db.journalEntry.create({
    data: {
      companyId,
      fecha: new Date(invoiceData.fechaEmision),
      numeroAsiento: `FAC-ING-${invoiceData.numeroFactura}`,
      descripcion,
      origen: 'FACTURA_INGRESO',
      estado: invoiceData.estadoAsiento ?? 'POSTED',
      invoiceId,
      invoiceType: 'INGRESO',
      lineas: { createMany: { data: conOrden(lineas) } },
    },
    select: { id: true },
  });

  // VATBook: un apunte por tipo de IVA, vinculado al asiento. Las exentas tambien
  // se registran (libro de facturas expedidas). Los informes filtran por asientos
  // POSTED, asi que no aparecen hasta que el asiento se aprueba. Una empresa no
  // establecida en Espana no lleva libro de IVA.
  if (!invoiceData.tipoOperacion || reglaIva.enLibroIva) {
    const ctx = {
      cliente: { pais: invoiceData.clientePais ?? null, nifCif: invoiceData.clienteNif },
      causaExencion: invoiceData.causaExencion ?? null,
    };
    // Facturas anteriores: el libro sin tipo, como siempre.
    const tipoLibro = invoiceData.tipoOperacion ? { tipoOperacion: tipoOp, causaExencion: reglaIva.causaLibro(ctx) } : {};
    // Devengo distinto de la emision: el libro (y el 303) en el periodo del devengo, con la fecha de expedicion anotada.
    const devengo = invoiceData.fechaDevengo && invoiceData.fechaDevengo !== invoiceData.fechaEmision ? invoiceData.fechaDevengo : null;
    const fechaExpedicion = `${invoiceData.fechaEmision.slice(8, 10)}/${invoiceData.fechaEmision.slice(5, 7)}/${invoiceData.fechaEmision.slice(0, 4)}`;
    const observaciones = [invoiceData.observacionesLibro, devengo ? `Fecha de expedición: ${fechaExpedicion}` : null].filter(Boolean).join(' ');
    await db.vATBook.createMany({
      data: apuntesLibroIva(invoiceData).map((a) => ({
        companyId,
        tipoLibro: 'EMITIDAS',
        numeroFactura: invoiceData.numeroFactura,
        fechaFactura: new Date(devengo ?? invoiceData.fechaEmision),
        ...(observaciones ? { observaciones } : {}),
        nifTercero: invoiceData.clienteNif,
        nombreTercero: invoiceData.clienteNombre,
        baseImponible: a.base,
        tipoIva: a.tipoIva,
        cuotaIva: a.cuota,
        asientoId: asiento.id,
        ...tipoLibro,
      })),
    });
  }

  return { asientoId: asiento.id, lineas };
}

/** Marca (VATBook.tipoOperacion) de las filas de recibidas con IVA autoliquidado (FIS-13). */
export const TIPO_OPERACION_AUTOLIQUIDADA = {
  INTRACOMUNITARIA: 'AUTOLIQ_INTRACOMUNITARIA',
  ISP: 'AUTOLIQ_ISP',
} as const;

const OBSERVACION_AUTOLIQUIDADA = {
  INTRACOMUNITARIA: 'IVA autoliquidado: adquisición intracomunitaria.',
  ISP: 'IVA autoliquidado: inversión del sujeto pasivo.',
} as const;

/**
 * Filas del libro de recibidas (FIS-13): las lineas que no se autoliquidan, por
 * tipo, y una fila por tipo autoliquidado con su base, la cuota autoliquidada
 * (la de la 477 y del 303) y su marca. Si no hay autoliquidacion, si las bases
 * no suman lo mismo que el desglose o si un tipo autoliquidado coincide con el
 * de lineas con cuota del proveedor (facturas antiguas: chocaria con la clave
 * unica anterior), el libro de siempre.
 */
function filasLibroRecibidas(
  apuntes: DesgloseIva[],
  autoliquidacion: DesgloseIva[],
  libro: { clase: 'INTRACOMUNITARIA' | 'ISP'; sinAutoliquidar: DesgloseIva[] } | undefined,
): Array<DesgloseIva & { tipoOperacion?: string; observacion?: string }> {
  if (!libro || !autoliquidacion.length) return apuntes;
  const base = (xs: DesgloseIva[]) => xs.reduce((a, x) => a + aCentimos(x.base), 0);
  const normales = libro.sinAutoliquidar.filter((a) => aCentimos(a.base) !== 0 || aCentimos(a.cuota) !== 0);
  const tipos = new Set(normales.map((a) => a.tipoIva));
  if (base(normales) + base(autoliquidacion) !== base(apuntes) || autoliquidacion.some((a) => tipos.has(a.tipoIva))) return apuntes;
  return [
    ...normales,
    ...autoliquidacion.map((a) => ({
      tipoIva: a.tipoIva,
      base: a.base,
      cuota: a.cuota,
      tipoOperacion: TIPO_OPERACION_AUTOLIQUIDADA[libro.clase],
      observacion: OBSERVACION_AUTOLIQUIDADA[libro.clase],
    })),
  ];
}

/** dd/mm/aaaa de una fecha AAAA-MM-DD (sin pasar por Date: sin desfase de huso). */
const ddmmaaaa = (f: string) => `${f.slice(8, 10)}/${f.slice(5, 7)}/${f.slice(0, 4)}`;

/** Nombre de la cuenta del acreedor de una factura de gasto. */
const NOMBRE_ACREEDOR: Record<string, string> = { '400': 'Proveedores', '410': 'Acreedores por prestaciones de servicios' };

/**
 * Contabilizar una factura de gasto (COMPRA/SERVICIO)
 *
 * Asiento: el gasto a su cuenta (600/621/623/628 segun el tipo, o la de cada
 * linea con `gastoPorCuenta`), la 472 con una linea por tipo de IVA, la
 * retencion a la 4751 (profesionales y alquileres) y el acreedor a la 400
 * (compras) o a la 410 (servicios). Libro de IVA RECIBIDAS con una fila por
 * tipo (con el numero del proveedor) y libro de retenciones por porcentaje
 * (ARRENDAMIENTO en los alquileres, PROFESIONAL en el resto).
 *
 * `fechaEmision` es la fecha CONTABLE (la de registro si la factura se recibio
 * tarde); la de expedicion, si es otra, va a las observaciones del libro.
 * No comprueba si el periodo esta cerrado: eso lo hace quien llama.
 */
export async function contabilizarFacturaGasto(
  companyId: string,
  invoiceId: string,
  invoiceData: {
    baseTotal: number;
    ivaTotal: number;
    ivaRate: number;
    retencionTotal: number;
    retencionRate: number;
    totalFactura: number;
    fechaEmision: string;
    numeroFactura: string;
    proveedorId: string;
    proveedorNif: string;
    proveedorNombre: string;
    tipoGasto?: 'COMPRA' | 'SERVICIO_PROFESIONAL' | 'ALQUILER' | 'SUMINISTROS'; // default: COMPRA
    /** Base y cuota por tipo de IVA. Sin el, se registra todo al tipo `ivaRate`. */
    desgloseIva?: DesgloseIva[];
    /** POSTED (por defecto) o DRAFT si viene del lector OCR y hay que revisarla. */
    estadoAsiento?: 'POSTED' | 'DRAFT';
    /** Numero que puso el proveedor. undefined: se lee de la factura; null: no tiene. */
    numeroFacturaProveedor?: string | null;
    /** Fecha de expedicion si es distinta de `fechaEmision` (la contable): va a las observaciones del libro. */
    fechaExpedicion?: string | null;
    /** Numero del asiento. Por defecto FAC-GAST-{numeroFactura}. */
    numeroAsiento?: string;
    /** Base por cuenta de gasto. Sin el, todo a la cuenta del tipo de gasto. */
    gastoPorCuenta?: Array<{ cuenta: string; nombre?: string; base: number }>;
    /** Base y cuota por porcentaje de retencion. Sin el, una fila con los totales. */
    desgloseRetencion?: Array<{ porcentaje: number; base: number; cuota: number }>;
    /**
     * Subcuenta del proveedor (400N o 410N, de services/terceros/subcuentas.ts)
     * o la que ya usaron los pagos de la factura. Sin ella, la 400/410 generica
     * del tipo: solo tests antiguos (deja un aviso).
     */
    cuentaAcreedor?: string;
    /** Nombre de esa cuenta (el nombre fiscal del proveedor en su subcuenta). */
    nombreCuentaAcreedor?: string;
    /**
     * Sin libro de IVA. Por defecto, si la empresa no esta establecida en
     * Espana (sus facturas de gasto van sin IVA español y no presenta el 303).
     */
    sinLibroIva?: boolean;
    /**
     * IVA que autoliquida la empresa, por tipo (adquisicion intracomunitaria:
     * el mismo que el 303 lleva a [10]/[11] y deduce en [36]/[37]; inversion
     * del sujeto pasivo: [12]/[13] y [28]/[29] o [30]/[31]). Va con la
     * 472 al debe y la 477 al haber por la cuota (PGC): asi el mayor de las dos
     * cuadra con los modelos. No cambia lo que se debe al proveedor.
     */
    autoliquidacion?: Array<DesgloseIva & { cuotaDeducible?: number }>;
    /**
     * FIS-13: libro de recibidas con la cuota autoliquidada. `clase` marca las
     * filas de `autoliquidacion` (tipoOperacion AUTOLIQ_INTRACOMUNITARIA o
     * AUTOLIQ_ISP) y `sinAutoliquidar` es el desglose de las lineas que no se
     * autoliquidan. Sin el (o si no cuadra con `desgloseIva`), el libro de
     * siempre: una fila por tipo de las lineas, sin la cuota autoliquidada.
     */
    libroAutoliquidacion?: { clase: 'INTRACOMUNITARIA' | 'ISP'; sinAutoliquidar: DesgloseIva[] };
    /**
     * Parte NO deducible de la cuota soportada de la factura, por tipo (FIS-04:
     * lineas con un % deducible menor de 100). Va como mas gasto (en
     * `gastoPorCuenta`, NRV 12.ª PGC) y no a la 472. En la autoliquidacion, la
     * parte no deducible es `cuota - cuotaDeducible` de cada tipo: a la 477 va
     * entera y a la 472 solo `cuotaDeducible`. Sin estos campos, el asiento de
     * siempre. El libro de IVA no cambia (cuota entera).
     */
    ivaNoDeducible?: Array<{ tipoIva: number; cuota: number }>;
    /**
     * Abono o rectificativa: lo que rectifica («F-2026/118», «las compras del
     * 01/01/2027 al 31/03/2027»). Cambia la descripcion del asiento.
     */
    rectifica?: string;
    /** Fecha del libro de IVA si no es la contable (ERROR_IVA imputada al periodo de la original). */
    fechaLibroIva?: string;
    /** Observaciones del libro de IVA (las de una rectificativa: que rectifica y por que). */
    observacionesLibroIva?: string;
    /** Quien llama ya ha comprobado la fecha (comprobarFechaAbierta, antes de la transaccion). */
    fechaComprobada?: boolean;
  },
  tx?: TransaccionBD,
): Promise<{ asientoId: string; lineas: any[] }> {
  const db: DbClient = tx ?? prisma;
  const tipoGasto = invoiceData.tipoGasto || 'COMPRA';
  const regla =
    CONTABLE_RULES[
      tipoGasto === 'COMPRA'
        ? 'COMPRA_NACIONAL'
        : tipoGasto === 'SERVICIO_PROFESIONAL'
          ? 'SERVICIO_PROFESIONAL'
          : tipoGasto === 'ALQUILER'
            ? 'ALQUILER'
            : 'SUMINISTROS'
    ];

  if (!regla) throw badRequest(`Tipo de gasto desconocido: ${tipoGasto}`);

  // El numero del proveedor: el boton Contabilizar no lo pasa, se lee de la
  // factura (los tests con prisma simulado no tienen la tabla: se ignora).
  let numeroProveedor = invoiceData.numeroFacturaProveedor;
  if (numeroProveedor === undefined) {
    numeroProveedor = null;
    const tabla = (db as unknown as { expenseInvoice?: { findUnique?: unknown } }).expenseInvoice;
    if (typeof tabla?.findUnique === 'function') {
      try {
        const f = await db.expenseInvoice.findUnique({ where: { id: invoiceId }, select: { numeroFacturaProveedor: true } });
        numeroProveedor = f?.numeroFacturaProveedor ?? null;
      } catch {
        numeroProveedor = null;
      }
    }
  }

  const clase = invoiceData.rectifica !== undefined ? 'Rectificativa de gasto' : 'Factura de gasto';
  const deQue = invoiceData.rectifica ? `; rectifica ${invoiceData.rectifica}` : '';
  const descripcion = numeroProveedor
    ? `${clase} ${numeroProveedor} (registro ${invoiceData.numeroFactura}) - ${invoiceData.proveedorNombre}${deQue}`.slice(0, 190)
    : `${clase} #${invoiceData.numeroFactura} - ${invoiceData.proveedorNombre}${deQue}`.slice(0, 190);

  // Un año llevado por la gestoria es de solo lectura (red de seguridad de comprobarFechaAbierta).
  if (!invoiceData.fechaComprobada) await exigirFechaContabilizable(companyId, invoiceData.fechaEmision, db);

  // Las lineas se preparan y se escriben con el asiento de una vez (antes, una
  // sentencia por linea dentro de la transaccion). Si no cuadra, nada.
  const lineas: LineaAsiento[] = [];
  let totalDebe = 0;
  let totalHaber = 0;
  const apunte = (accountCode: string, accountName: string, debe: number, haber: number) => {
    lineas.push({ accountCode, accountName, debe, haber, referencia: invoiceData.numeroFactura, companyId });
    totalDebe += debe;
    totalHaber += haber;
  };
  /**
   * Apunte en su lado natural si el importe es positivo y, si es negativo, en
   * el contrario y en valor absoluto (un abono carga la 400 y abona el gasto y
   * la 472, como el contraasiento de una anulacion). Cero: no hay apunte.
   */
  const apunteConSigno = (accountCode: string, accountName: string, lado: 'DEBE' | 'HABER', importe: number) => {
    if (aCentimos(importe) === 0) return;
    const enDebe = (lado === 'DEBE') === importe > 0;
    const valor = Math.abs(importe);
    apunte(accountCode, accountName, enDebe ? valor : 0, enDebe ? 0 : valor);
  };
  const sinLibroIva = invoiceData.sinLibroIva ?? !(await esEmpresaEspanola(companyId, db));

  // Cada apunte va en su lado natural si es positivo y en el contrario si es
  // negativo (abonos y rectificativas que bajan): asi vale para una factura, un
  // abono, un cargo o una rectificativa mixta, y el asiento siempre cuadra.

  // IVA no deducible (FIS-04), en centimos: el de la cuota de la factura por tipo y el
  // de la autoliquidacion (una empresa sin IVA español no autoliquida nada).
  const autoliquidacion = sinLibroIva ? [] : (invoiceData.autoliquidacion ?? []);
  const noDedPorTipo = new Map<number, number>();
  for (const n of invoiceData.ivaNoDeducible ?? []) noDedPorTipo.set(n.tipoIva, (noDedPorTipo.get(n.tipoIva) ?? 0) + aCentimos(n.cuota));
  const noDedCuota = [...noDedPorTipo.values()].reduce((a, x) => a + x, 0);
  const noDedAuto = autoliquidacion.reduce((a, x) => a + aCentimos(x.cuota) - aCentimos(x.cuotaDeducible ?? x.cuota), 0);
  const gastoTotal = (aCentimos(invoiceData.baseTotal) + noDedCuota + noDedAuto) / 100;

  // Gasto (DEBE): una linea por cuenta, con la parte no deducible del IVA de sus lineas.
  // Si el reparto no cuadra con la base (y ese IVA), todo a la del tipo.
  const porCuenta = invoiceData.gastoPorCuenta?.filter((g) => aCentimos(g.base) !== 0) ?? [];
  const repartoCuadra = porCuenta.reduce((a, g) => a + aCentimos(g.base), 0) === aCentimos(gastoTotal);
  if (repartoCuadra) {
    for (const g of porCuenta) apunteConSigno(g.cuenta, g.nombre ?? 'Gastos', 'DEBE', g.base);
  } else {
    apunteConSigno(regla.gasto, 'Gastos', 'DEBE', gastoTotal);
  }

  // IVA soportado (DEBE): una linea por tipo con cuota. Si el desglose no cuadra
  // con el IVA de la cabecera (facturas antiguas), una sola linea con el total.
  const apuntesIva = apuntesLibroIva(invoiceData);
  const conCuota = apuntesIva.filter((a) => aCentimos(a.cuota) !== 0);
  const ivaCuadra = conCuota.reduce((a, x) => a + aCentimos(x.cuota), 0) === aCentimos(invoiceData.ivaTotal);
  // FIS-04: a la 472 solo la parte deducible (la no deducible ya va al gasto).
  if (ivaCuadra) {
    for (const a of conCuota) {
      apunteConSigno(regla.ivaSoportado!, `IVA soportado ${a.tipoIva} %`, 'DEBE', (aCentimos(a.cuota) - (noDedPorTipo.get(a.tipoIva) ?? 0)) / 100);
    }
  } else {
    apunteConSigno(regla.ivaSoportado!, 'IVA soportado', 'DEBE', (aCentimos(invoiceData.ivaTotal) - noDedCuota) / 100);
  }

  // IVA autoliquidado (adquisicion intracomunitaria o inversion del sujeto pasivo): repercutido
  // por toda la cuota (el devengo es total) y soportado por la parte deducible (FIS-04).
  for (const a of autoliquidacion) {
    apunteConSigno(regla.ivaSoportado!, `IVA soportado autoliquidado ${a.tipoIva} %`, 'DEBE', a.cuotaDeducible ?? a.cuota);
    apunteConSigno('477', `IVA repercutido autoliquidado ${a.tipoIva} %`, 'HABER', a.cuota);
  }

  // IRPF retenido al proveedor (HABER, 4751 — PASIVO con Hacienda): lo
  // retenemos del pago y lo ingresamos nosotros (111 o 115). La de un abono, al debe.
  apunteConSigno(regla.irpfAsumido!, 'HP acreedora por retenciones practicadas', 'HABER', invoiceData.retencionTotal);

  // Acreedor (HABER): la subcuenta del proveedor en la 400 (compras) o la 410 (servicios).
  if (!invoiceData.cuentaAcreedor) {
    logger.warn('gasto contabilizado contra la 400/410 generica', { companyId, invoiceId, factura: invoiceData.numeroFactura });
  }
  const acreedor = invoiceData.cuentaAcreedor ?? regla.proveedorAcreedor!;
  const nombreAcreedor = invoiceData.nombreCuentaAcreedor ?? NOMBRE_ACREEDOR[acreedor] ?? NOMBRE_ACREEDOR[acreedor.slice(0, 3)] ?? 'Proveedores';
  apunteConSigno(acreedor, nombreAcreedor.slice(0, 190), 'HABER', invoiceData.totalFactura);

  // Validar equilibrio: DEBE (base+IVA) = HABER (retención+totalFactura)
  if (!cuadraEnCentimos(totalDebe, totalHaber)) {
    throw badRequest(
      `Asiento desequilibrado: debe ${totalDebe} ≠ haber ${totalHaber}`,
    );
  }

  // Crear asiento con sus lineas
  const asiento = await db.journalEntry.create({
    data: {
      companyId,
      fecha: new Date(invoiceData.fechaEmision),
      numeroAsiento: invoiceData.numeroAsiento ?? `FAC-GAST-${invoiceData.numeroFactura}`,
      descripcion,
      origen: 'FACTURA_GASTO',
      estado: invoiceData.estadoAsiento ?? 'POSTED',
      invoiceId,
      invoiceType: 'GASTO',
      lineas: { createMany: { data: conOrden(lineas) } },
    },
    select: { id: true },
  });

  // VATBook: un apunte por tipo de IVA, vinculado al asiento. Informes filtran por asientos POSTED.
  const expedicion =
    invoiceData.fechaExpedicion && invoiceData.fechaExpedicion !== invoiceData.fechaEmision ? invoiceData.fechaExpedicion : null;
  const observacionesLibro = [invoiceData.observacionesLibroIva, expedicion ? `Fecha de expedición: ${ddmmaaaa(expedicion)}` : null]
    .filter(Boolean)
    .join(' ')
    .slice(0, 500);
  if (!sinLibroIva && apuntesIva.length) {
    await db.vATBook.createMany({
      data: filasLibroRecibidas(apuntesIva, autoliquidacion, invoiceData.libroAutoliquidacion).map((a) => {
        const observaciones = [observacionesLibro, a.observacion].filter(Boolean).join(' ').slice(0, 500);
        return {
          companyId,
          tipoLibro: 'RECIBIDAS',
          numeroFactura: invoiceData.numeroFactura,
          numeroFacturaEmisor: numeroProveedor,
          fechaFactura: new Date(invoiceData.fechaLibroIva ?? invoiceData.fechaEmision),
          ...(observaciones ? { observaciones } : {}),
          nifTercero: invoiceData.proveedorNif,
          nombreTercero: invoiceData.proveedorNombre,
          baseImponible: a.base,
          tipoIva: a.tipoIva,
          cuotaIva: a.cuota,
          ...(a.tipoOperacion ? { tipoOperacion: a.tipoOperacion } : {}),
          asientoId: asiento.id,
        };
      }),
    });
  }

  // RetentionBook: una fila por porcentaje (con signo en los abonos), vinculada al asiento. Informes filtran por asientos POSTED.
  if (aCentimos(invoiceData.retencionTotal) !== 0) {
    const filas = invoiceData.desgloseRetencion?.length
      ? invoiceData.desgloseRetencion
      : [
          {
            porcentaje:
              invoiceData.retencionRate > 0
                ? invoiceData.retencionRate
                : invoiceData.baseTotal
                  ? Math.abs(Math.round((invoiceData.retencionTotal / invoiceData.baseTotal) * 100))
                  : 0,
            base: invoiceData.baseTotal,
            cuota: invoiceData.retencionTotal,
          },
        ];
    await db.retentionBook.createMany({
      data: filas.map((r) => ({
        companyId,
        ano: Number(invoiceData.fechaEmision.slice(0, 4)),
        mes: Number(invoiceData.fechaEmision.slice(5, 7)),
        tipoRetencionNombre: tipoRetencionLibro(tipoGasto),
        nifTercero: invoiceData.proveedorNif,
        nombreTercero: invoiceData.proveedorNombre,
        baseImponible: r.base,
        porcentajeRetencion: r.porcentaje,
        cuotaRetencion: r.cuota,
        asientoId: asiento.id,
      })),
    });
  }

  return { asientoId: asiento.id, lineas };
}

// ============================================================================
// SERVICIOS DE LIBROS Y RESÚMENES FISCALES
// ============================================================================

/**
 * Obtener resumen de IVA por período (para modelo 303, etc.)
 */
export async function obtenerResumenIVA(
  companyId: string,
  trimestre: number,
  ano: number,
) {
  const startDate = new Date(ano, (trimestre - 1) * 3, 1);
  const endDate = new Date(ano, trimestre * 3, 0);

  // Facturas emitidas (IVA repercutido)
  const emitidas = await prisma.vATBook.groupBy({
    by: ['tipoIva'],
    where: {
      companyId,
      tipoLibro: 'EMITIDAS',
      fechaFactura: { gte: startDate, lte: endDate },
    },
    _sum: { baseImponible: true, cuotaIva: true },
  });

  // Facturas recibidas (IVA soportado)
  const recibidas = await prisma.vATBook.groupBy({
    by: ['tipoIva'],
    where: {
      companyId,
      tipoLibro: 'RECIBIDAS',
      fechaFactura: { gte: startDate, lte: endDate },
    },
    _sum: { baseImponible: true, cuotaIva: true },
  });

  return {
    trimestre,
    ano,
    fechaInicio: startDate,
    fechaFin: endDate,
    emitidas: emitidas.map((e) => ({
      tipoIva: e.tipoIva,
      baseImponible: e._sum.baseImponible || 0,
      cuotaIva: e._sum.cuotaIva || 0,
    })),
    recibidas: recibidas.map((r) => ({
      tipoIva: r.tipoIva,
      baseImponible: r._sum.baseImponible || 0,
      cuotaIva: r._sum.cuotaIva || 0,
    })),
    cuotaAIngresar: emitidas.reduce((s, e) => s + (e._sum.cuotaIva || 0), 0) - recibidas.reduce((s, r) => s + (r._sum.cuotaIva || 0), 0),
  };
}

/**
 * Obtener resumen de retenciones (IRPF) por período
 */
export async function obtenerResumenRetenciones(
  companyId: string,
  ano: number,
  tipo: 'PROFESIONALES' | 'ASALARIADOS' | 'TODAS',
) {
  const retenciones = await prisma.retentionBook.findMany({
    where: {
      companyId,
      ano,
      ...(tipo === 'PROFESIONALES' && { tipoRetencionNombre: 'PROFESIONAL' }),
      ...(tipo === 'ASALARIADOS' && { tipoRetencionNombre: 'ASALARIADO' }),
    },
    orderBy: { nifTercero: 'asc' },
  });

  // Agrupar por nifTercero manualmente
  const agrupado = new Map<string, { baseImponible: number; cuotaRetencion: number }>();
  let totalBases = 0;
  let totalRetenciones = 0;

  for (const ret of retenciones) {
    const existing = agrupado.get(ret.nifTercero) || { baseImponible: 0, cuotaRetencion: 0 };
    existing.baseImponible += ret.baseImponible;
    existing.cuotaRetencion += ret.cuotaRetencion;
    agrupado.set(ret.nifTercero, existing);

    totalBases += ret.baseImponible;
    totalRetenciones += ret.cuotaRetencion;
  }

  return {
    ano,
    tipo,
    totalBases,
    totalRetenciones,
    detallePorTercero: Array.from(agrupado.entries()).map(([nif, datos]) => ({
      nif,
      ...datos,
    })),
  };
}

// ============================================================================
// INFORMES FINANCIEROS
// ============================================================================

/**
 * Obtener Balance General (por cuentas de balance: grupos 1-5)
 */
export async function obtenerBalance(
  companyId: string,
  fecha: string,
) {
  const saldos = await prisma.journalEntryLine.groupBy({
    by: ['accountCode'],
    where: {
      companyId,
      entry: {
        fecha: { lte: new Date(fecha) },
        estado: 'POSTED',
      },
    },
    _sum: { debe: true, haber: true },
  });

  const balance = {
    activo: { circulante: 0, noCirculante: 0 },
    pasivo: { circulante: 0, noCirculante: 0 },
    patrimonioNeto: 0,
    fecha,
  };

  // Procesar saldos (simplificado)
  for (const saldo of saldos) {
    const neto = (saldo._sum.debe || 0) - (saldo._sum.haber || 0);
    const grupo = parseInt(saldo.accountCode!.charAt(0));

    if (grupo === 1) balance.patrimonioNeto += neto;
    else if (grupo === 2) balance.activo.noCirculante += neto;
    else if (grupo === 3 || grupo === 4) balance.activo.circulante += neto;
    else if (grupo === 5) balance.activo.circulante += neto;
  }

  return balance;
}

/**
 * Obtener Cuenta de Pérdidas y Ganancias (ingresos - gastos)
 */
export async function obtenerPyG(
  companyId: string,
  desde: string,
  hasta: string,
) {
  const movimientos = await prisma.journalEntryLine.groupBy({
    by: ['accountCode'],
    where: {
      companyId,
      entry: {
        fecha: { gte: new Date(desde), lte: new Date(hasta) },
      },
    },
    _sum: { debe: true, haber: true },
  });

  let ingresos = 0;
  let gastos = 0;

  for (const mov of movimientos) {
    const grupo = parseInt(mov.accountCode!.charAt(0));
    if (grupo === 7) {
      // Ventas e ingresos: naturaleza HABER → net = haber - debe
      ingresos += (mov._sum.haber || 0) - (mov._sum.debe || 0);
    } else if (grupo === 6) {
      // Compras y gastos: naturaleza DEBE → net positivo = debe - haber
      gastos += (mov._sum.debe || 0) - (mov._sum.haber || 0);
    }
  }

  return {
    desde,
    hasta,
    ingresos,
    gastos,
    resultadoExplotacion: ingresos - gastos,
  };
}

// ============================================================================
// ANALÍTICAS
// ============================================================================

/**
 * Evolución de ingresos y gastos por mes
 */
export async function obtenerEvolucionMensual(
  companyId: string,
  ano: number,
) {
  const movimientos = await prisma.journalEntry.findMany({
    where: {
      companyId,
      fecha: {
        gte: new Date(ano, 0, 1),
        lte: new Date(ano, 11, 31),
      },
    },
    include: { lineas: true },
  });

  const meses: Record<string, { ingresos: number; gastos: number }> = {};

  for (let i = 1; i <= 12; i++) {
    meses[i.toString().padStart(2, '0')] = { ingresos: 0, gastos: 0 };
  }

  for (const entry of movimientos) {
    const mes = (entry.fecha.getMonth() + 1).toString().padStart(2, '0');
    for (const linea of entry.lineas) {
      const grupo = parseInt(linea.accountCode!.charAt(0));
      if (grupo === 7) meses[mes].ingresos += linea.haber || 0;
      else if (grupo === 6) meses[mes].gastos += linea.debe || 0;
    }
  }

  return { ano, meses };
}

/**
 * Análisis por categoría (cliente, proveedor, proyecto, etc.)
 */
export async function obtenerAnalisisPorCategoria(
  companyId: string,
  tipo: 'CLIENTE' | 'PROVEEDOR' | 'CATEGORIA',
  desde: string,
  hasta: string,
) {
  void companyId; void tipo; void desde; void hasta;
  // Pendiente: requiere mapeo de JournalEntryLine a terceros (cliente/proveedor)
  // via invoiceId → Customer/Supplier. La estructura de datos está disponible
  // pero la agregación no está implementada.
  throw notImplemented('El análisis por categoría no está disponible.');
}

export const accountingEngineService = {
  contabilizarFacturaIngreso,
  contabilizarFacturaGasto,
  obtenerResumenIVA,
  obtenerResumenRetenciones,
  obtenerBalance,
  obtenerPyG,
  obtenerEvolucionMensual,
  obtenerAnalisisPorCategoria,
};
