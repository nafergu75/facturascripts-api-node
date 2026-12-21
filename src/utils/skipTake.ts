import { badRequest } from './http-errors';

/**
 * CAL-13: paginacion skip/take de los listados, acotada.
 *
 * Criterio (el mismo en todos los listados que lo usan):
 * - Sin valor (o vacio): el de por defecto.
 * - Valor numerico fuera de rango: se recorta (take a 1..maximo, skip a >= 0)
 *   y los decimales se truncan. Asi un take=100000 no pide la tabla entera y
 *   un skip=-5 no llega a Prisma (que daba un 500).
 * - Valor que no es un numero (take=abc, take[]=1): 400. Antes llegaba NaN a
 *   Prisma y salia un 500.
 */
export const TAKE_POR_DEFECTO = 50;
export const TAKE_MAXIMO = 500;
/** Un skip mayor no devuelve nada y Prisma no lo admite como entero. */
const SKIP_MAXIMO = 1_000_000_000;

export interface OpcionesSkipTake {
  takePorDefecto?: number;
  takeMaximo?: number;
}

/** Numero de la query: undefined si no viene; 400 si no es un numero. */
function numeroDeQuery(valor: unknown, nombre: string): number | undefined {
  if (valor === undefined || valor === null || valor === '') return undefined;
  const texto = typeof valor === 'number' ? String(valor) : typeof valor === 'string' ? valor.trim() : null;
  const n = texto === null || texto === '' ? NaN : Number(texto);
  if (!Number.isFinite(n)) throw badRequest(`El parámetro «${nombre}» tiene que ser un número.`);
  return n;
}

function acotar(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function limites(opciones: OpcionesSkipTake) {
  const takeMaximo = Math.max(1, Math.trunc(opciones.takeMaximo ?? TAKE_MAXIMO));
  const takePorDefecto = acotar(opciones.takePorDefecto ?? Math.min(TAKE_POR_DEFECTO, takeMaximo), 1, takeMaximo);
  return { takeMaximo, takePorDefecto };
}

/** skip/take de la query (?skip=&take=), acotados. */
export function parseSkipTake(
  query: { skip?: unknown; take?: unknown },
  opciones: OpcionesSkipTake = {},
): { skip: number; take: number } {
  const { takeMaximo, takePorDefecto } = limites(opciones);
  const take = numeroDeQuery(query.take, 'take');
  const skip = numeroDeQuery(query.skip, 'skip');
  return {
    take: take === undefined ? takePorDefecto : acotar(take, 1, takeMaximo),
    skip: skip === undefined ? 0 : acotar(skip, 0, SKIP_MAXIMO),
  };
}

/** Lo mismo para los listados por pagina (?page=&limit=): page >= 1. */
export function parsePageLimit(
  query: { page?: unknown; limit?: unknown },
  opciones: OpcionesSkipTake = {},
): { page: number; limit: number; skip: number; take: number } {
  const { takeMaximo, takePorDefecto } = limites(opciones);
  const limite = numeroDeQuery(query.limit, 'limit');
  const pagina = numeroDeQuery(query.page, 'page');
  const limit = limite === undefined ? takePorDefecto : acotar(limite, 1, takeMaximo);
  const page = pagina === undefined ? 1 : acotar(pagina, 1, Math.max(1, Math.floor(SKIP_MAXIMO / limit) + 1));
  return { page, limit, skip: (page - 1) * limit, take: limit };
}

/**
 * Tope de las listas de movimientos bancarios que se devuelven enteras (array):
 * GET /bancos/movimientos y GET /treasury/bank-accounts/:id/movements.
 */
export const TOPE_MOVIMIENTOS = 1000;
