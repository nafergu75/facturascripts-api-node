/**
 * MC-03: el cierre del ejercicio no puede dejar fuera asientos en borrador.
 * Antes la vista solo leia POSTED: cerraba sin las dotaciones pendientes y
 * despues ya no se podian aprobar (periodo bloqueado). BD real.
 */
import { describe, it, expect, beforeAll } from '@jest/globals';
import { prisma } from '../config/database';
import { ejecutarCierreEjercicio, previsualizarCierre } from '../services/cierreEjercicio.service';

const SUFIJO = Date.now();
const E = `cierre-borradores-${SUFIJO}`;
const OTRA = `cierre-borradores-otra-${SUFIJO}`;
const ENLACE = '/dashboard/motor-contable';

type L = [cuenta: string, debe: number, haber: number];
let n = 0;
async function asiento(fecha: string, estado: string, origen: string, lineas: L[], companyId = E, numero?: string) {
  n += 1;
  return prisma.journalEntry.create({
    data: {
      companyId,
      fecha: new Date(`${fecha}T00:00:00Z`),
      numeroAsiento: numero ?? `CB-${SUFIJO}-${n}`,
      descripcion: `${origen} ${fecha}`,
      origen,
      estado,
      lineas: { create: lineas.map(([accountCode, debe, haber]) => ({ accountCode, accountName: accountCode, debe, haber, companyId })) },
    },
  });
}
const GASTO: L[] = [['6000000000', 500, 0], ['4000000001', 0, 500]];
const ultimoDia = (mes: number) => new Date(Date.UTC(2026, mes, 0)).toISOString().slice(0, 10);

beforeAll(async () => {
  await prisma.company.create({ data: { id: E, name: 'Cierre Borradores SL', fsBaseUrl: 'http://localhost:8080', fsApiKeyEnc: 'k' } });
  await prisma.companyCierreConfig.create({ data: { companyId: E, exigirCuadreBancos: false, toleranciaCuadre: 0.01 } });
  await prisma.fiscalYear.create({ data: { companyId: E, label: '2026', fechaInicio: '2026-01-01', fechaFin: '2026-12-31', estado: 'OPEN' } });
  await asiento('2026-03-01', 'POSTED', 'FACTURA_INGRESO', [['4300000001', 12000, 0], ['7000000000', 0, 12000]]);
  await asiento('2026-04-01', 'POSTED', 'FACTURA_GASTO', [['6000000000', 8950, 0], ['4000000001', 0, 8950]]);
});

