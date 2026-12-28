/**
 * D23: movimientos del banco que son pago de nóminas. Su texto puede llevar el nombre del
 * trabajador con lo que cobra, así que a quien no tiene permiso de Nóminas se le enseña
 * «Pago de nóminas» en su lugar y no los encuentra buscando por texto.
 *
 * Qué se considera pago de nóminas:
 *  - el movimiento conciliado al pagar las nóminas (referencia `nominas-pago:<asiento>`);
 *  - el enlazado con un asiento (`asiento:<id>`) que es el pago de las nóminas o que mueve
 *    una cuenta de sueldos;
 *  - el conciliado contra una cuenta de sueldos (`subcuenta:640…`, 641, 465 o 460);
 *  - el que lleva una categoría de tesorería de nóminas, entero o en una parte del desglose.
 *
 * Un cargo sin conciliar ni clasificar no se distingue de cualquier otro: conserva su texto.
 * Los pagos a la Seguridad Social y a Hacienda (`ss-pago:`, `modelo111-pago:`) no llevan
 * nombres de trabajadores y no se tapan.
 */
import type { Prisma } from '@prisma/client';
import { prisma } from '../config/database';

/** Texto que sustituye al del banco. */
export const TEXTO_PAGO_NOMINAS = 'Pago de nóminas';

/** Sueldos y salarios, indemnizaciones, remuneraciones pendientes de pago y anticipos de remuneraciones. */
const CUENTAS_DE_SUELDOS = ['640', '641', '465', '460'];
const REF_PAGO = 'nominas-pago:';
const REF_ASIENTO = 'asiento:';
/** ¿Es una cuenta de sueldos (640, 641, 465, 460 o una subcuenta suya)? */
export const esCuentaDeSueldos = (codigo: string): boolean => CUENTAS_DE_SUELDOS.some((c) => codigo.startsWith(c));
const REFS_DE_SUELDOS = [REF_PAGO, ...CUENTAS_DE_SUELDOS.map((c) => `subcuenta:${c}`)];

const sinTildes = (s: string): string => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

/** Categoría solo de nóminas: también lo son sus subcategorías. */
const esSoloDeNominas = (nombre: string): boolean => /nomina|sueldo|salario/.test(sinTildes(nombre));

/**
 * ¿Es de nóminas una categoría de tesorería? Las categorías no tienen clave fija: se mira
 * el nombre («Nóminas», «Sueldos»…), que es el de la plantilla y el usuario puede cambiar.
 * T-05: también la principal de la plantilla, «RRHH / Retribuciones», asignada directamente.
 */
export const esCategoriaDeNominas = (nombre: string): boolean => esSoloDeNominas(nombre) || sinTildes(nombre).includes('retribuciones');

/**
 * Categorías de nóminas de la empresa, con las subcategorías de una que sea solo de nóminas.
 * De «RRHH / Retribuciones» no se heredan: agrupa también «Seguridad Social», que no se tapa.
 */
async function categoriasDeNominas(companyId: string): Promise<string[]> {
  const todas = await prisma.treasuryCategory.findMany({ where: { companyId }, select: { id: true, nombre: true, parentId: true } });
  const soloNominas = new Set(todas.filter((c) => esSoloDeNominas(c.nombre)).map((c) => c.id));
  return todas.filter((c) => esCategoriaDeNominas(c.nombre) || (c.parentId !== null && soloNominas.has(c.parentId))).map((c) => c.id);
}

/** De esos asientos, los que son el pago de las nóminas o mueven una cuenta de sueldos. */
async function asientosDeSueldos(companyId: string, ids: string[]): Promise<Set<string>> {
  const out = new Set<string>();
  for (let i = 0; i < ids.length; i += 1000) {
    const filas = await prisma.journalEntry.findMany({
        where: {
          companyId,
          id: { in: ids.slice(i, i + 1000) },
          OR: [
            { origen: 'NOMINA_PAGO' },
            { invoiceType: 'NOMINA_PAGO' },
            { lineas: { some: { OR: CUENTAS_DE_SUELDOS.map((c) => ({ accountCode: { startsWith: c } })) } } },
          ],
        },
        select: { id: true },
    });
    for (const f of filas) out.add(f.id);
  }
  return out;
}

