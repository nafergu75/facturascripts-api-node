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
/** Asientos cuya cuenta de caja la ponia la app con otro criterio: no dicen cual usa la empresa. */
const ORIGENES_NOMINAS = ['NOMINA_PAGO', 'SEG_SOCIAL'];

/**
 * Por este orden:
 *  1. La que se haya puesto en las reglas contables (nominas.caja).
 *  2. La principal con mas apuntes (sin contar los de nominas; si solo hay de nominas, esos).
 *  3. Sin apuntes, la que traiga su plan de cuentas (la 57000000 de la gestoria).
 *  4. La 570 del PGC.
 * Una caja que no es la principal solo se elige si la principal no se usa ni esta en el plan.
 */
export async function cuentaCajaEmpresa(companyId: string, db: TransaccionBD | typeof prisma = prisma): Promise<{ codigo: string; nombre: string }> {
  const deCaja = { companyId, accountCode: { startsWith: CAJA_PGC } };
  const vivos = { estado: { in: ['DRAFT', 'POSTED'] } };
  const [reglas, plan, propios, deNominas] = await Promise.all([
    obtenerReglas(companyId),
    db.chartOfAccounts.findMany({ where: { companyId, codigo: { startsWith: CAJA_PGC } }, select: { codigo: true, nombre: true, activo: true }, orderBy: { codigo: 'asc' } }),
    db.journalEntryLine.groupBy({ by: ['accountCode'], where: { ...deCaja, entry: { ...vivos, origen: { notIn: ORIGENES_NOMINAS } } }, _count: { _all: true } }),
    db.journalEntryLine.groupBy({ by: ['accountCode'], where: { ...deCaja, entry: { ...vivos, origen: { in: ORIGENES_NOMINAS } } }, _count: { _all: true } }),
  ]);
  const con = (codigo: string) => ({ codigo, nombre: plan.find((c) => c.codigo === codigo)?.nombre || 'Caja' });

  const elegida = reglas.nominas?.caja?.trim();
  if (elegida && /^570\d{0,7}$/.test(elegida)) return con(elegida);

  const apagadas = new Set(plan.filter((c) => !c.activo).map((c) => c.codigo));
  const masUsada = (filas: typeof propios) =>
    filas
      .filter((f) => !apagadas.has(f.accountCode))
      .sort((a, b) => b._count._all - a._count._all || a.accountCode.length - b.accountCode.length || a.accountCode.localeCompare(b.accountCode))[0]?.accountCode;
  const principales = (filas: typeof propios) => filas.filter((f) => esPrincipal(f.accountCode));
  const subcuentas = plan.filter((c) => c.activo && c.codigo !== CAJA_PGC).map((c) => c.codigo);
  return con(masUsada(principales(propios)) ?? masUsada(principales(deNominas)) ?? subcuentas.find(esPrincipal) ?? masUsada(propios) ?? subcuentas[0] ?? CAJA_PGC);
}
