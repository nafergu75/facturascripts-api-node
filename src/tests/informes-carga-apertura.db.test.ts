/**
 * ARI-14 / CAL-04: los informes cargan los asientos desde la ultima apertura
 * que necesita cada calculo (no toda la historia) y dan las mismas cifras.
 *
 * La equivalencia general del corte (con aperturas dentro del periodo y ajustes
 * de apertura) se prueba sin BD en informes-contables.test.ts; aqui, el punto
 * de corte que se pide a la base y las cifras con datos reales.
 *
 * Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, jest } from '@jest/globals';
import { prisma } from '../config/database';
import {
  informeBalance,
  informeDiario,
  informeMayor,
  informePerdidasGanancias,
  informeSumasYSaldos,
  ultimaAperturaHasta,
} from '../services/informesContables.service';

const C = `apertura-${Date.now()}`;
let n = 0;

async function asiento(fecha: string, descripcion: string, lineas: Array<[string, number, number]>, extra: { origen?: string; estado?: string } = {}) {
  n += 1;
  await prisma.journalEntry.create({
    data: {
      companyId: C,
      fecha: new Date(`${fecha}T00:00:00.000Z`),
      numeroAsiento: `AP-${String(n).padStart(3, '0')}`,
      descripcion,
      origen: extra.origen ?? 'AJUSTE_MANUAL',
      estado: extra.estado ?? 'POSTED',
      lineas: { create: lineas.map(([accountCode, debe, haber]) => ({ accountCode, accountName: `Cuenta ${accountCode}`, debe, haber, companyId: C })) },
    },
  });
}

beforeAll(async () => {
  await prisma.company.create({ data: { id: C, name: 'Apertura Test SL', fsBaseUrl: 'http://localhost:8080', fsApiKeyEnc: 'k' } });
  await asiento('2024-03-01', 'Capital', [['572', 1000, 0], ['100', 0, 1000]]);
  await asiento('2024-06-01', 'Gasto', [['600', 200, 0], ['572', 0, 200]]);
  await asiento('2025-01-01', 'Apertura ejercicio 2025', [['572', 800, 0], ['129', 200, 0], ['100', 0, 1000]], { origen: 'APERTURA' });
  await asiento('2025-05-10', 'Venta', [['572', 500, 0], ['700', 0, 500]]);
  // Apertura reconocida por el concepto (con espacios delante), no por el origen.
  await asiento('2026-01-01', '  Apertura ejercicio 2026', [['572', 1300, 0], ['100', 0, 1000], ['129', 0, 300]]);
  await asiento('2026-02-15', 'Venta', [['572', 250, 0], ['700', 0, 250]]);
  // Borrador de apertura: no cuenta (ni para el corte).
  await asiento('2026-01-20', 'Apertura ejercicio 2026 (borrador)', [['572', 99999, 0], ['100', 0, 99999]], { origen: 'APERTURA', estado: 'DRAFT' });
}, 60_000);

afterAll(async () => {
  await prisma.journalEntry.deleteMany({ where: { companyId: C } });
  await prisma.company.deleteMany({ where: { id: C } });
});

afterEach(() => {
  jest.restoreAllMocks();
});

/** `where.fecha.gte` de la carga de asientos de los informes (POSTED con sus lineas), o null si no lo pone. */
function espiarCarga() {
  const spy = jest.spyOn(prisma.journalEntry, 'findMany');
  return () => {
    const llamadas = spy.mock.calls
      .map((c) => c[0] as { where?: { estado?: unknown; fecha?: { gte?: Date } }; include?: { lineas?: unknown } } | undefined)
      .filter((a) => a?.where?.estado === 'POSTED' && a?.include?.lineas);
    expect(llamadas).toHaveLength(1);
    const gte = llamadas[0]!.where!.fecha!.gte;
    return gte ? gte.toISOString() : null;
  };
}