describe('el cierre no deja fuera los asientos en borrador', () => {
  it('sin borradores: se puede cerrar', async () => {
    const v = await previsualizarCierre(E, 2026);
    expect(v.estado).toBe('ABIERTO');
    expect(v.resultado).toBe(3050);
    expect(v.puedeCerrar).toBe(true);
    expect(v.borradores).toEqual({ total: 0, efectoResultado: 0, enlace: ENLACE });
    expect(v.motivosBloqueo.join(' ')).not.toMatch(/en borrador/);
  });

  it('12 dotaciones en borrador: bloquea y dice cuanto cambiaria el resultado', async () => {
    for (let mes = 1; mes <= 12; mes += 1) {
      await asiento(ultimoDia(mes), 'DRAFT', 'AMORTIZACION', [['6810000000', 125, 0], ['2810000000', 0, 125]], E, `AMORT-T${String(mes).padStart(2, '0')}`);
    }
    const v = await previsualizarCierre(E, 2026);
    expect(v.resultado).toBe(3050); // el calculo sigue saliendo solo de lo contabilizado
    expect(v.puedeCerrar).toBe(false);
    const motivos = v.motivosBloqueo.join(' ');
    expect(motivos).toMatch(/12 asiento\(s\) en borrador con fecha de 2026/);
    expect(motivos).toMatch(/y 2 más/);
    expect(motivos).toMatch(/1550\.00 € en lugar de 3050\.00 €/);
    expect(v.borradores).toEqual({ total: 12, efectoResultado: -1500, enlace: ENLACE });
  });

  it('PENDING_REVIEW tambien cuenta, y el IVA no entra en el efecto', async () => {
    await asiento('2026-09-15', 'PENDING_REVIEW', 'FACTURA_GASTO', [['6280000000', 300, 0], ['4720000000', 63, 0], ['4100000001', 0, 363]], E, 'PEND-T1');
    const v = await previsualizarCierre(E, 2026);
    expect(v.borradores).toEqual({ total: 13, efectoResultado: -1800, enlace: ENLACE });
    const motivos = v.motivosBloqueo.join(' ');
    expect(motivos).toMatch(/13 asiento\(s\)/);
    expect(motivos).toMatch(/y 3 más/);
    expect(motivos).toMatch(/1250\.00 € en lugar de 3050\.00 €/);
  });

  it('la ejecucion se rechaza sin tocar nada', async () => {
    const antes = await prisma.journalEntry.count({ where: { companyId: E } });
    await expect(ejecutarCierreEjercicio(E, 2026)).rejects.toThrow(/en borrador/);
    expect(await prisma.journalEntry.count({ where: { companyId: E } })).toBe(antes);
    expect((await prisma.fiscalYear.findFirstOrThrow({ where: { companyId: E, label: '2026' } })).estado).toBe('OPEN');
    expect(await prisma.journalEntry.count({ where: { companyId: E, origen: { in: ['REGULARIZACION', 'CIERRE', 'APERTURA'] } } })).toBe(0);
    expect(await prisma.periodo.count({ where: { companyId: E, ejercicio: 2026, estado: 'bloqueado' } })).toBe(0);
  });

  it('no cuentan los de otro año, los anulados ni los de otra empresa', async () => {
    await asiento('2025-12-31', 'DRAFT', 'AJUSTE_MANUAL', GASTO);
    const de2027 = await asiento('2027-01-01', 'DRAFT', 'AJUSTE_MANUAL', GASTO);
    await asiento('2026-06-01', 'REVERSED', 'AJUSTE_MANUAL', GASTO);
    await asiento('2026-06-02', 'SUSTITUIDO', 'AJUSTE_MANUAL', GASTO);
    await asiento('2026-06-03', 'DRAFT', 'AJUSTE_MANUAL', GASTO, OTRA);
    const v = await previsualizarCierre(E, 2026);
    expect(v.borradores).toEqual({ total: 13, efectoResultado: -1800, enlace: ENLACE });
    await prisma.journalEntry.update({ where: { id: de2027.id }, data: { estado: 'REVERSED' } });
  });

  it('con los borradores resueltos se cierra con el resultado completo', async () => {
    await prisma.journalEntry.updateMany({ where: { companyId: E, estado: 'DRAFT', origen: 'AMORTIZACION' }, data: { estado: 'POSTED' } });
    await prisma.journalEntry.updateMany({ where: { companyId: E, estado: 'PENDING_REVIEW' }, data: { estado: 'REVERSED' } });
    const v = await previsualizarCierre(E, 2026);
    expect(v.resultado).toBe(1550);
    expect(v.gastos).toBe(10450);
    expect(v.puedeCerrar).toBe(true);
    expect(v.borradores.total).toBe(0);

    const r = await ejecutarCierreEjercicio(E, 2026);
    expect(r.resultadoEjercicio).toBe(1550);
    const apertura = await prisma.journalEntry.findFirstOrThrow({
      where: { companyId: E, origen: 'APERTURA', estado: 'POSTED', fecha: { gte: new Date('2027-01-01T00:00:00Z') } },
      include: { lineas: true },
    });
    const l129 = apertura.lineas.filter((l) => l.accountCode.startsWith('129'));
    expect(l129.reduce((a, l) => a + Number(l.haber) - Number(l.debe), 0)).toBe(1550);
    expect((await prisma.fiscalYear.findFirstOrThrow({ where: { companyId: E, label: '2026' } })).estado).toBe('CLOSED');
  });

  it('un ejercicio ya cerrado no cambia aunque aparezca un borrador', async () => {
    await asiento('2026-11-11', 'DRAFT', 'AJUSTE_MANUAL', GASTO);
    const v = await previsualizarCierre(E, 2026);
    expect(v.estado).toBe('CERRADO');
    expect(v.motivosBloqueo).toEqual(['El ejercicio 2026 ya está cerrado.']);
    expect(v.borradores.total).toBe(0);
    expect(v.puedeDeshacer).toBe(true);
  });
});
