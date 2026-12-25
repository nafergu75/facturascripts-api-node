/**
 * MC-01: lo común a los asientos fiscales que hace la app a petición del
 * usuario (liquidación del IVA, Impuesto sobre Sociedades y aplicación del
 * resultado). Mismo patrón que el traspaso a la 4709 (aeatRetenciones/
 * traspaso4709.ts): asiento POSTED con origen AJUSTE_MANUAL, ligado a su
 * modelo y periodo por invoiceType + invoiceId, que no se repite y se anula por
 * su propia ruta (el servicio de asiento manual los rechaza: no son MANUAL).
 *
 * Todos los importes de este módulo van en céntimos, salvo saldosA (euros,
 * como saldosDelEjercicio). Convenio de signos: debe − haber.
 */
import { prisma } from '../../config/database';
import { crearAsientoConApuntes } from '../asientos.service';
import { obtenerAsientosHastaFinDe, saldosDelEjercicio, tipoAsiento } from '../contabilidadDatos.service';
import { asegurarCuentas } from '../nominas/plan';
import type { TransaccionBD } from '../../config/database';

export const TIPO_LIQUIDACION_IVA = 'LIQUIDACION_IVA';
export const TIPO_LIQUIDACION_IVA_ANULADA = 'LIQUIDACION_IVA_ANULADA';
export const TIPO_IMPUESTO_SOCIEDADES = 'IMPUESTO_SOCIEDADES';
export const TIPO_APLICACION_RESULTADO = 'APLICACION_RESULTADO';
export const TIPOS_ASIENTO_FISCAL = [TIPO_LIQUIDACION_IVA, TIPO_LIQUIDACION_IVA_ANULADA, TIPO_IMPUESTO_SOCIEDADES, TIPO_APLICACION_RESULTADO];

/** Línea de un asiento fiscal, en céntimos. */
export interface LineaLiq {
  cuenta: string;
  nombre: string;
  debe: number;
  haber: number;
}

export interface AsientoVinculado {
  asientoId: string;
  numero: string;
  fecha: string;
  invoiceId: string;
  lineas: LineaLiq[];
}

type DbLectura = Pick<typeof prisma, 'journalEntry'>;

const cent = (n: unknown) => Math.round(Number(n ?? 0) * 100);

/** El asiento vigente (no REVERSED) de ese tipo con alguna de esas claves, o null. */
export async function asientoVinculado(db: DbLectura, companyId: string, invoiceType: string, invoiceIds: string[]): Promise<AsientoVinculado | null> {
  const a = await db.journalEntry.findFirst({
    where: { companyId, invoiceType, invoiceId: { in: invoiceIds }, estado: { not: 'REVERSED' } },
    include: { lineas: true },
    orderBy: { fecha: 'asc' },
  });
  if (!a) return null;
  return {
    asientoId: a.id,
    numero: a.numeroAsiento,
    fecha: a.fecha.toISOString().slice(0, 10),
    invoiceId: a.invoiceId ?? '',
    lineas: a.lineas.map((l) => ({ cuenta: l.accountCode, nombre: l.accountName ?? '', debe: cent(l.debe), haber: cent(l.haber) })),
  };
}

/**
 * Movimiento (debe − haber, en céntimos) de cada subcuenta que empieza por
 * alguno de los prefijos, en asientos POSTED entre dos fechas. Solo asientos
 * normales (fuera apertura, regularización y cierre) y sin los tipos
 * indicados. El filtro de tipos se hace aquí y no con `notIn` en Prisma, que
 * descarta las filas con invoiceType NULL.
 */
export async function movimientosPorCuenta(companyId: string, prefijos: string[], desde: string, hasta: string, excluirTipos: string[]): Promise<Map<string, number>> {
  const lineas = await prisma.journalEntryLine.findMany({
    where: {
      companyId,
      OR: prefijos.map((p) => ({ accountCode: { startsWith: p } })),
      entry: { estado: 'POSTED', fecha: { gte: new Date(`${desde}T00:00:00Z`), lte: new Date(`${hasta}T23:59:59Z`) } },
    },
    select: { accountCode: true, debe: true, haber: true, entry: { select: { origen: true, descripcion: true, invoiceType: true } } },
  });
  const m = new Map<string, number>();
  for (const l of lineas) {
    if (tipoAsiento(l.entry.origen, l.entry.descripcion) !== 'NORMAL') continue;
    if (l.entry.invoiceType && excluirTipos.includes(l.entry.invoiceType)) continue;
    m.set(l.accountCode, (m.get(l.accountCode) ?? 0) + cent(l.debe) - cent(l.haber));
  }
  return m;
}

