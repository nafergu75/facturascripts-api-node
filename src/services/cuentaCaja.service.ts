/**
 * La cuenta de caja de la empresa: UNA para todo lo que se mueve en efectivo (cobros y pagos de
 * facturas, facturas pendientes de la carga, nominas y seguros sociales). Si cada parte de la app
 * elige la suya (570 en unas, 570000 en otras), el diario cuadra pero el balance saca el efectivo
 * en una cuenta y una deuda en la otra.
 */
import type { Prisma } from '@prisma/client';
import { prisma, type TransaccionBD } from '../config/database';
import { TIPO_MANUAL_ANULACION, TIPO_MANUAL_ANULADO } from '../domain/asiento-manual.model';
import { obtenerReglas } from './reglasContables.service';

const CAJA_PGC = '570';
/** La caja principal: 570, 570000, 57000000... Las demas (57000001) son otras cajas de la empresa. */
const esPrincipal = (codigo: string) => /^5700*$/.test(codigo);
/** Pagos cuya cuenta de caja la ponia la app con otro criterio (nominas, seguros sociales y modelo 111): no dicen cual usa la empresa. */
const PAGO_NOMINAS = { OR: [{ origen: { in: ['NOMINA_PAGO', 'SEG_SOCIAL'] } }, { invoiceType: { startsWith: 'MODELO_111' } }] };
/** Lo que trae la gestoria: aperturas y diarios importados (la apertura que hace la app al cerrar un año lleva el mismo origen). */
const DE_LA_GESTORIA = { OR: [{ origen: { in: ['APERTURA', 'APERTURA_AJUSTE', 'IMPORTACION'] } }, { origen: { startsWith: 'HISTORICO' } }] };
const MANUAL_ANULADO = { invoiceType: { in: [TIPO_MANUAL_ANULADO, TIPO_MANUAL_ANULACION] } };
/** invoiceType puede ser nulo (apertura, asientos manuales): un NOT a secas los dejaria fuera en SQL. */
const PROPIO = { NOT: { origen: { in: ['NOMINA_PAGO', 'SEG_SOCIAL'] } }, OR: [{ invoiceType: null }, { NOT: { OR: [{ invoiceType: { startsWith: 'MODELO_111' } }, MANUAL_ANULADO] } }] };

interface Uso {
  codigo: string;
  apuntes: number;
  desde: number;
}
/** Antes la principal; entre iguales, la primera que se uso, y si empatan, la mas usada. */
function mejor(usos: Uso[]): string | undefined {
  return [...usos].sort(
    (a, b) =>
      Number(esPrincipal(b.codigo)) - Number(esPrincipal(a.codigo)) ||
      a.desde - b.desde ||
      b.apuntes - a.apuntes ||
      a.codigo.length - b.codigo.length ||
      a.codigo.localeCompare(b.codigo),
  )[0]?.codigo;
}

/**
 * Por este orden:
 *  1. La que se haya puesto en las reglas contables (nominas.caja).
 *  2. La que trajo la gestoria: aquella cuyo primer apunte es de su apertura o de su diario. Si solo
 *     trajo dinero en otra caja (57000001) y la principal (57000000) esta en el plan a cero, la principal.
 *  3. La principal (570, 570000...) que use la empresa; si solo la usan las nominas, esa.
 *  4. Sin apuntes, la principal que traiga su plan de cuentas; si no, la 570 del PGC.
 * Una segunda caja (570001) no pasa a ser la de la empresa por usarla: hay que ponerla en las reglas.
 * Asi la cuenta no cambia a mitad de camino por un apunte suelto, atrasado o anulado, que es lo que
 * parte la caja en dos. Solo cuentan los asientos en firme.
 */
export async function cuentaCajaEmpresa(companyId: string, db: TransaccionBD | typeof prisma = prisma): Promise<{ codigo: string; nombre: string }> {
  const contar = (entry: Prisma.JournalEntryWhereInput) =>
    db.journalEntryLine.groupBy({ by: ['accountCode'], where: { companyId, accountCode: { startsWith: CAJA_PGC }, entry: { estado: 'POSTED', ...entry } }, _count: { _all: true } });
  const [reglas, plan, gestoria, propias, nominas] = await Promise.all([
    obtenerReglas(companyId),
    db.chartOfAccounts.findMany({ where: { companyId, codigo: { startsWith: CAJA_PGC } }, select: { codigo: true, nombre: true, activo: true }, orderBy: { codigo: 'asc' } }),
    contar(DE_LA_GESTORIA),
    contar(PROPIO),
    contar(PAGO_NOMINAS),
  ]);
  const con = (codigo: string) => ({ codigo, nombre: plan.find((c) => c.codigo === codigo)?.nombre || 'Caja' });

  const elegida = reglas.nominas?.caja?.trim();
  if (elegida && /^570\d{0,7}$/.test(elegida)) return con(elegida);

  const apagadas = new Set(plan.filter((c) => !c.activo).map((c) => c.codigo));
  const activas = plan.filter((c) => c.activo && c.codigo !== CAJA_PGC).map((c) => c.codigo);
  const primero = (codigo: string, entry: Prisma.JournalEntryWhereInput) =>
    db.journalEntry.findFirst({ where: { companyId, estado: 'POSTED', ...entry, lineas: { some: { companyId, accountCode: codigo } } }, select: { fecha: true }, orderBy: { fecha: 'asc' } });
  const usos = async (filas: typeof propias, entry: Prisma.JournalEntryWhereInput): Promise<Uso[]> =>
    Promise.all(
      filas
        .filter((f) => !apagadas.has(f.accountCode))
        .map(async (f) => ({ codigo: f.accountCode, apuntes: f._count._all, desde: (await primero(f.accountCode, entry))?.fecha.getTime() ?? 0 })),
    );

  const traidas: Uso[] = [];
  for (const u of await usos(gestoria, DE_LA_GESTORIA)) {
    // Con apuntes de antes, la apertura es la que hizo la app al cerrar el año.
    if (!(await primero(u.codigo, { NOT: DE_LA_GESTORIA, fecha: { lt: new Date(u.desde) } }))) traidas.push(u);
  }
  const traida = mejor(traidas);
  if (traida) {
    const principal = CAJA_PGC.padEnd(traida.length, '0');
    return con(!esPrincipal(traida) && activas.includes(principal) ? principal : traida);
  }
  const principales = (filas: typeof propias) => filas.filter((f) => esPrincipal(f.accountCode));
  return con(mejor(await usos(principales(propias), PROPIO)) ?? mejor(await usos(principales(nominas), PAGO_NOMINAS)) ?? activas.find(esPrincipal) ?? CAJA_PGC);
}
