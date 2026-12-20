/**
 * Consulta del listado de asientos del motor contable
 * (GET /accounting/journal-entries), sin BD (CAL-03).
 *
 *  - estado: uno o varios separados por comas («DRAFT,PENDING_REVIEW»).
 *    SUSTITUIDO es el asiento retirado al traer la contabilidad de la gestoria
 *    (en la base va con su texto, ESTADO_SUSTITUIDO).
 *  - desde / hasta: AAAA-MM-DD, de dia completo: hasta entra entero (se filtra
 *    por < el dia siguiente, como cargarAsientos de los informes).
 *  - page / limit: si llega alguno, el listado va paginado ({ items, total });
 *    si no, el modo antiguo (un array, con tope).
 */
import { badRequest } from './http-errors';
import { parsePagination, type PaginationParams } from './pagination';
import { ESTADO_SUSTITUIDO } from '../domain/asientosCierre';

export const ESTADOS_ASIENTO = ['DRAFT', 'PENDING_REVIEW', 'POSTED', 'REVERSED', 'SUSTITUIDO'] as const;

/** Asientos que devuelve como mucho el listado sin paginar (modo antiguo). */
export const MAX_LISTADO_SIN_PAGINAR = 1000;

export interface FiltrosListadoAsientos {
  estados?: string[];
  origen?: string;
  desde?: Date;
  /** El dia siguiente a «hasta», a las 00:00 UTC: se filtra con `lt`. */
  hastaExcl?: Date;
}

const ISO = /^\d{4}-\d{2}-\d{2}$/;

/** AAAA-MM-DD a [inicio del dia, inicio del dia siguiente) en UTC, o null si no es una fecha real. */
export function diaCompleto(texto: string): { inicio: Date; siguiente: Date } | null {
  if (!ISO.test(texto)) return null;
  const [y, m, d] = texto.split('-').map(Number);
  const inicio = new Date(Date.UTC(y, m - 1, d));
  if (inicio.toISOString().slice(0, 10) !== texto) return null;
  return { inicio, siguiente: new Date(Date.UTC(y, m - 1, d + 1)) };
}

function fecha(query: Record<string, unknown>, campo: 'desde' | 'hasta') {
  const v = query[campo];
  if (v === undefined || v === '') return undefined;
  const dia = typeof v === 'string' ? diaCompleto(v) : null;
  if (!dia) throw badRequest(`Fecha no válida en «${campo}»: usa AAAA-MM-DD.`);
  return dia;
}

function estados(v: unknown): string[] | undefined {
  if (v === undefined) return undefined;
  const lista = (Array.isArray(v) ? v.join(',') : String(v))
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (!lista.length) return undefined;
  for (const e of lista) {
    if (!(ESTADOS_ASIENTO as readonly string[]).includes(e)) {
      throw badRequest(`Estado no válido: ${e}. Usa DRAFT, PENDING_REVIEW, POSTED, REVERSED o SUSTITUIDO.`);
    }
  }
  return [...new Set(lista.map((e) => (e === 'SUSTITUIDO' ? ESTADO_SUSTITUIDO : e)))];
}

export function consultaListadoAsientos(query: Record<string, unknown>): {
  filtros: FiltrosListadoAsientos;
  pagina: PaginationParams | null;
} {
  const desde = fecha(query, 'desde');
  const hasta = fecha(query, 'hasta');
  if (desde && hasta && desde.inicio > hasta.inicio) throw badRequest('La fecha «desde» es posterior a «hasta».');
  const origen = typeof query.origen === 'string' && query.origen ? query.origen : undefined;
  const filtros: FiltrosListadoAsientos = {
    ...(estados(query.estado) ? { estados: estados(query.estado) } : {}),
    ...(origen ? { origen } : {}),
    ...(desde ? { desde: desde.inicio } : {}),
    ...(hasta ? { hastaExcl: hasta.siguiente } : {}),
  };
  const paginado = query.page !== undefined || query.limit !== undefined;
  return { filtros, pagina: paginado ? parsePagination(query, { limit: 50, maxLimit: 200 }) : null };
}
