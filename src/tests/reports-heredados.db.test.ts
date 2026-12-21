/**
 * MC-10 / ARI-15: la API heredada /reports da las mismas cifras que los
 * informes oficiales (/informes).
 *
 *  - /reports/balance delega en informeBalance: pasivo y patrimonio neto en
 *    positivo, el resultado dentro del PN, activo = pasivo + PN y con los
 *    saldos anteriores a `from`.
 *  - ARI-15: la evolucion mensual da ingresos y gastos netos (como la PyG), la
 *    tesoreria no cuenta el cierre ni su apertura como cobros y pagos, y los
 *    informes de libros sin ningun asiento aprobado no cuentan nada.
 *
 * Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { prisma } from '../config/database';
import { financialReportsService, reportsService } from '../services/reports.service';
import { informeBalance } from '../services/informesContables.service';

const C = `rep-hered-${Date.now()}`;
const C2 = `rep-hered2-${Date.now()}`;
let n = 0;

async function asiento(fecha: string, descripcion: string, lineas: Array<[string, number, number]>, extra: { origen?: string; estado?: string; companyId?: string } = {}) {
  n += 1;
  const companyId = extra.companyId ?? C;
  return prisma.journalEntry.create({
    data: {
      companyId,
      fecha: new Date(`${fecha}T00:00:00.000Z`),
      numeroAsiento: `RH-${String(n).padStart(3, '0')}`,
      descripcion,
      origen: extra.origen ?? 'AJUSTE_MANUAL',
      estado: extra.estado ?? 'POSTED',
      lineas: { create: lineas.map(([accountCode, debe, haber]) => ({ accountCode, accountName: `Cuenta ${accountCode}`, debe, haber, companyId })) },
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
  // Abono de 1.000 de la venta: los ingresos de julio quedan en 5.000.
  await asiento('2026-07-20', 'Abono venta', [['700', 1000, 0], ['430', 0, 1000]]);
  // Cierre de 2026 (deja la 572 a cero) y apertura de 2027 (la repone).
  await asiento('2026-12-31', 'Cierre ejercicio 2026', [['100', 4000, 0], ['520', 5000, 0], ['572', 0, 9000]], { origen: 'CIERRE' });
  await asiento('2027-01-01', 'Apertura ejercicio 2027', [['572', 9000, 0], ['100', 0, 4000], ['520', 0, 5000]], { origen: 'APERTURA' });

  // Empresa sin ningun asiento aprobado: una fila del libro de un borrador.
  await prisma.company.create({ data: { id: C2, name: 'Reports Heredados 2 SL', fsBaseUrl: 'http://localhost:8080', fsApiKeyEnc: 'k' } });
  const borrador = await asiento('2026-03-01', 'Venta en borrador', [['430', 1210, 0], ['700', 0, 1000], ['477', 0, 210]], { estado: 'DRAFT', companyId: C2 });
  await prisma.vATBook.create({
    data: {
      companyId: C2, tipoLibro: 'EMITIDAS', numeroFactura: 'B-1', fechaFactura: new Date('2026-03-01T00:00:00.000Z'),
      nifTercero: 'B00000000', nombreTercero: 'Cliente', baseImponible: 1000, tipoIva: 21, cuotaIva: 210, asientoId: borrador.id,
    },
  });
}, 60_000);

afterAll(async () => {
  await prisma.vATBook.deleteMany({ where: { companyId: { in: [C, C2] } } });
  await prisma.journalEntry.deleteMany({ where: { companyId: { in: [C, C2] } } });
  await prisma.company.deleteMany({ where: { id: { in: [C, C2] } } });
});

describe('MC-10: /reports/balance', () => {
  it('pasivo y PN en positivo, resultado dentro del PN y activo = pasivo + PN, con saldos anteriores a from', async () => {
    const r = await reportsService.obtenerBalance(C, '2026-06-01', '2026-12-31');
    expect(r.fecha).toBe('2026-12-31');
    expect(r.activo).toEqual({ noCirculante: 0, circulante: 14000 });
    expect(r.pasivo).toEqual({ noCirculante: 0, circulante: 7000 });
    // 1.000 + 3.000 de capital y 3.000 de resultado (6.000 - 1.000 - 2.000).
    expect(r.patrimonioNeto).toBe(7000);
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

describe('ARI-15: el resto de /reports cuadra con la contabilidad', () => {
  it('evolución mensual: ingresos netos de abonos, igual que la PyG', async () => {
    const r = await reportsService.obtenerEvolucionMensual(C, 2026);
    const pyg = await reportsService.obtenerPyG(C, '2026-01-01', '2026-12-31');
    expect(r.meses['07'].ingresos).toBe(5000);
    expect(r.meses['02'].gastos).toBe(2000);
    const ingresos = Object.values(r.meses).reduce((s, m) => s + m.ingresos, 0);
    const gastos = Object.values(r.meses).reduce((s, m) => s + m.gastos, 0);
    expect(ingresos).toBe(pyg.ingresos);
    expect(gastos).toBe(pyg.gastos);
  });

  it('tesorería de diciembre: el cierre no se cuenta como una salida', async () => {
    const r = await financialReportsService.getTreasuryReport(C, new Date('2026-12-01T00:00:00.000Z'), new Date('2026-12-31T23:59:59.999Z'));
    expect(r.summary.openingBalance).toBe(9000);
    expect(r.summary.totalOut).toBe(0);
    expect(r.summary.closingBalance).toBe(9000);
  });

  it('tesorería de dos años: ni el cierre ni su apertura son cobros o pagos', async () => {
    const r = await financialReportsService.getTreasuryReport(C, new Date('2025-01-01T00:00:00.000Z'), new Date('2027-12-31T23:59:59.999Z'));
    expect(r.summary.totalIn).toBe(9000);
    expect(r.summary.totalOut).toBe(0);
    expect(r.summary.closingBalance).toBe(9000);
  });

  it('tesorería de enero del año siguiente: arranca del saldo y la apertura no se duplica', async () => {
    const r = await financialReportsService.getTreasuryReport(C, new Date('2027-01-01T00:00:00.000Z'), new Date('2027-01-31T23:59:59.999Z'));
    expect(r.summary.openingBalance).toBe(9000);
    expect(r.summary.totalIn).toBe(0);
    expect(r.summary.totalOut).toBe(0);
    expect(r.summary.closingBalance).toBe(9000);
  });

  it('tesorería del año 2027 entero: la apertura es el saldo inicial, no un cobro', async () => {
    const r = await financialReportsService.getTreasuryReport(C, new Date('2027-01-01T00:00:00.000Z'), new Date('2027-12-31T23:59:59.999Z'));
    expect(r.summary.openingBalance).toBe(9000);
    expect(r.summary.totalIn).toBe(0);
    expect(r.summary.closingBalance).toBe(9000);
  });

  it('tesorería de 2028: el saldo anterior no suma el cierre ni la apertura', async () => {
    const r = await financialReportsService.getTreasuryReport(C, new Date('2028-01-01T00:00:00.000Z'), new Date('2028-12-31T23:59:59.999Z'));
    expect(r.summary.openingBalance).toBe(9000);
    expect(r.summary.totalIn).toBe(0);
    expect(r.summary.closingBalance).toBe(9000);
  });

  it('sin asientos aprobados, los informes de libros no cuentan las filas de los borradores', async () => {
    const desde = new Date('2026-01-01T00:00:00.000Z');
    const hasta = new Date('2026-12-31T23:59:59.999Z');
    expect((await financialReportsService.getIncomeReport(C2, desde, hasta)).summary.totalIncome).toBe(0);
    expect((await financialReportsService.getVatReport(C2, desde, hasta)).summary.vatOutput).toBe(0);
  });
});
