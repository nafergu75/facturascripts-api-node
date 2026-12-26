/**
 * Bloque 7, C1 — conciliacion bancaria (PR 19), lo que quedo sin prueba:
 *  - una cuenta del banco en otra moneda no cobra ni paga una factura desde el
 *    movimiento (el importe del extracto no es el de la factura), y sus propuestas
 *    dicen la moneda y no ofrecen facturas;
 *  - un movimiento de 0 € no cobra ni paga nada.
 *
 * Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { randomBytes } from 'crypto';
import { prisma } from '../config/database';
import { asegurarPlanContableEmpresa } from '../services/chart-of-accounts.service';
import { listarCobros } from '../services/cobrosPagos.service';
import { incomeInvoicesService } from '../services/income-invoices.service';
import { treasuryService } from '../services/treasury.service';
import type { HttpError } from '../utils/http-errors';
import { borrarEmpresas } from './b7-c1-limpieza';

const E = `b7c1-conc-${Date.now()}-${randomBytes(3).toString('hex')}`;
let bancoEur: string;
let bancoUsd: string;
let customerId: string;
let supplierId: string;

async function error(p: Promise<unknown>): Promise<HttpError> {
  try {
    await p;
  } catch (e) {
    return e as HttpError;
  }
  throw new Error('No ha fallado');
}

const movimiento = async (fecha: string, importe: number, cuentaBancariaId: string) =>
  (await prisma.bankMovement.create({ data: { companyId: E, cuentaBancariaId, fecha, importe, concepto: 'Movimiento', origen: 'csv' } })).id;
const mov = (id: string) => prisma.bankMovement.findUniqueOrThrow({ where: { id } });

const venta = (base: number) =>
  incomeInvoicesService.crearIngreso({
    companyId: E,
    customer: { id: customerId },
    fechaEmision: '2026-03-01',
    fechaVencimiento: '2099-12-31',
    lineas: [{ descripcion: 'Servicio', cantidad: 1, precioUnitario: base, tipoIva: 21 }],
  });

let nGasto = 0;
const gasto = (base: number) => {
  nGasto += 1;
  return prisma.expenseInvoice.create({
    data: {
      companyId: E,
      supplierId,
      serie: 'G',
      numero: nGasto,
      numeroCompleto: `G-${String(nGasto).padStart(4, '0')}`,
      numeroFacturaProveedor: `PROV-${nGasto}`,
      fechaEmision: '2026-03-01',
      fechaVencimiento: '2099-12-31',
      estado: 'CONFIRMED',
      baseTotal: base,
      ivaTotal: Math.round(base * 21) / 100,
      totalFactura: Math.round(base * 121) / 100,
    },
  });
};

beforeAll(async () => {
  // Sin monedaCuenta: la contabilidad de la empresa va en euros.
  await prisma.company.create({ data: { id: E, name: `Empresa ${E}`, fsBaseUrl: 'http://localhost', fsApiKeyEnc: 'k' } });
  await prisma.legalConfig.create({ data: { companyId: E, denominacion: `Empresa ${E}`, nif: 'B10000008' } });
  await asegurarPlanContableEmpresa(E);
  await prisma.chartOfAccounts.createMany({
    data: ['57200001', '57200002'].map((codigo) => ({ companyId: E, codigo, nombre: `Banco ${codigo}`, grupo: 5, nivel: 4, naturaleza: 'ACTIVO', tipoUso: 'BALANCE' })),
  });
  bancoEur = (await prisma.bankAccount.create({ data: { companyId: E, iban: 'ES9121000418450200051332', subcuentaCodigo: '57200001', bancoNombre: 'Banco' } })).id;
  bancoUsd = (await prisma.bankAccount.create({ data: { companyId: E, iban: 'ES6000491500051234567892', subcuentaCodigo: '57200002', bancoNombre: 'Banco USD', moneda: 'USD' } })).id;
  customerId = (await prisma.customer.create({ data: { companyId: E, nombreFiscal: 'Azulejos Peña SL', nifCif: 'B20000006' } })).id;
  supplierId = (await prisma.supplier.create({ data: { companyId: E, nombreFiscal: 'Suministros Pagos SL', nifCif: 'B30000004' } })).id;
}, 90_000);

afterAll(async () => {
  await borrarEmpresas([E]);
}, 60_000);

describe('cuenta del banco en otra moneda', () => {
  it('no cobra una venta ni paga un gasto desde el movimiento: 400 que dice la moneda, y nada apuntado', async () => {
    const v = await venta(100);
    const g = await gasto(100);
    const entra = await movimiento('2026-03-20', 121, bancoUsd);
    const sale = await movimiento('2026-03-20', -121, bancoUsd);
    const asientosAntes = await prisma.journalEntry.count({ where: { companyId: E } });

    const eVenta = await error(treasuryService.conciliarMovimiento(E, entra, 'factura_ingreso', v.id, 'u1'));
    expect(eVenta.statusCode).toBe(400);
    expect(eVenta.message).toMatch(/^Esta cuenta del banco está en USD: registra el cobro o el pago desde la factura/);
    const eGasto = await error(treasuryService.conciliarMovimiento(E, sale, 'factura_gasto', g.id, 'u1'));
    expect(eGasto.statusCode).toBe(400);
    expect(eGasto.message).toMatch(/está en USD/);

    expect((await listarCobros(E, 'INGRESO', v.id)).importeCobrado).toBe(0);
    expect((await listarCobros(E, 'GASTO', g.id)).importeCobrado).toBe(0);
    expect(await prisma.journalEntry.count({ where: { companyId: E } })).toBe(asientosAntes);
    for (const m of [entra, sale]) expect(await mov(m)).toMatchObject({ conciliado: false, referencia: null });
  });

  it('las propuestas dicen la moneda y no ofrecen facturas; el mismo movimiento en la cuenta en euros sí las ofrece', async () => {
    const v = await venta(200);
    const enUsd = await movimiento('2026-03-21', 242, bancoUsd);
    const enEur = await movimiento('2026-03-21', 242, bancoEur);

    const pUsd = await treasuryService.propuestasDeMovimiento(E, enUsd);
    expect(pUsd).toMatchObject({ otraMoneda: 'USD', facturas: [], hayMasFacturas: false });

    const pEur = await treasuryService.propuestasDeMovimiento(E, enEur);
    expect(pEur.otraMoneda).toBeNull();
    expect(pEur.facturas.map((f) => f.id)).toContain(v.id);
  });
});

describe('movimiento de 0 €', () => {
  it('no cobra una venta ni paga un gasto: 400 que lo dice, y nada apuntado', async () => {
    const v = await venta(10);
    const g = await gasto(10);
    const cero = await movimiento('2026-03-22', 0, bancoEur);
    for (const [tipo, id] of [['factura_ingreso', v.id], ['factura_gasto', g.id]] as const) {
      const e = await error(treasuryService.conciliarMovimiento(E, cero, tipo, id, 'u1'));
      expect([tipo, e.statusCode]).toEqual([tipo, 400]);
      expect(e.message).toBe('El movimiento es de 0 €: no cobra ni paga ninguna factura.');
    }
    expect((await listarCobros(E, 'INGRESO', v.id)).cobros).toHaveLength(0);
    expect((await listarCobros(E, 'GASTO', g.id)).cobros).toHaveLength(0);
    expect(await mov(cero)).toMatchObject({ conciliado: false, referencia: null });
  });
});
