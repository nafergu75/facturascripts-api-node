import type { TransaccionBD } from '../config/database';

/**
 * Al anular un asiento, los movimientos del banco enlazados con el (referencia
 * `asiento:<id>`) vuelven a quedar pendientes: ya no hay apunte que los recoja.
 * Va en la transaccion de la anulacion.
 */
export async function soltarMovimientosDeAsiento(tx: TransaccionBD, companyId: string, asientoId: string): Promise<number> {
  const r = await tx.bankMovement.updateMany({
    where: { companyId, conciliado: true, referencia: `asiento:${asientoId}` },
    data: { conciliado: false, referencia: null },
  });
  return r.count;
}
