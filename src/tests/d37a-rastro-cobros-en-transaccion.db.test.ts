/**
 * D37a (pieza de cobros y pagos): el rastro de registrar y de anular un cobro o un pago se
 * graba DENTRO de la transacción que crea el cobro y su asiento. Si el rastro no se puede
 * escribir, no queda cobro, ni asiento, ni cambia el estado de la factura; y al revés, si la
 * operación se deshace, tampoco queda rastro.
 * App REAL (token, empresa de la ruta y authorize). Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, jest } from '@jest/globals';
import { prisma } from '../config/database';
import * as auditoria from '../services/auditoria.service';
import { registrarCobroFactura } from '../services/cobrosPagos.service';
import { expenseInvoicesService } from '../services/expense-invoices.service';
import { incomeInvoicesService } from '../services/income-invoices.service';
import { BD_DE_PRUEBAS, empresaDePrueba, linea, type EmpresaDePrueba } from './b9-ayuda-ventas';

const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;
const BANCO = '57200001';

let e: EmpresaDePrueba;
let bancoId = '';
let proveedorId = '';
let idUsuario = '';

async function venta(precio = 100): Promise<string> {
  const f = await incomeInvoicesService.crearIngreso({
    companyId: e.id,
    customer: { id: e.clienteId },
    fechaEmision: '2026-11-08',
    fechaVencimiento: '2099-12-31',
    lineas: [linea(precio)],
  });
  return f.id;
}
async function gasto(precio = 100): Promise<string> {
  const g = await expenseInvoicesService.crearGasto({
    companyId: e.id,
    provider: { id: proveedorId },
    serie: 'P',
    fechaEmision: '2026-11-08',
    fechaVencimiento: '2099-12-31',
    lineas: [{ descripcion: 'Material', cantidad: 1, precioUnitario: precio, tipoIva: 21 }],
  });
  return g.id;
}

/** El rastro no se puede escribir, ni por la vía de fuera de la transacción ni por la de dentro. */
function rastroRoto(): void {
  jest.spyOn(prisma.auditLog, 'create').mockRejectedValue(new Error('corte al escribir el rastro') as never);
  jest.spyOn(auditoria, 'registrarAuditoriaEnTransaccion').mockRejectedValue(new Error('corte al escribir el rastro'));
}

const cobrosDe = (invoiceId: string) => prisma.invoicePayment.findMany({ where: { companyId: e.id, invoiceId } });
const asientosDeTesoreria = (invoiceId: string) => prisma.journalEntry.count({ where: { companyId: e.id, origen: 'TESORERIA', invoiceId } });
const rastro = (resourceId: string, action: string) => prisma.auditLog.findMany({ where: { companyId: e.id, resourceId, action } });

