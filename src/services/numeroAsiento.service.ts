/**
 * MC-06: numero de asiento «Nº» correlativo por ejercicio.
 *
 * Se calcula al vuelo (no se guarda): 1..N en cada ejercicio (año natural de
 * la fecha) sobre los asientos POSTED, en el orden del diario (fecha; en el
 * dia, apertura, resto, cobros y pagos, regularizacion y cierre; despues el
 * orden de creacion y, si empatan, la referencia). La referencia de siempre
 * (numeroAsiento: FAC-ING-..., COBRO-...) no cambia y sigue siendo la clave
 * de la aplicacion. Borradores y anulados no llevan Nº.
 */
import { prisma } from '../config/database';
import { tipoAsiento } from './contabilidadDatos.service';
import { numerarEjercicio } from './informesContables.calculo';

/** Nº de cada asiento POSTED de los ejercicios pedidos. Clave: id del asiento. */
export async function ordenesDeAsientos(companyId: string, ejercicios: number[]): Promise<Map<string, number>> {
  const anios = [...new Set(ejercicios.filter((e) => Number.isInteger(e)))];
  if (!anios.length) return new Map();
  const filas = await prisma.journalEntry.findMany({
    where: {
      companyId,
      estado: 'POSTED',
      OR: anios.map((e) => ({ fecha: { gte: new Date(Date.UTC(e, 0, 1)), lt: new Date(Date.UTC(e + 1, 0, 1)) } })),
    },
    select: { id: true, fecha: true, numeroAsiento: true, origen: true, descripcion: true, createdAt: true },
  });
  return numerarEjercicio(
    filas.map((a) => ({
      id: a.id,
      fecha: a.fecha.toISOString().slice(0, 10),
      numero: a.numeroAsiento,
      origen: a.origen,
      tipo: tipoAsiento(a.origen, a.descripcion),
      creado: a.createdAt.toISOString(),
    })),
  );
}

/**
 * Añade `numeroOrden` (Nº del ejercicio, o null si no esta contabilizado) a
 * los asientos de un listado.
 */
export async function conNumeroOrden<T extends { id: string; fecha: Date; estado: string }>(
  companyId: string,
  asientos: T[],
): Promise<Array<T & { numeroOrden: number | null }>> {
  const ejercicios = asientos.filter((a) => a.estado === 'POSTED').map((a) => a.fecha.getUTCFullYear());
  const ordenes = await ordenesDeAsientos(companyId, ejercicios);
  return asientos.map((a) => ({ ...a, numeroOrden: a.estado === 'POSTED' ? ordenes.get(a.id) ?? null : null }));
}