/**
 * Saldo deudor (euros) de cada cuenta de balance a una fecha, desde la apertura
 * de su año si la hay. Deja fuera regularización y cierre y, si se indica, un
 * asiento (el propio, para comparar lo apuntado con lo que saldría hoy).
 */
export async function saldosA(companyId: string, fecha: string, sinAsientoId?: string): Promise<Map<string, number>> {
  const anio = Number(fecha.slice(0, 4));
  const asientos = (await obtenerAsientosHastaFinDe(companyId, anio)).filter((a) => a.fecha <= fecha && (!sinAsientoId || a.idasiento !== sinAsientoId));
  return saldosDelEjercicio(asientos, anio).balance;
}

/** Suma en céntimos del saldo deudor de las cuentas con ese prefijo. */
export function saldoPrefijo(saldos: Map<string, number>, prefijo: string): number {
  let s = 0;
  for (const [cuenta, v] of saldos) if (cuenta.startsWith(prefijo)) s += cent(v);
  return s;
}

/** Saldos en céntimos de las cuentas con ese prefijo que no están a cero. */
export function saldosDePrefijo(saldos: Map<string, number>, prefijo: string): Map<string, number> {
  const m = new Map<string, number>();
  for (const [cuenta, v] of saldos) if (cuenta.startsWith(prefijo) && cent(v) !== 0) m.set(cuenta, cent(v));
  return m;
}

/**
 * La subcuenta con ese prefijo que más usa la empresa en asientos
 * contabilizados (si la apertura de la gestoría trajo la '47500000', esa); si
 * no usa ninguna, `porDefecto`.
 */
export async function cuentaDe(companyId: string, prefijo: string, porDefecto: string): Promise<string> {
  const lineas = await prisma.journalEntryLine.findMany({
    where: { companyId, accountCode: { startsWith: prefijo }, entry: { estado: 'POSTED' } },
    select: { accountCode: true },
    take: 2000,
  });
  const veces = new Map<string, number>();
  for (const l of lineas) veces.set(l.accountCode, (veces.get(l.accountCode) ?? 0) + 1);
  return [...veces].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] ?? porDefecto;
}

/** Quita las líneas de importe cero. */
export function limpiarLineas(lineas: LineaLiq[]): LineaLiq[] {
  return lineas.filter((l) => l.debe > 0 || l.haber > 0);
}

/** Las líneas comparables de dos asientos (cuenta, debe y haber), sin importar el orden. */
export function mismasLineas(a: LineaLiq[], b: LineaLiq[]): boolean {
  const clave = (l: LineaLiq[]) =>
    l
      .map((x) => `${x.cuenta}|${x.debe}|${x.haber}`)
      .sort()
      .join(';');
  return clave(a) === clave(b);
}

/**
 * Graba el asiento fiscal dentro de la transacción: da de alta las cuentas que
 * falten (antes, fuera: prepararPlanEmpresa) y lo crea POSTED exigiendo cuadre.
 */
export async function grabarAsientoFiscal(
  tx: TransaccionBD,
  companyId: string,
  p: { fecha: string; concepto: string; lineas: LineaLiq[]; invoiceType: string; invoiceId: string; referencia: string },
): Promise<{ asientoId: string; numero: string }> {
  const cuentas = new Map<string, string>();
  for (const l of p.lineas) if (!cuentas.has(l.cuenta)) cuentas.set(l.cuenta, l.nombre);
  await asegurarCuentas(tx, companyId, [...cuentas].map(([codigo, nombre]) => ({ codigo, nombre })));
  const creado = await crearAsientoConApuntes(companyId, {
    tx,
    fecha: p.fecha,
    concepto: p.concepto,
    apuntes: p.lineas.map((l) => ({ subcuenta: l.cuenta, concepto: l.nombre, debe: l.debe / 100, haber: l.haber / 100 })),
    origen: 'AJUSTE_MANUAL',
    invoiceId: p.invoiceId,
    invoiceType: p.invoiceType,
    referencia: p.referencia,
    exigirCuadre: true,
  });
  return { asientoId: String(creado.asiento.idasiento), numero: String(creado.asiento.numero) };
}

export const eur = (centimos: number) => `${(centimos / 100).toLocaleString('es-ES', { minimumFractionDigits: 2, maximumFractionDigits: 2, useGrouping: true })} €`;
