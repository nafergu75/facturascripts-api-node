// Ayuda de las pruebas b7-e1 (cierre del ejercicio, tanda E del bloque 7): cliente HTTP
// sobre la app real con el token de un usuario y saldos por cuenta leidos de la base.
import request from 'supertest';
import { app } from '../app';
import { prisma } from '../config/database';

export const como = (token: string) => ({
  get: (ruta: string) => request(app).get(ruta).set('Authorization', `Bearer ${token}`),
  post: (ruta: string, body: object = {}) => request(app).post(ruta).set('Authorization', `Bearer ${token}`).send(body),
  put: (ruta: string, body: object = {}) => request(app).put(ruta).set('Authorization', `Bearer ${token}`).send(body),
  delete: (ruta: string) => request(app).delete(ruta).set('Authorization', `Bearer ${token}`),
});
export type Cliente = ReturnType<typeof como>;

/** Saldos (debe - haber, en centimos) por subcuenta de los asientos POSTED de la empresa que cumplen el filtro. */
export async function saldosPorCuenta(companyId: string, filtro: object = {}): Promise<Map<string, number>> {
  const lineas = await prisma.journalEntryLine.findMany({ where: { entry: { companyId, estado: 'POSTED', ...filtro } }, select: { accountCode: true, debe: true, haber: true } });
  const m = new Map<string, number>();
  for (const l of lineas) m.set(l.accountCode, (m.get(l.accountCode) ?? 0) + Math.round(Number(l.debe) * 100) - Math.round(Number(l.haber) * 100));
  return m;
}
