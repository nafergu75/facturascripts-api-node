/**
 * MC-10 / ARI-15: la API heredada /reports da las mismas cifras que los
 * informes oficiales (/informes).
 *
 *  - /reports/balance delega en informeBalance: pasivo y patrimonio neto en
 *    positivo, el resultado dentro del PN, activo = pasivo + PN y con los
 *    saldos anteriores a `from`.
 *
 * Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { prisma } from '../config/database';
import { reportsService } from '../services/reports.service';
import { informeBalance } from '../services/informesContables.service';

const C = `rep-hered-${Date.now()}`;
let n = 0;

async function asiento(fecha: string, descripcion: string, lineas: Array<[string, number, number]>, extra: { origen?: string; estado?: string } = {}) {
  n += 1;
  await prisma.journalEntry.create({
    data: {
      companyId: C,
      fecha: new Date(`${fecha}T00:00:00.000Z`),
      numeroAsiento: `RH-${String(n).padStart(3, '0')}`,
      descripcion,
      origen: extra.origen ?? 'AJUSTE_MANUAL',
      estado: extra.estado ?? 'POSTED',
      lineas: { create: lineas.map(([accountCode, debe, haber]) => ({ accountCode, accountName: `Cuenta ${accountCode}`, debe, haber, companyId: C })) },
    },
  });
}

beforeAll(async () => {
  await prisma.company.create({ data: { id: C, name: 'Reports Heredados SL', fsBaseUrl: 'http://localhost:8080', fsApiKeyEnc: 'k' } });
  // Antes de `from`: tiene que contar en el balance.
  await asiento('2025-06-01', 'Aportación', [['572', 1000, 0], ['100', 0, 1000]]);
  await asiento('2026-01-10', 'Capital', [['572', 3000, 0], ['100', 0, 3000]]);
  await asiento('2026-02-01', 'Compra', [['600', 2000, 0], ['400', 0, 2000]]);
  await asiento('2026-07-01', 'Venta', [['430', 6000, 0], ['700', 0, 6000]]);
  await asiento('2026-08-01', 'Préstamo', [['572', 5000, 0], ['520', 0, 5000]]);
  // Borrador: no cuenta.
  await asiento('2026-09-01', 'Borrador', [['572', 99999, 0], ['700', 0, 99999]], { estado: 'DRAFT' });
}, 60_000);

afterAll(async () => {
  await prisma.journalEntry.deleteMany({ where: { companyId: C } });
  await prisma.company.deleteMany({ where: { id: C } });
});

describe('MC-10: /reports/balance', () => {
  it('pasivo y PN en positivo, resultado dentro del PN y activo = pasivo + PN, con saldos anteriores a from', async () => {
    const r = await reportsService.obtenerBalance(C, '2026-06-01', '2026-12-31');
    expect(r.fecha).toBe('2026-12-31');
    expect(r.activo).toEqual({ noCirculante: 0, circulante: 15000 });
    expect(r.pasivo).toEqual({ noCirculante: 0, circulante: 7000 });
    // 1.000 + 3.000 de capital y 4.000 de resultado (6.000 - 2.000).
    expect(r.patrimonioNeto).toBe(8000);
    const totalActivo = r.activo.noCirculante + r.activo.circulante;
    const totalPasivoPN = r.pasivo.noCirculante + r.pasivo.circulante + r.patrimonioNeto;
    expect(totalActivo).toBe(totalPasivoPN);
  });

  it('las mismas cifras que el informe oficial', async () => {
    const r = await reportsService.obtenerBalance(C, '2026-01-01', '2026-12-31');
    const oficial = await informeBalance(C, { ejercicio: 2026, desde: '2026-01-01', hasta: '2026-12-31' });
    expect(r.activo.noCirculante + r.activo.circulante).toBe(oficial.balance.totalActivo);
    expect(r.pasivo.noCirculante + r.pasivo.circulante + r.patrimonioNeto).toBe(oficial.balance.totalPatrimonioNetoYPasivo);
  });
});