describe('ultima apertura hasta una fecha', () => {
  it('la apertura POSTED mas reciente; la del borrador no cuenta y la del concepto si', async () => {
    expect(await ultimaAperturaHasta(C, '2024-12-31')).toBeNull();
    expect(await ultimaAperturaHasta(C, '2025-06-30')).toBe('2025-01-01');
    expect(await ultimaAperturaHasta(C, '2026-01-01')).toBe('2026-01-01');
    expect(await ultimaAperturaHasta(C, '2026-01-31')).toBe('2026-01-01');
  });
});

describe('informes cargados desde la ultima apertura', () => {
  it('diario del año: desde la apertura de 2026, con sus dos asientos', async () => {
    const gte = espiarCarga();
    const r = await informeDiario(C, { ejercicio: 2026, desde: '2026-01-01', hasta: '2026-12-31' }, false);
    expect(gte()).toBe('2026-01-01T00:00:00.000Z');
    expect(r.asientos).toHaveLength(2);
    expect(r.totalDebe).toBe(1550);
    expect(r.totalHaber).toBe(1550);
  });

  it('mayor de la 572 en febrero: saldo inicial de la apertura y saldo final', async () => {
    const gte = espiarCarga();
    const r = await informeMayor(C, { ejercicio: 2026, desde: '2026-02-01', hasta: '2026-02-28' }, { cuenta: '572' });
    expect(gte()).toBe('2026-01-01T00:00:00.000Z');
    const c = r.cuentas.find((x) => x.cuenta === '572')!;
    expect(c.saldoInicial).toBe(1300);
    expect(c.saldoFinal).toBe(1550);
  });

  it('sumas y saldos de febrero por subcuenta', async () => {
    const gte = espiarCarga();
    const r = await informeSumasYSaldos(C, { ejercicio: 2026, desde: '2026-02-01', hasta: '2026-02-28' }, 'subcuenta');
    expect(gte()).toBe('2026-01-01T00:00:00.000Z');
    expect(r.filas.find((f) => f.cuenta === '572')).toMatchObject({ saldoInicial: 1300, debe: 250, haber: 0 });
  });

  it('PyG del año: desde la apertura de 2025 (la columna N-1 la necesita)', async () => {
    const gte = espiarCarga();
    const r = await informePerdidasGanancias(C, { ejercicio: 2026, desde: '2026-01-01', hasta: '2026-12-31' });
    expect(gte()).toBe('2025-01-01T00:00:00.000Z');
    expect(r.actual.partidas.find((p) => p.codigo === '1')?.importe).toBe(250);
    expect(r.anterior.partidas.find((p) => p.codigo === '1')?.importe).toBe(500);
  });

  it('PyG de febrero a marzo: el corte de la columna N-1 (31-01-2025) cae tras la apertura de 2025', async () => {
    const gte = espiarCarga();
    const r = await informePerdidasGanancias(C, { ejercicio: 2026, desde: '2026-02-01', hasta: '2026-03-31' });
    expect(gte()).toBe('2025-01-01T00:00:00.000Z');
    expect(r.actual.partidas.find((p) => p.codigo === '1')?.importe).toBe(250);
  });

  it('balance de 2026: sin corte (la columna de 2024 no tiene apertura) y la 572 con 1.550', async () => {
    const gte = espiarCarga();
    const r = await informeBalance(C, { ejercicio: 2026, desde: '2026-01-01', hasta: '2026-12-31' });
    expect(gte()).toBeNull();
    expect(r.balance.totalActivo).toBe(1550);
  });

  it('balance de 2027: desde la apertura de 2025, y las dos columnas con 1.550', async () => {
    const gte = espiarCarga();
    const r = await informeBalance(C, { ejercicio: 2027, desde: '2027-01-01', hasta: '2027-12-31' });
    expect(gte()).toBe('2025-01-01T00:00:00.000Z');
    expect(r.balance.totalActivo).toBe(1550);
    expect(r.anterior.totalActivo).toBe(1550);
  });
});
