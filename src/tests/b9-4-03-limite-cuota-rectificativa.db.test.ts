/**
 * B9-4-03: el límite de las rectificativas de venta por diferencias no vigilaba la cuota
 * de IVA. Solo se comprobaba que la original no quedase por debajo de cero en base y en
 * total, así que una rectificativa que baja la cuota y lo compensa con base a otro tipo
 * (-300 al 21 % y +310 al 10 %) devolvía más IVA del repercutido en la original, y
 * repitiendo una que deja el total igual (-100 al 21 % y +110 al 10 %) no había tope.
 *
 * Por la ruta de la pantalla: POST /companies/:companyId/income-invoices. Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { prisma } from '../config/database';
import { incomeInvoicesService } from '../services/income-invoices.service';
import { BD_DE_PRUEBAS, empresaDePrueba, linea, type EmpresaDePrueba } from './b9-ayuda-ventas';

const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

let e: EmpresaDePrueba;

/** Original de base 100 al 21 %: cuota 21, total 121. */
const original = () => incomeInvoicesService.crearIngreso({ companyId: e.id, customer: { id: e.clienteId }, fechaEmision: '2026-10-01', lineas: [linea(100)] });

const rectificar = (originalId: string, lineas: unknown[], extra: Record<string, unknown> = {}) =>
  e.pide('post', '/income-invoices', {
    customer: {},
    lineas,
    rectificativa: { ticket: false, forma: 'I', motivo: 'ERROR', explicacion: 'El tipo de IVA estaba mal', originales: [{ id: originalId }] },
    ...extra,
  });

/** Cuota de IVA que queda en la original después de sus rectificativas emitidas. */
async function cuotaQueQueda(originalId: string): Promise<number> {
  const enlaces = await prisma.incomeInvoiceRectificada.findMany({ where: { companyId: e.id, originalId, rectificativa: { estadoDocumento: 'FINAL' } }, select: { cuotaRectificada: true } });
  return Math.round(2100 + enlaces.reduce((s, x) => s + Math.round(Number(x.cuotaRectificada) * 100), 0)) / 100;
}

describeBd('B9-4-03: una rectificativa de venta no devuelve más IVA del repercutido', () => {
  beforeAll(async () => {
    e = await empresaDePrueba('b9-4-03');
  }, 120_000);

  afterAll(async () => {
    await e.limpiar();
  }, 120_000);

  it('control: bajar parte de la cuota (de 21 a 11) y subirla después sí se puede', async () => {
    const a = await original();
    // -100 al 21 % y +110 al 10 %: base +10, cuota -10, total 0.
    const baja = await rectificar(a.id, [linea(100, 21, -1), linea(110, 10)]);
    expect(baja.status).toBe(201);
    expect(baja.body.data.invoice).toMatchObject({ estadoDocumento: 'FINAL', ivaTotal: -10 });
    expect(await cuotaQueQueda(a.id)).toBe(11);
    // Una rectificativa al alza (faltaba IVA) no tiene tope por la cuota.
    const sube = await rectificar(a.id, [linea(50)]);
    expect(sube.status).toBe(201);
    expect(await cuotaQueQueda(a.id)).toBe(21.5);
  });

  it('una sola rectificativa que devuelve 32 € de IVA de una factura con 21 € de cuota se rechaza', async () => {
    const a = await original();
    // -300 al 21 % y +310 al 10 %: base +10, cuota -32, total -22. Cabe en base y en total, no en cuota.
    const r = await rectificar(a.id, [linea(300, 21, -1), linea(310, 10)]);
    expect(r.status).toBe(409);
    expect(r.body.details ?? r.body.error?.details).toMatchObject({ codigo: 'RECTIFICATIVA_EXCEDE_ORIGINAL', facturaOriginalId: a.id });
    expect(await prisma.incomeInvoice.count({ where: { companyId: e.id, facturaOriginalId: a.id } })).toBe(0);
    expect(await cuotaQueQueda(a.id)).toBe(21);
  });

  it('repitiendo una que deja el total igual, la cuota devuelta se para en la repercutida', async () => {
    const a = await original();
    // Cada una: -100 al 21 % y +110 al 10 % (cuota -10, total 0). Caben dos (queda 1 € de cuota); la tercera no.
    expect((await rectificar(a.id, [linea(100, 21, -1), linea(110, 10)])).status).toBe(201);
    expect((await rectificar(a.id, [linea(100, 21, -1), linea(110, 10)])).status).toBe(201);
    const tercera = await rectificar(a.id, [linea(100, 21, -1), linea(110, 10)]);
    expect(tercera.status).toBe(409);
    expect(await cuotaQueQueda(a.id)).toBe(1);
  });

  it('tampoco como borrador que se emite después', async () => {
    const a = await original();
    const b = await rectificar(a.id, [linea(300, 21, -1), linea(310, 10)], { borrador: true });
    // Si el borrador se dejase guardar, emitirlo tampoco puede pasar.
    if (b.status === 201) {
      const emitir = await e.pide('post', `/income-invoices/${b.body.data.invoice.id}/finalizar`, {});
      expect(emitir.status).toBe(409);
    } else {
      expect(b.status).toBe(409);
    }
    expect(await prisma.incomeInvoice.count({ where: { companyId: e.id, facturaOriginalId: a.id, estadoDocumento: 'FINAL' } })).toBe(0);
  });
});
