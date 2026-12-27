/**
 * B8-TIDB-05: cambiar una serie y «Reintentar» los envios de VERI*FACTU bloquean con
 * FOR UPDATE (las series del tipo, la configuracion de la empresa) y despues deciden con
 * lecturas normales («una sola predeterminada», «alguna activa», «el ultimo reintento»).
 * En TiDB esas lecturas solo ven lo ultimo confirmado si la transaccion se abre en
 * READ COMMITTED.
 *
 * En MariaDB la carrera no se reproduce: se fija el aislamiento de las dos transacciones
 * y que dos llamadas a la vez siguen dejando las cosas bien.
 *
 * Necesita MySQL.
 */
import { describe, it, expect, beforeAll, jest } from '@jest/globals';
import { prisma } from '../config/database';
import { actualizarSerie, listarSeries } from '../services/series.service';
import { BITACORA_REINTENTO, reintentarEnvios } from '../services/verifactu/estadoEnvios.service';

const E = `b8-tidb-05-${Date.now()}`;
let userId: string;

/** Aislamiento con el que se ha abierto cada transaccion interactiva desde que se creo el espia. */
function aislamientos(espia: { mock: { calls: unknown[][] } }): Array<string | undefined> {
  return espia.mock.calls.filter((c) => typeof c[0] === 'function').map((c) => (c[1] as { isolationLevel?: string } | undefined)?.isolationLevel);
}
const serie = (codigo: string) => prisma.invoiceSeries.findUniqueOrThrow({ where: { companyId_codigo: { companyId: E, codigo } } });

beforeAll(async () => {
  await prisma.company.create({ data: { id: E, name: 'TiDB 05 SL', fsBaseUrl: 'http://localhost:8080', fsApiKeyEnc: 'k' } });
  await prisma.legalConfig.create({ data: { companyId: E, denominacion: 'TiDB 05 SL', nif: 'B11000007' } });
  userId = (await prisma.user.create({ data: { email: `${E}@test.local`, passwordHash: 'x' }, select: { id: true } })).id;
  await listarSeries(E); // semilla: A y C (facturas), R (rectificativas), PC (proformas)
  await prisma.verifactuConfig.create({ data: { companyId: E, estado: 'PRUEBAS', entorno: 'PRUEBAS' } });
});

describe('B8-TIDB-05: series en READ COMMITTED', () => {
  it('cambiar una serie abre su transaccion con READ COMMITTED', async () => {
    const a = await serie('A');
    const espia = jest.spyOn(prisma, '$transaction');
    try {
      await actualizarSerie(E, a.id, { descripcion: 'Facturas' });
      const vistos = aislamientos(espia);
      expect(vistos.length).toBeGreaterThan(0);
      expect(vistos).toEqual(vistos.map(() => 'ReadCommitted'));
    } finally {
      espia.mockRestore();
    }
  });

  it('a la vez, marcar otra como predeterminada y desactivar la que lo era: queda una sola predeterminada, activa', async () => {
    const [a, c] = [await serie('A'), await serie('C')];
    expect(a.porDefecto).toBe(true);
    await Promise.allSettled([actualizarSerie(E, c.id, { porDefecto: true }), actualizarSerie(E, a.id, { activa: false })]);
    const facturas = await prisma.invoiceSeries.findMany({ where: { companyId: E, tipoDocumento: 'FACTURA' } });
    const predeterminadas = facturas.filter((s) => s.porDefecto);
    expect(predeterminadas).toHaveLength(1);
    expect(predeterminadas[0]).toMatchObject({ codigo: 'C', activa: true });
    expect(facturas.some((s) => s.activa)).toBe(true);
  });
});

describe('B8-TIDB-05: «Reintentar» envios en READ COMMITTED', () => {
  it('abre su transaccion con READ COMMITTED', async () => {
    const espia = jest.spyOn(prisma, '$transaction');
    try {
      await reintentarEnvios(E, userId, new Date('2026-11-15T10:00:00Z'));
      const vistos = aislamientos(espia);
      expect(vistos.length).toBeGreaterThan(0);
      expect(vistos).toEqual(vistos.map(() => 'ReadCommitted'));
    } finally {
      espia.mockRestore();
    }
  });

  it('dos a la vez, pasado el minuto: uno entra y el otro recibe 429; una sola linea de bitacora nueva', async () => {
    const antes = await prisma.verifactuBitacora.count({ where: { companyId: E, tipo: BITACORA_REINTENTO } });
    const ahora = new Date('2026-11-15T10:05:00Z');
    const r = await Promise.allSettled([reintentarEnvios(E, userId, ahora), reintentarEnvios(E, userId, ahora)]);
    expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    expect(((r.find((x) => x.status === 'rejected') as PromiseRejectedResult).reason as { statusCode?: number }).statusCode).toBe(429);
    expect(await prisma.verifactuBitacora.count({ where: { companyId: E, tipo: BITACORA_REINTENTO } })).toBe(antes + 1);
  });
});
