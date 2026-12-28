/**
 * D2 (B9-3-01), control: una factura emitida con el redondeo de antes (21,50 al 21 % =
 * 4,51 de IVA) se anula entera con su rectificativa y la venta queda a cero. La
 * rectificativa total COPIA los importes guardados de la original (líneas espejo): no
 * los vuelve a calcular, así que el cambio de redondeo no deja un céntimo colgando.
 *
 * La original se emite por la ruta y después se le fijan a mano los importes antiguos:
 * así la prueba vale igual antes y después de corregir el redondeo.
 *
 * Fuera de esta prueba (decisión pendiente): las rectificativas parciales y por
 * sustitución, que recalculan sus líneas con la regla nueva.
 *
 * Por la ruta HTTP real. Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { prisma } from '../config/database';
import { BD_DE_PRUEBAS, empresaDePrueba, linea, type EmpresaDePrueba } from './b9-ayuda-ventas';

const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

let e: EmpresaDePrueba;

describeBd('D2: la anulación total copia los importes guardados de la original', () => {
  beforeAll(async () => {
    e = await empresaDePrueba('b9-3-01-r');
  }, 120_000);

  afterAll(async () => {
    await e.limpiar();
  }, 120_000);

  it('original guardada con 4,51 (redondeo antiguo) + su anulación total = 0', async () => {
    const alta = await e.pide('post', '/income-invoices', { customer: { id: e.clienteId }, lineas: [linea(21.5), linea(100)] });
    expect(alta.status).toBe(201);
    const id: string = alta.body.data.invoice.id;

    // Los importes con los que se emitió antes del cambio: 4,51 + 21,00 de IVA.
    const lineaA = await prisma.incomeInvoiceLine.findFirstOrThrow({ where: { invoiceId: id, precioUnitario: 21.5 } });
    await prisma.incomeInvoiceLine.update({ where: { id: lineaA.id }, data: { ivaImporte: 4.51, ivaImporteDoc: 4.51 } });
    await prisma.incomeInvoice.update({ where: { id }, data: { ivaTotal: 25.51, ivaTotalDoc: 25.51, totalFactura: 147.01, totalFacturaDoc: 147.01 } });

    const r = await e.pide('post', `/income-invoices/${id}/credit-note`, { motivo: 'Se anula la operación' });
    expect(r.status).toBe(201);

    const rect = await prisma.incomeInvoice.findUniqueOrThrow({ where: { id: r.body.data.invoice.id }, include: { lineas: true } });
    expect(rect).toMatchObject({ estadoDocumento: 'FINAL', esRectificativa: true });
    expect([Number(rect.baseTotal), Number(rect.ivaTotal), Number(rect.totalFactura)]).toEqual([-121.5, -25.51, -147.01]);
    expect(rect.lineas.map((l) => Number(l.ivaImporte)).sort((a, b) => a - b)).toEqual([-21, -4.51]);

    // La venta queda a cero: original + rectificativa, en base, IVA y total.
    const original = await prisma.incomeInvoice.findUniqueOrThrow({ where: { id } });
    const suma = (campo: 'baseTotal' | 'ivaTotal' | 'totalFactura') => Math.round((Number(original[campo]) + Number(rect[campo])) * 100);
    expect([suma('baseTotal'), suma('ivaTotal'), suma('totalFactura')]).toEqual([0, 0, 0]);
  });
});