describeBd('D37a: el rastro de cobros y pagos va en la misma transacción', () => {
  beforeAll(async () => {
    e = await empresaDePrueba('d37ac', { planContable: true });
    await prisma.chartOfAccounts.create({ data: { companyId: e.id, codigo: BANCO, nombre: 'Banco', grupo: 5, nivel: 4, naturaleza: 'ACTIVO', tipoUso: 'BALANCE' } });
    bancoId = (await prisma.bankAccount.create({ data: { companyId: e.id, iban: 'ES9121000418450200051332', subcuentaCodigo: BANCO, bancoNombre: 'Banco' } })).id;
    proveedorId = (await prisma.supplier.create({ data: { companyId: e.id, nombreFiscal: 'Proveedor de Mentira SL', nifCif: 'B30000004' } })).id;
    idUsuario = (await prisma.membership.findFirstOrThrow({ where: { companyId: e.id }, select: { userId: true } })).userId;
  }, 120_000);

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    await e?.limpiar();
  }, 120_000);

  it('si el rastro falla al cobrar una venta, no queda cobro, ni asiento, y la factura sigue pendiente', async () => {
    const id = await venta();
    rastroRoto();
    const r = await e.pide('post', `/income-invoices/${id}/cobros`, { fecha: '2026-12-05', cuentaBancariaId: bancoId });
    jest.restoreAllMocks();

    expect(r.status).toBeGreaterThanOrEqual(500);
    expect(await cobrosDe(id)).toHaveLength(0);
    expect(await asientosDeTesoreria(id)).toBe(0);
    expect((await prisma.incomeInvoice.findUniqueOrThrow({ where: { id } })).estado).toBe('PENDING');
  }, 60_000);

  it('si el rastro falla al pagar un gasto, no queda pago, ni asiento, y la factura sigue pendiente', async () => {
    const id = await gasto();
    rastroRoto();
    const r = await e.pide('post', `/expense-invoices/${id}/pagos`, { fecha: '2026-12-05', cuentaBancariaId: bancoId });
    jest.restoreAllMocks();

    expect(r.status).toBeGreaterThanOrEqual(500);
    expect(await cobrosDe(id)).toHaveLength(0);
    expect(await asientosDeTesoreria(id)).toBe(0);
    expect((await prisma.expenseInvoice.findUniqueOrThrow({ where: { id } })).estadoPago).toBe('PENDIENTE');
  }, 60_000);

  it('si el rastro falla al anular un cobro, el cobro sigue activo y su asiento contabilizado', async () => {
    const id = await venta();
    const alta = await e.pide('post', `/income-invoices/${id}/cobros`, { fecha: '2026-12-05', cuentaBancariaId: bancoId });
    expect(alta.status).toBe(201);
    const cobroId = String(alta.body.data.cobro.id);

    rastroRoto();
    const r = await e.pide('post', `/income-invoices/${id}/cobros/${cobroId}/anular`, {});
    jest.restoreAllMocks();

    expect(r.status).toBeGreaterThanOrEqual(500);
    const cobro = await prisma.invoicePayment.findUniqueOrThrow({ where: { id: cobroId } });
    expect(cobro.estado).toBe('ACTIVO');
    expect((await prisma.journalEntry.findUniqueOrThrow({ where: { id: cobro.journalEntryId! } })).estado).toBe('POSTED');
    expect((await prisma.incomeInvoice.findUniqueOrThrow({ where: { id } })).estado).toBe('PAID');
    expect(await rastro(id, 'ANULAR_COBRO_FACTURA')).toHaveLength(0);
  }, 60_000);

  it('en el caso normal queda UNA fila por cobro y otra por anulación, con la acción y el detalle de siempre', async () => {
    const id = await venta();
    const alta = await e.pide('post', `/income-invoices/${id}/cobros`, { fecha: '2026-12-05', importe: 50, cuentaBancariaId: bancoId });
    expect(alta.status).toBe(201);
    const cobro = alta.body.data.cobro;

    const filas = await rastro(id, 'REGISTRAR_COBRO_FACTURA');
    expect(filas).toHaveLength(1);
    expect(filas[0]).toMatchObject({ companyId: e.id, userId: idUsuario, resourceType: 'INCOME_INVOICE', resourceId: id });
    expect(filas[0].meta).toEqual({
      cobroId: cobro.id,
      importe: 50,
      moneda: 'EUR',
      importeDoc: 50,
      tipoCambio: 1,
      fuente: 'PAR',
      diferenciaCambio: 0,
      fecha: '2026-12-05',
      asiento: cobro.asientoNumero,
    });
    expect(cobro.asientoNumero).toMatch(/^COBRO-\d{5}$/);

    const baja = await e.pide('post', `/income-invoices/${id}/cobros/${cobro.id}/anular`, {});
    expect(baja.status).toBe(200);
    const anuladas = await rastro(id, 'ANULAR_COBRO_FACTURA');
    expect(anuladas).toHaveLength(1);
    expect(anuladas[0]).toMatchObject({ companyId: e.id, userId: idUsuario, resourceType: 'INCOME_INVOICE' });
    expect(anuladas[0].meta).toEqual({ cobroId: cobro.id, contraasiento: false });
  }, 60_000);

  it('el pago de un gasto deja su fila REGISTRAR_PAGO_FACTURA', async () => {
    const id = await gasto();
    const alta = await e.pide('post', `/expense-invoices/${id}/pagos`, { fecha: '2026-12-05', cuentaBancariaId: bancoId });
    expect(alta.status).toBe(201);
    const filas = await rastro(id, 'REGISTRAR_PAGO_FACTURA');
    expect(filas).toHaveLength(1);
    expect(filas[0]).toMatchObject({ userId: idUsuario, resourceType: 'EXPENSE_INVOICE' });
    expect(filas[0].meta).toMatchObject({ cobroId: alta.body.data.cobro.id, importe: 121, fecha: '2026-12-05' });
  }, 60_000);

  it('al revés: si la operación se deshace después de escribir el rastro, no queda ni cobro ni rastro', async () => {
    const id = await venta();
    await expect(
      registrarCobroFactura(e.id, 'INGRESO', id, { fecha: '2026-12-05', cuentaBancariaId: bancoId, userId: idUsuario }, async () => {
        throw new Error('falla lo que va después del cobro');
      }),
    ).rejects.toThrow('falla lo que va después del cobro');
    expect(await cobrosDe(id)).toHaveLength(0);
    expect(await rastro(id, 'REGISTRAR_COBRO_FACTURA')).toHaveLength(0);
  }, 60_000);

  it('sin usuario (llamada interna) el cobro se graba y no deja fila de rastro', async () => {
    const id = await venta();
    await registrarCobroFactura(e.id, 'INGRESO', id, { fecha: '2026-12-05', cuentaBancariaId: bancoId });
    expect(await cobrosDe(id)).toHaveLength(1);
    expect(await rastro(id, 'REGISTRAR_COBRO_FACTURA')).toHaveLength(0);
  }, 60_000);
});
