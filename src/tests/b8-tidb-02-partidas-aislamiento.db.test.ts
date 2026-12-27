/**
 * B8-TIDB-02: cobrar/pagar una factura pendiente de 2026 (partida) y anular esa
 * liquidacion bloquean la partida con FOR UPDATE y despues releen lo liquidado con
 * lecturas normales. En TiDB esas lecturas solo ven lo ultimo confirmado si la
 * transaccion se abre en READ COMMITTED.
 *
 * En MariaDB la carrera no se reproduce: se fija el aislamiento con el que se abren
 * las dos transacciones y que dos llamadas a la vez siguen sin pasarse de lo pendiente.
 *
 * Necesita MySQL.
 */
import { describe, it, expect, beforeAll, jest } from '@jest/globals';
import { prisma } from '../config/database';
import { anularLiquidacion, liquidarPartida } from '../services/arranque/partidas.service';
import { AJUSTES_A, ficherosEmpresaA } from './fixtures/arranque/generar';
import { empresaDePrueba, traerCarga, USUARIO_PRUEBA } from './fixtures/arranque/importar';

const E = `b8-tidb-02-${Date.now()}`;
const U = USUARIO_PRUEBA;

/** Aislamiento con el que se ha abierto cada transaccion interactiva desde que se creo el espia. */
function aislamientos(espia: { mock: { calls: unknown[][] } }): Array<string | undefined> {
  return espia.mock.calls.filter((c) => typeof c[0] === 'function').map((c) => (c[1] as { isolationLevel?: string } | undefined)?.isolationLevel);
}
const partida = (doc: string) => prisma.partidaPendiente.findFirstOrThrow({ where: { companyId: E, numeroDocumento: doc, estado: { not: 'ANULADA' } } });
const activos = (id: string) => prisma.invoicePayment.findMany({ where: { companyId: E, invoiceType: 'PARTIDA', invoiceId: id, estado: 'ACTIVO' } });

describe('B8-TIDB-02: liquidar y anular partidas en READ COMMITTED', () => {
  beforeAll(async () => {
    await empresaDePrueba(E);
    await traerCarga(E, Object.values(ficherosEmpresaA()), AJUSTES_A);
  }, 120_000);

  it('liquidar y anular abren su transaccion con READ COMMITTED', async () => {
    const p = await partida('A-2026-001');
    const espia = jest.spyOn(prisma, '$transaction');
    try {
      await liquidarPartida(E, p.id, { fecha: '2027-01-20', importe: 50, caja: true }, U);
      const alLiquidar = aislamientos(espia);
      expect(alLiquidar.length).toBeGreaterThan(0);
      expect(alLiquidar.every((a) => a === 'ReadCommitted')).toBe(true);

      espia.mockClear();
      const [pago] = await activos(p.id);
      await anularLiquidacion(E, pago.id, {}, U);
      const alAnular = aislamientos(espia);
      expect(alAnular.length).toBeGreaterThan(0);
      expect(alAnular.every((a) => a === 'ReadCommitted')).toBe(true);
    } finally {
      espia.mockRestore();
    }
    expect((await partida('A-2026-001')).estado).toBe('PENDIENTE');
  });

  it('dos cobros a la vez por el total de la misma partida: entra uno solo y no se pasa de lo pendiente', async () => {
    const p = await partida('A-2026-002');
    const total = Number(p.importePendiente);
    const dato = { fecha: '2027-01-21', caja: true };
    const r = await Promise.allSettled([liquidarPartida(E, p.id, dato, U), liquidarPartida(E, p.id, dato, U)]);
    expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    const mal = r.find((x) => x.status === 'rejected') as PromiseRejectedResult;
    expect([400, 409]).toContain((mal.reason as { statusCode?: number }).statusCode);
    const pagos = await activos(p.id);
    expect(pagos).toHaveLength(1);
    expect(pagos.reduce((s, x) => s + Number(x.importe), 0)).toBe(total);
    expect((await partida('A-2026-002')).estado).toBe('LIQUIDADA');
  });

  it('dos anulaciones a la vez de la misma liquidacion: una sola, y la partida vuelve a pendiente', async () => {
    const p = await partida('A-2026-002');
    const [pago] = await activos(p.id);
    const r = await Promise.allSettled([anularLiquidacion(E, pago.id, {}, U), anularLiquidacion(E, pago.id, {}, U)]);
    expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    expect(await activos(p.id)).toHaveLength(0);
    expect((await partida('A-2026-002')).estado).toBe('PENDIENTE');
  });
});
