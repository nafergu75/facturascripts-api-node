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
/** Pagos en efectivo que hace la app y no estan en los cobros y pagos de facturas: nominas, seguros sociales y modelo 111. */
const PAGO_NOMINAS = { OR: [{ origen: { in: ['NOMINA_PAGO', 'SEG_SOCIAL'] } }, { invoiceType: { startsWith: 'MODELO_111' } }] };
/** Aperturas y diarios importados. La apertura que hace la app al cerrar un año lleva el mismo origen. */
const DE_LA_GESTORIA = { OR: [{ origen: { in: ['APERTURA', 'APERTURA_AJUSTE', 'IMPORTACION'] } }, { origen: { startsWith: 'HISTORICO' } }] };
/** Notas con las que entran en el plan las cuentas de la gestoria (planCuentas, planAnterior y la carga de arranque). */
const NOTA_DE_LA_GESTORIA = /^(Creada al importar|Traída del plan contable anterior|Arranque )/;

/**
 * La cuenta con la que la app apunta lo que se mueve en efectivo. Lo que importa es que NO cambie sola
 * (un apunte suelto, atrasado o anulado, o un año cerrado, partirian la caja en dos):
 *  1. La que se haya puesto en las reglas contables (nominas.caja).
 *  2. La del ultimo cobro o pago en efectivo hecho en la app, aunque se anulara. Solo se deja si se
 *     desactiva, o si era la 570 que pone la app por defecto y la gestoria trae despues su principal.
 *  3. Antes del primero, la que trajo la gestoria: la principal (57000000) o, si solo trajo dinero en
 *     otra (57000001), esa, salvo que la principal este en el plan a cero.
 *  4. La principal del plan, o la unica que trajera el plan de la gestoria.
 *  5. La 570 del PGC.
 * Una segunda caja dada de alta a mano (570001) no es la de la empresa por usarla: se pone en las reglas.
 */
export async function cuentaCajaEmpresa(companyId: string, db: TransaccionBD | typeof prisma = prisma): Promise<{ codigo: string; nombre: string }> {
  const deCaja = { companyId, accountCode: { startsWith: CAJA_PGC } };
  const [reglas, plan, cobro, pago, gestoria] = await Promise.all([
    obtenerReglas(companyId),
    db.chartOfAccounts.findMany({ where: { companyId, codigo: { startsWith: CAJA_PGC } }, select: { codigo: true, nombre: true, activo: true, notas: true }, orderBy: { codigo: 'asc' } }),
    db.invoicePayment.findFirst({ where: { companyId, cuentaTesoreria: { startsWith: CAJA_PGC } }, select: { cuentaTesoreria: true, createdAt: true }, orderBy: { createdAt: 'desc' } }),
    db.journalEntry.findFirst({
      where: { companyId, ...PAGO_NOMINAS, lineas: { some: deCaja } },
      select: { createdAt: true, lineas: { where: deCaja, select: { accountCode: true }, take: 1 } },
      orderBy: { createdAt: 'desc' },
    }),
    db.journalEntryLine.groupBy({ by: ['accountCode'], where: { ...deCaja, entry: { estado: 'POSTED', ...DE_LA_GESTORIA } }, _count: { _all: true } }),
  ]);
  const con = (codigo: string) => ({ codigo, nombre: plan.find((c) => c.codigo === codigo)?.nombre || 'Caja' });

  const elegida = reglas.nominas?.caja?.trim();
  if (elegida && /^570\d{0,7}$/.test(elegida)) return con(elegida);

  const activa = (codigo: string) => plan.find((c) => c.codigo === codigo)?.activo !== false;
  const traidas = gestoria
    .filter((g) => activa(g.accountCode))
    .sort((a, b) => Number(esPrincipal(b.accountCode)) - Number(esPrincipal(a.accountCode)) || b._count._all - a._count._all || a.accountCode.localeCompare(b.accountCode))
    .map((g) => g.accountCode);

  const enUso = cobro && (!pago || cobro.createdAt >= pago.createdAt) ? cobro.cuentaTesoreria : pago?.lineas[0]?.accountCode;
  if (enUso && activa(enUso)) {
    const porDefecto = enUso === CAJA_PGC && !traidas.includes(CAJA_PGC);
    return con(porDefecto && traidas[0] && esPrincipal(traidas[0]) ? traidas[0] : enUso);
  }

  const delPlan = plan.filter((c) => c.activo && c.codigo !== CAJA_PGC);
  for (const codigo of traidas) {
    // Con apuntes de antes, la apertura es la que hizo la app al cerrar el año.
    if (!esPrincipal(codigo) && (await usadaAntes(db, companyId, codigo))) continue;
    const principal = CAJA_PGC.padEnd(codigo.length, '0');
    return con(delPlan.some((c) => c.codigo === principal) ? principal : codigo);
  }
  const importadas = delPlan.filter((c) => NOTA_DE_LA_GESTORIA.test(c.notas ?? ''));
  return con(delPlan.find((c) => esPrincipal(c.codigo))?.codigo ?? (importadas.length === 1 ? importadas[0].codigo : CAJA_PGC));
}

/** Si la cuenta tenia apuntes en firme antes del primero que trajo una apertura o un diario. */
async function usadaAntes(db: TransaccionBD | typeof prisma, companyId: string, codigo: string): Promise<boolean> {
  const enCuenta = { companyId, estado: 'POSTED', lineas: { some: { companyId, accountCode: codigo } } };
  const traido = await db.journalEntry.findFirst({ where: { ...enCuenta, ...DE_LA_GESTORIA }, select: { fecha: true }, orderBy: { fecha: 'asc' } });
  return !!traido && !!(await db.journalEntry.findFirst({ where: { ...enCuenta, NOT: DE_LA_GESTORIA, fecha: { lt: traido.fecha } }, select: { id: true } }));
}
