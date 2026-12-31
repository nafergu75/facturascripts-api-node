/**
 * La cuenta de caja de la empresa: UNA para todo lo que se mueve en efectivo (cobros y pagos de
 * facturas, facturas pendientes de la carga, nominas y seguros sociales). Si cada parte de la app
 * elige la suya (570 en unas, 570000 en otras), el diario cuadra pero el balance saca el efectivo
 * en una cuenta y una deuda en la otra.
 */
import { prisma, type TransaccionBD } from '../config/database';
import { obtenerReglas } from './reglasContables.service';

const CAJA_PGC = '570';
/** La caja principal: 570, 570000, 57000000... Las demas (57000001) son otras cajas de la empresa. */
const esPrincipal = (codigo: string) => /^5700*$/.test(codigo);
/** Pagos cuya cuenta de caja la ponia la app con otro criterio (nominas, seguros sociales y modelo 111): no dicen cual usa la empresa. */
const ORIGENES_NOMINAS = ['NOMINA_PAGO', 'SEG_SOCIAL'];
const PAGO_111 = { invoiceType: { startsWith: 'MODELO_111' } };

/**
 * Por este orden:
 *  1. La que se haya puesto en las reglas contables (nominas.caja).
 *  2. La PRIMERA que uso la empresa: con la contabilidad de la gestoria, la de la apertura o el
 *     diario que trajo. Por fecha y no por numero de apuntes: asi no cambia a mitad de camino por
 *     unos cobros o un apunte suelto en otra. El mismo dia, antes la principal y la mas usada.
 *  3. Si solo hay pagos de nominas, la de esos pagos.
 *  4. Sin apuntes, la que traiga su plan de cuentas (la 57000000 de la gestoria); si no, la 570 del PGC.
 * Solo cuentan los asientos en firme.
 */
export async function cuentaCajaEmpresa(companyId: string, db: TransaccionBD | typeof prisma = prisma): Promise<{ codigo: string; nombre: string }> {
  const deCaja = { companyId, accountCode: { startsWith: CAJA_PGC } };
  // invoiceType puede ser nulo (apertura, asientos manuales): un NOT a secas los dejaria fuera en SQL.
  const propio = { estado: 'POSTED', origen: { notIn: ORIGENES_NOMINAS }, OR: [{ invoiceType: null }, { NOT: PAGO_111 }] };
  const deNominas = { estado: 'POSTED', OR: [{ origen: { in: ORIGENES_NOMINAS } }, PAGO_111] };
  const usos = (entry: typeof propio | typeof deNominas) => db.journalEntryLine.groupBy({ by: ['accountCode'], where: { ...deCaja, entry }, _count: { _all: true } });
  const [reglas, plan, propias, nominas] = await Promise.all([
    obtenerReglas(companyId),
    db.chartOfAccounts.findMany({ where: { companyId, codigo: { startsWith: CAJA_PGC } }, select: { codigo: true, nombre: true, activo: true }, orderBy: { codigo: 'asc' } }),
    usos(propio),
    usos(deNominas),
  ]);
  const con = (codigo: string) => ({ codigo, nombre: plan.find((c) => c.codigo === codigo)?.nombre || 'Caja' });

  const elegida = reglas.nominas?.caja?.trim();
  if (elegida && /^570\d{0,7}$/.test(elegida)) return con(elegida);

  const apagadas = new Set(plan.filter((c) => !c.activo).map((c) => c.codigo));
  const primera = async (filas: typeof propias, entry: typeof propio | typeof deNominas): Promise<string | undefined> => {
    const vivas = filas.filter((f) => !apagadas.has(f.accountCode));
    if (vivas.length < 2) return vivas[0]?.accountCode;
    const conFecha = await Promise.all(
      vivas.map(async (f) => {
        const a = await db.journalEntry.findFirst({ where: { ...entry, companyId, lineas: { some: { companyId, accountCode: f.accountCode } } }, select: { fecha: true }, orderBy: { fecha: 'asc' } });
        return { codigo: f.accountCode, apuntes: f._count._all, desde: a?.fecha.getTime() ?? Infinity };
      }),
    );
    const orden = (a: number, b: number) => (a === b ? 0 : a < b ? -1 : 1);
    return conFecha.sort(
      (a, b) =>
        orden(a.desde, b.desde) ||
        Number(esPrincipal(b.codigo)) - Number(esPrincipal(a.codigo)) ||
        b.apuntes - a.apuntes ||
        a.codigo.length - b.codigo.length ||
        a.codigo.localeCompare(b.codigo),
    )[0].codigo;
  };
  const subcuentas = plan.filter((c) => c.activo && c.codigo !== CAJA_PGC).map((c) => c.codigo);
  return con((await primera(propias, propio)) ?? (await primera(nominas, deNominas)) ?? subcuentas.find(esPrincipal) ?? subcuentas[0] ?? CAJA_PGC);
}
