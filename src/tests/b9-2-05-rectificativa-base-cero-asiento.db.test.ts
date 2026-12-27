/**
 * B9-2-05: una rectificativa de venta que solo corrige el IVA (base 0 y cuota distinta
 * de 0: -100 al 21 % y +100 al 10 %) no se contabilizaba al emitirla. El enganche de
 * contabilización rechazaba cualquier factura con base 0 y, como traga sus errores, la
 * rectificativa quedaba emitida sin asiento: fuera del diario hasta contabilizarla a
 * mano, aunque el motor sí sabe hacer ese asiento (477 contra 430).
 *
 * Por la ruta de la pantalla: POST /companies/:companyId/income-invoices. Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { prisma } from '../config/database';
import { incomeInvoicesService } from '../services/income-invoices.service';
import { BD_DE_PRUEBAS, empresaDePrueba, linea, type EmpresaDePrueba } from './b9-ayuda-ventas';

const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

let e: EmpresaDePrueba;

const centimos = (n: unknown) => Math.round(Number(n) * 100);
const asientosDe = (invoiceId: string) => prisma.journalEntry.findMany({ where: { companyId: e.id, invoiceId }, include: { lineas: true } });

const rectificar = (originalId: string, lineas: unknown[]) =>
  e.pide('post', '/income-invoices', {
    customer: {},
    lineas,
    rectificativa: { ticket: false, forma: 'I', motivo: 'ERROR', explicacion: 'El tipo de IVA estaba mal', originales: [{ id: originalId }] },
  });

describeBd('B9-2-05: una rectificativa de venta con base 0 y cuota distinta de 0 se contabiliza al emitirla', () => {
  beforeAll(async () => {
    e = await empresaDePrueba('b9-2-05');
  }, 120_000);

  afterAll(async () => {
    await e.limpiar();
  }, 120_000);

  it('control: una rectificativa con base (-10 al 21 %) sale con su asiento', async () => {
    const a = await incomeInvoicesService.crearIngreso({ companyId: e.id, customer: { id: e.clienteId }, lineas: [linea(100)] });
    const r = await rectificar(a.id, [linea(10, 21, -1)]);
    expect(r.status).toBe(201);
    expect(r.body.data.invoice).toMatchObject({ estadoDocumento: 'FINAL', contabilizada: true });
    expect(await asientosDe(r.body.data.invoice.id)).toHaveLength(1);
  });

  it('la que solo cambia el tipo de IVA (base 0, cuota -11) también: asiento cuadrado por 11 €', async () => {
    const a = await incomeInvoicesService.crearIngreso({ companyId: e.id, customer: { id: e.clienteId }, lineas: [linea(100)] });
    // -100 al 21 % y +100 al 10 %: base 0, cuota -11, total -11.
    const r = await rectificar(a.id, [linea(100, 21, -1), linea(100, 10)]);
    expect(r.status).toBe(201);
    const f = r.body.data.invoice;
    expect(f).toMatchObject({ estadoDocumento: 'FINAL', baseTotal: 0, ivaTotal: -11, totalFactura: -11 });

    // Emitida CON asiento: la respuesta lo dice y el asiento está en el diario.
    expect([f.contabilizada, f.motivoSinAsiento]).toEqual([true, undefined]);
    const asientos = await asientosDe(f.id);
    expect(asientos).toHaveLength(1);
    const lineas = asientos[0].lineas;
    const debe = lineas.reduce((s, l) => s + centimos(l.debe), 0);
    const haber = lineas.reduce((s, l) => s + centimos(l.haber), 0);
    expect(debe).toBe(haber);
    // Mueve el IVA repercutido (477) y el cliente (430) por los 11 € de la cuota.
    const mueve = (prefijo: string) => lineas.filter((l) => l.accountCode.startsWith(prefijo)).reduce((s, l) => s + centimos(l.debe) - centimos(l.haber), 0);
    expect(Math.abs(mueve('477'))).toBe(1100);
    expect(Math.abs(mueve('430'))).toBe(1100);
    expect(mueve('477')).toBe(-mueve('430'));
  });

  // El mismo rechazo dejaba sin asiento la sustitución que deja la venta a cero: la factura
  // sale con base 0 y cuota 0, pero su asiento es la diferencia con la original (-121).
  it('la sustitución que deja la venta a cero también: su asiento deshace el de la original', async () => {
    const a = await incomeInvoicesService.crearIngreso({ companyId: e.id, customer: { id: e.clienteId }, lineas: [linea(100)] });
    const r = await e.pide('post', '/income-invoices', {
      customer: {},
      lineas: [linea(0)],
      rectificativa: { ticket: false, forma: 'S', motivo: 'CAMBIO_PRECIO', explicacion: 'La operación queda sin efecto', originales: [{ id: a.id }] },
    });
    expect(r.status).toBe(201);
    const f = r.body.data.invoice;
    expect(f).toMatchObject({ estadoDocumento: 'FINAL', baseTotal: 0, ivaTotal: 0, totalFactura: 0 });

    expect([f.contabilizada, f.motivoSinAsiento]).toEqual([true, undefined]);
    const asientos = await asientosDe(f.id);
    expect(asientos).toHaveLength(1);
    const lineas = asientos[0].lineas;
    const mueve = (prefijo: string) => lineas.filter((l) => l.accountCode.startsWith(prefijo)).reduce((s, l) => s + centimos(l.debe) - centimos(l.haber), 0);
    // Deshace los 121 € de la original: cliente, ventas e IVA repercutido.
    expect([mueve('430'), mueve('70'), mueve('477')]).toEqual([-12100, 10000, 2100]);
  });

  // Sin importes y sin diferencia con la original el asiento sale a cero, como en la sustitución
  // sin diferencia (ventas-sin-asiento, C3): la factura no se queda en la lista que bloquea el cierre.
  it('la rectificativa por diferencias que no mueve ningún importe (-100 y +100 al 21 %) deja un asiento a cero', async () => {
    const a = await incomeInvoicesService.crearIngreso({ companyId: e.id, customer: { id: e.clienteId }, lineas: [linea(100)] });
    const r = await rectificar(a.id, [linea(100, 21, -1), linea(100, 21)]);
    expect(r.status).toBe(201);
    const f = r.body.data.invoice;
    expect(f).toMatchObject({ estadoDocumento: 'FINAL', baseTotal: 0, ivaTotal: 0, totalFactura: 0, contabilizada: true });
    const asientos = await asientosDe(f.id);
    expect(asientos).toHaveLength(1);
    expect(asientos[0].lineas.every((l) => centimos(l.debe) === 0 && centimos(l.haber) === 0)).toBe(true);
  });

  it('una factura normal sin importes (0 €) sigue sin asiento, con su motivo', async () => {
    const r = await e.pide('post', '/income-invoices', { customer: { id: e.clienteId }, lineas: [linea(0)] });
    expect(r.status).toBe(201);
    expect(r.body.data.invoice).toMatchObject({ contabilizada: false, motivoSinAsiento: 'Factura con base 0. No se puede contabilizar.' });
    expect(await asientosDe(r.body.data.invoice.id)).toHaveLength(0);
  });
});
