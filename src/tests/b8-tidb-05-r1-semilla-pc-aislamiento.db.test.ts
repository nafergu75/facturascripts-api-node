/**
 * B8-TIDB-05 (lo que quedo): incorporar la serie PC a una empresa que ya tenia sus proformas
 * (la P) bloquea con FOR UPDATE las series de proformas y despues decide con lecturas
 * normales («ya existe la PC», «cual es la predeterminada», «tiene proformas»). En TiDB esas
 * lecturas solo ven lo ultimo confirmado si la transaccion se abre en READ COMMITTED.
 *
 * En MariaDB la carrera no se reproduce: se fija el aislamiento de la transaccion y que dos
 * llamadas a la vez siguen dejando una sola PC y una sola predeterminada.
 *
 * Necesita MySQL.
 */
import { describe, it, expect, beforeAll, jest } from '@jest/globals';
import { prisma } from '../config/database';
import { listarSeries } from '../services/series.service';

const SUFIJO = Date.now();
const empresaConP = async (id: string) => {
  await prisma.company.create({ data: { id, name: 'TiDB 05 R1 SL', fsBaseUrl: 'http://localhost:8080', fsApiKeyEnc: 'k' } });
  await prisma.legalConfig.create({ data: { companyId: id, denominacion: 'TiDB 05 R1 SL', nif: 'B11000007' } });
  await prisma.invoiceSeries.create({ data: { companyId: id, codigo: 'P', descripcion: 'Proformas', tipoDocumento: 'PROFORMA', activa: true, porDefecto: true } });
};
const proformas = (id: string) => prisma.invoiceSeries.findMany({ where: { companyId: id, tipoDocumento: 'PROFORMA' }, orderBy: { codigo: 'asc' } });

const UNA = `b8-tidb-05-r1-${SUFIJO}-a`;
const DOS = `b8-tidb-05-r1-${SUFIJO}-b`;

beforeAll(async () => {
  await empresaConP(UNA);
  await empresaConP(DOS);
});

describe('B8-TIDB-05-R1: incorporar la serie PC en READ COMMITTED', () => {
  it('la transaccion que incorpora la PC se abre con READ COMMITTED', async () => {
    const espia = jest.spyOn(prisma, '$transaction');
    try {
      await listarSeries(UNA);
      const vistos = espia.mock.calls.filter((c) => typeof c[0] === 'function').map((c) => (c[1] as { isolationLevel?: string } | undefined)?.isolationLevel);
      expect(vistos.length).toBeGreaterThan(0);
      expect(vistos).toEqual(vistos.map(() => 'ReadCommitted'));
    } finally {
      espia.mockRestore();
    }
    // Sin proformas emitidas en la P, la PC pasa a ser la predeterminada.
    expect((await proformas(UNA)).filter((s) => ['P', 'PC'].includes(s.codigo)).map((s) => [s.codigo, s.porDefecto])).toEqual([
      ['P', false],
      ['PC', true],
    ]);
  });

  it('dos lecturas a la vez de una empresa con la P: una sola PC y una sola predeterminada de proformas', async () => {
    const r = await Promise.allSettled([listarSeries(DOS), listarSeries(DOS), listarSeries(DOS)]);
    expect(r.map((x) => x.status)).toEqual(['fulfilled', 'fulfilled', 'fulfilled']);
    const series = await proformas(DOS);
    expect(series.filter((s) => s.codigo === 'PC')).toHaveLength(1);
    expect(series.filter((s) => s.porDefecto).map((s) => s.codigo)).toEqual(['PC']);
  });
});
