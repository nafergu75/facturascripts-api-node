import type { prisma, TransaccionBD } from '../../config/database';

/** Primer dia del ejercicio de destino de cada carga (lo de antes ya esta en lo pendiente a 31-12). */
export async function aperturaPorCarga(db: TransaccionBD | typeof prisma, companyId: string, cargaIds: string[]): Promise<Map<string, string>> {
  const ids = [...new Set(cargaIds)];
  const cargas = ids.length ? await db.cargaArranque.findMany({ where: { companyId, id: { in: ids } }, select: { id: true, ejercicio: true } }) : [];
  return new Map(cargas.map((c) => [c.id, `${c.ejercicio}-01-01`]));
}
