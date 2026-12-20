/**
 * VMC-N1: el cuadre de bancos del cierre compara la 57x a 31-12 del ejercicio
 * (sin regularizacion ni cierre, con el saldo arrastrado) con el saldo del
 * extracto a esa misma fecha. Antes sumaba los movimientos de todo el extracto
 * (tambien los del año siguiente) y los asientos del año, cierre incluido.
 * BD real.
 */
import { describe, it, expect, beforeAll } from '@jest/globals';
import { prisma } from '../config/database';
import { calcularCuadreBancos } from '../services/cuadreBancos.service';
import { ejecutarCierreEjercicio, previsualizarCierre } from '../services/cierreEjercicio.service';

const SUFIJO = Date.now();
const E = `cuadre-ej-${SUFIJO}`;
const E2 = `cuadre-ej2-${SUFIJO}`;
const ED = `cuadre-ejd-${SUFIJO}`;
const E3 = `cuadre-ej3-${SUFIJO}`;
const E3B = `cuadre-ej3b-${SUFIJO}`;
const E4 = `cuadre-ej4-${SUFIJO}`;
const E5 = `cuadre-ej5-${SUFIJO}`;

type L = [cuenta: string, debe: number, haber: number];
let n = 0;
async function asiento(companyId: string, fecha: string, origen: string, lineas: L[]) {
  n += 1;
  return prisma.journalEntry.create({
    data: {
      companyId,
      fecha: new Date(`${fecha}T00:00:00Z`),
      numeroAsiento: `CQ-${SUFIJO}-${n}`,
      descripcion: `${origen} ${fecha}`,
      origen,
      estado: 'POSTED',
      lineas: { create: lineas.map(([accountCode, debe, haber]) => ({ accountCode, accountName: accountCode, debe, haber, companyId })) },
    },
  });
}

async function empresa(id: string, anio = 2026) {
  await prisma.company.create({ data: { id, name: `Cuadre ${id}`, fsBaseUrl: 'http://localhost', fsApiKeyEnc: 'k' } });
  await prisma.companyCierreConfig.create({ data: { companyId: id, exigirCuadreBancos: true, toleranciaCuadre: 0.01 } });
  await prisma.fiscalYear.create({ data: { companyId: id, label: String(anio), fechaInicio: `${anio}-01-01`, fechaFin: `${anio}-12-31`, estado: 'OPEN' } });
}

async function cuenta(companyId: string, subcuentaCodigo: string, extra: { saldoInicial?: number; fechaSaldoInicial?: string } = {}) {
  const c = await prisma.bankAccount.create({ data: { companyId, iban: `ES00000000000000${subcuentaCodigo}`, subcuentaCodigo, saldoInicial: extra.saldoInicial ?? 0, fechaSaldoInicial: extra.fechaSaldoInicial } });
  return c.id;
}

async function movimiento(companyId: string, cuentaBancariaId: string, fecha: string, importe: number) {
  await prisma.bankMovement.create({ data: { companyId, cuentaBancariaId, fecha, importe, concepto: `mov ${fecha}`, origen: 'CSV' } });
}

/** Datos del caso A: cobro de 1.000 el 10-06-2026 en banco y en la 572. */
async function datosA(id: string) {
  await empresa(id);
  const c = await cuenta(id, '5720000001');
  await movimiento(id, c, '2026-06-10', 1000);
  await asiento(id, '2026-06-10', 'FACTURA_INGRESO', [['5720000001', 1000, 0], ['1000000000', 0, 1000]]);
  return c;
}

const cifras = (c: { saldoContable: number; saldoExtracto: number; diferencia: number; cuadra: boolean }) => ({
  saldoContable: c.saldoContable,
  saldoExtracto: c.saldoExtracto,
  diferencia: c.diferencia,
  cuadra: c.cuadra,
});

let cuentaE = '';
beforeAll(async () => {
  cuentaE = await datosA(E);
});