/**
 * Ids de los movimientos de la empresa que son pago de nóminas. `filtro` acota dónde se
 * mira (una cuenta, unos ids): sin él, todos los de la empresa.
 */
export async function idsMovimientosDeNomina(companyId: string, filtro: Prisma.BankMovementWhereInput = {}): Promise<Set<string>> {
  const categorias = await categoriasDeNominas(companyId);
  const candidatos = await prisma.bankMovement.findMany({
      where: {
        AND: [
          filtro,
          {
            companyId,
            OR: [
              ...REFS_DE_SUELDOS.map((r) => ({ referencia: { startsWith: r } })),
              { referencia: { startsWith: REF_ASIENTO } },
              ...(categorias.length ? [{ categoriaId: { in: categorias } }, { partes: { some: { categoriaId: { in: categorias } } } }] : []),
            ],
          },
        ],
      },
      select: { id: true, referencia: true, categoriaId: true, partes: { select: { categoriaId: true } } },
  });
  const deCategoria = new Set(categorias);
  const ids = new Set<string>();
  const porAsiento: Array<{ id: string; asientoId: string }> = [];
  for (const m of candidatos) {
    const referencia = m.referencia ?? '';
    const clasificado = (m.categoriaId !== null && deCategoria.has(m.categoriaId)) || m.partes.some((p) => p.categoriaId !== null && deCategoria.has(p.categoriaId));
    if (clasificado || REFS_DE_SUELDOS.some((r) => referencia.startsWith(r))) ids.add(m.id);
    else if (referencia.startsWith(REF_ASIENTO)) porAsiento.push({ id: m.id, asientoId: referencia.slice(REF_ASIENTO.length) });
  }
  if (porAsiento.length) {
    const deSueldos = await asientosDeSueldos(companyId, [...new Set(porAsiento.map((p) => p.asientoId))]);
    for (const p of porAsiento) if (deSueldos.has(p.asientoId)) ids.add(p.id);
  }
  return ids;
}

/** Referencias que pone la app al conciliar (`asiento:<id>`, `subcuenta:640`…): no llevan texto del banco. */
const REF_INTERNA = /^(asiento|subcuenta|cobro|factura|partida|nominas-pago|ss-pago|modelo111-pago):\S+$/;

/**
 * La referencia de un pago de nóminas tapado. La interna se conserva (la pantalla de
 * conciliación la usa); la que trae el extracto del banco puede llevar el nombre: no sale.
 */
export const referenciaTapada = (referencia: string | null | undefined): string | undefined =>
  referencia && REF_INTERNA.test(referencia) ? referencia : undefined;

/** El movimiento con «Pago de nóminas» en vez del texto del banco, sin la referencia del banco, y sus partes sin texto. */
export function movimientoTapado<T extends { concepto: string; referencia?: string | null }>(m: T): T {
  const partes = (m as { partes?: unknown }).partes;
  return {
    ...m,
    concepto: TEXTO_PAGO_NOMINAS,
    referencia: referenciaTapada(m.referencia),
    ...(Array.isArray(partes) && { partes: partes.map((p: object) => ({ ...p, concepto: null })) }),
  };
}

/**
 * Los mismos movimientos, con los que son pago de nóminas tapados si quien los pide no
 * tiene permiso de Nóminas. Con permiso no consulta nada y los devuelve tal cual.
 * `filtro`: dónde buscar los de nómina (por defecto, entre los propios movimientos).
 */
export async function taparMovimientosDeNomina<T extends { id: string; concepto: string; referencia?: string | null }>(
  companyId: string,
  movimientos: T[],
  puedeNominas: boolean,
  filtro?: Prisma.BankMovementWhereInput,
): Promise<T[]> {
  if (puedeNominas || !movimientos.length) return movimientos;
  const ids = await idsMovimientosDeNomina(companyId, filtro ?? (movimientos.length <= 1000 ? { id: { in: movimientos.map((m) => m.id) } } : {}));
  return ids.size ? movimientos.map((m) => (ids.has(m.id) ? movimientoTapado(m) : m)) : movimientos;
}
