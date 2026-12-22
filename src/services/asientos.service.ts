import { prisma, type TransaccionBD } from '../config/database';
import { aCentimos } from '../utils/money';
import { FacturaContable } from '../domain/factura.model';
import { badRequest } from '../utils/http-errors';
import { exigirFechaContabilizable } from './periodos.service';

const round2 = (n: number): number => Math.round((n + Number.EPSILON) * 100) / 100;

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