describe('VMC-N1: el cuadre de bancos se hace a 31-12 del ejercicio', () => {
  it('A: sin movimientos del año siguiente cuadra', async () => {
    const r = await calcularCuadreBancos(E, 2026);
    expect(cifras(r.cuentas[0])).toEqual({ saldoContable: 1000, saldoExtracto: 1000, diferencia: 0, cuadra: true });
    expect(r.todasCuadran).toBe(true);
  });

  it('B: los movimientos de 2027 no descuadran 2026 ni bloquean su cierre', async () => {
    await movimiento(E, cuentaE, '2027-01-20', -200);
    await asiento(E, '2027-01-20', 'FACTURA_GASTO', [['6290000000', 200, 0], ['5720000001', 0, 200]]);
    const r = await calcularCuadreBancos(E, 2026);
    expect(r.fecha).toBe('2026-12-31');
    expect(cifras(r.cuentas[0])).toEqual({ saldoContable: 1000, saldoExtracto: 1000, diferencia: 0, cuadra: true });
    const v = await previsualizarCierre(E, 2026);
    expect(v.bancos).toEqual({ exigido: true, cuadra: true, descuadradas: 0 });
    expect(v.motivosBloqueo.join(' ')).not.toMatch(/no cuadran/);
  });

  it('C: un descuadre real de 2026 sigue bloqueando el cierre', async () => {
    const c = await datosA(E2);
    await movimiento(E2, c, '2026-12-30', -50);
    const r = await calcularCuadreBancos(E2, 2026);
    expect(cifras(r.cuentas[0])).toEqual({ saldoContable: 1000, saldoExtracto: 950, diferencia: 50, cuadra: false });
    const v = await previsualizarCierre(E2, 2026);
    expect(v.puedeCerrar).toBe(false);
    expect(v.motivosBloqueo.join(' ')).toMatch(/1 cuenta\(s\) bancaria\(s\) no cuadran/);
    expect(v.motivosBloqueo.join(' ')).toMatch(/31-12-2026/);
  });

  it('D: tras cerrar, el asiento de cierre no deja la 572 a cero en el cuadre', async () => {
    await datosA(ED);
    await ejecutarCierreEjercicio(ED, 2026);
    const r = await calcularCuadreBancos(ED, 2026);
    expect(cifras(r.cuentas[0])).toEqual({ saldoContable: 1000, saldoExtracto: 1000, diferencia: 0, cuadra: true });
  });

  it('E: un año sin apertura arrastra el saldo de la 572 de años anteriores', async () => {
    await empresa(E3);
    const c = await cuenta(E3, '5720000003');
    await movimiento(E3, c, '2025-05-01', 300);
    await asiento(E3, '2025-05-01', 'FACTURA_INGRESO', [['5720000003', 300, 0], ['1000000000', 0, 300]]);
    await movimiento(E3, c, '2026-03-01', 100);
    await asiento(E3, '2026-03-01', 'FACTURA_INGRESO', [['5720000003', 100, 0], ['7000000000', 0, 100]]);
    const r = await calcularCuadreBancos(E3, 2026);
    expect(cifras(r.cuentas[0])).toEqual({ saldoContable: 400, saldoExtracto: 400, diferencia: 0, cuadra: true });
  });

  it("E': saldo arrastrado en la 572 sin el extracto del año anterior ya no cuadra por casualidad", async () => {
    await empresa(E3B);
    const c = await cuenta(E3B, '5720000003');
    await asiento(E3B, '2025-05-01', 'FACTURA_INGRESO', [['5720000003', 300, 0], ['1000000000', 0, 300]]);
    await movimiento(E3B, c, '2026-03-01', 100);
    await asiento(E3B, '2026-03-01', 'FACTURA_INGRESO', [['5720000003', 100, 0], ['7000000000', 0, 100]]);
    const r = await calcularCuadreBancos(E3B, 2026);
    expect(cifras(r.cuentas[0])).toEqual({ saldoContable: 400, saldoExtracto: 100, diferencia: 300, cuadra: false });
  });

  it('F: extracto con saldo inicial fechado antes del corte', async () => {
    await empresa(E4);
    const c = await cuenta(E4, '5720000004', { saldoInicial: 990, fechaSaldoInicial: '2025-12-31' });
    await asiento(E4, '2026-01-01', 'APERTURA', [['5720000004', 990, 0], ['1290000000', 0, 990]]);
    await movimiento(E4, c, '2026-12-20', 300);
    await asiento(E4, '2026-12-20', 'FACTURA_INGRESO', [['5720000004', 300, 0], ['7000000000', 0, 300]]);
    await movimiento(E4, c, '2027-01-10', -100);
    const r = await calcularCuadreBancos(E4, 2026);
    expect(cifras(r.cuentas[0])).toEqual({ saldoContable: 1290, saldoExtracto: 1290, diferencia: 0, cuadra: true });
  });

  it('G: extracto que empieza despues del ejercicio: no se puede comprobar y no cuadra', async () => {
    await empresa(E5, 2025);
    await cuenta(E5, '5720000005', { saldoInicial: 500, fechaSaldoInicial: '2026-12-31' });
    await asiento(E5, '2025-06-01', 'FACTURA_INGRESO', [['5720000005', 500, 0], ['1000000000', 0, 500]]);
    const r = await calcularCuadreBancos(E5, 2025);
    expect(r.cuentas[0]).toMatchObject({ saldoContable: 500, saldoExtracto: 0, diferencia: 500, cuadra: false, sinExtractoAFecha: true });
    expect(r.todasCuadran).toBe(false);
    const v = await previsualizarCierre(E5, 2025);
    expect(v.puedeCerrar).toBe(false);
    const motivos = v.motivosBloqueo.join(' ');
    expect(motivos).toMatch(/El extracto de 1 cuenta\(s\) bancaria\(s\) empieza después del 31-12-2025/);
    expect(motivos).not.toMatch(/no cuadran con el extracto/);
  });
});
