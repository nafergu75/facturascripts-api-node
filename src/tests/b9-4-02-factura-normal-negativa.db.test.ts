/**
 * D1 (B9-4-02): una factura de venta normal (sin bloque de rectificativa) no se puede
 * EMITIR con el total o la base en negativo: eso es un abono y va como rectificativa.
 * Antes se emitía sin más por cualquier camino (alta directa, emitir un borrador,
 * proforma pasada a factura, copia, lector).
 *
 * Lo que NO cambia: guardar un borrador o una proforma en negativo, una línea de
 * descuento en negativo dentro de una factura positiva, las rectificativas, y el total
 * o la base a CERO (decisión pendiente: hoy se emiten).
 *
 * Por la ruta HTTP real. Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { prisma } from '../config/database';
import { incomeInvoicesService } from '../services/income-invoices.service';
import { BD_DE_PRUEBAS, empresaDePrueba, linea, type EmpresaDePrueba, type Respuesta } from './b9-ayuda-ventas';

const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

let e: EmpresaDePrueba;

/** Lo que una emisión rechazada no puede mover: facturas emitidas, números gastados y rastro. */
async function foto() {
  const [emitidas, series, rastro] = await Promise.all([
    prisma.incomeInvoice.count({ where: { companyId: e.id, estadoDocumento: 'FINAL' } }),
    prisma.invoiceSeries.findMany({ where: { companyId: e.id }, select: { codigo: true, ultimoNumero: true }, orderBy: { codigo: 'asc' } }),
    prisma.auditLog.count({ where: { companyId: e.id, action: { in: ['CREAR_FACTURA_INGRESO', 'EMITIR_FACTURA_INGRESO'] } } }),
  ]);
  return { emitidas, series, rastro };
}

function esperaRechazo(r: Respuesta): void {
  expect([r.status, r.body?.details?.codigo, r.body?.details?.campo]).toEqual([400, 'IMPORTE_NEGATIVO', 'lineas']);
}

const alta = (cuerpo: Record<string, unknown>) => e.pide('post', '/income-invoices', { customer: { id: e.clienteId }, ...cuerpo });

async function borradorNegativo(): Promise<string> {
  const r = await alta({ borrador: true, lineas: [linea(100, 21, -1)] });
  expect(r.status).toBe(201);
  return r.body.data.invoice.id;
}

describeBd('D1: una factura normal no se emite con el total o la base en negativo', () => {
  beforeAll(async () => {
    e = await empresaDePrueba('b9-4-02');
  }, 120_000);

  afterAll(async () => {
    await e.limpiar();
  }, 120_000);

  it('alta directa emitida con el total negativo: 400 IMPORTE_NEGATIVO, sin factura emitida, sin gastar número y sin rastro', async () => {
    const antes = await foto();
    const r = await alta({ lineas: [linea(100, 21, -1)] });
    esperaRechazo(r);
    expect(await foto()).toEqual(antes);
  });

  it('emitir un borrador negativo: 400 y sigue en borrador, sin número', async () => {
    const id = await borradorNegativo();
    const antes = await foto();
    const r = await e.pide('post', `/income-invoices/${id}/finalizar`, {});
    esperaRechazo(r);
    expect(await prisma.incomeInvoice.findUnique({ where: { id } })).toMatchObject({ estadoDocumento: 'BORRADOR', numero: null });
    expect(await foto()).toEqual(antes);
  });

  it('base negativa con el total positivo (-100 al 4 % y 90 al 21 %): 400', async () => {
    const antes = await foto();
    esperaRechazo(await alta({ lineas: [linea(-100, 4), linea(90, 21)] }));
    expect(await foto()).toEqual(antes);
  });

  it('total negativo con la base positiva (100 al 4 % y -90 al 21 %): 400', async () => {
    const antes = await foto();
    esperaRechazo(await alta({ lineas: [linea(100, 4), linea(-90, 21)] }));
    expect(await foto()).toEqual(antes);
  });

  it('proforma negativa pasada a factura: el borrador se crea, pero no se emite', async () => {
    const p = await alta({ proforma: true, lineas: [linea(100, 21, -1)] });
    expect(p.status).toBe(201);
    const paso = await e.pide('post', `/income-invoices/${p.body.data.invoice.id}/pasar-a-factura`, {});
    expect(paso.status).toBe(201);
    const antes = await foto();
    esperaRechazo(await e.pide('post', `/income-invoices/${paso.body.data.invoice.id}/finalizar`, {}));
    expect(await foto()).toEqual(antes);
  });

  it('copia de un borrador negativo: se crea, pero no se emite', async () => {
    const id = await borradorNegativo();
    const copia = await e.pide('post', `/income-invoices/${id}/duplicar`, {});
    expect(copia.status).toBe(201);
    const antes = await foto();
    esperaRechazo(await e.pide('post', `/income-invoices/${copia.body.data.invoice.id}/finalizar`, {}));
    expect(await foto()).toEqual(antes);
  });

  it('lector (llamada al servicio con su número): tampoco registra una normal en negativo', async () => {
    const antes = await foto();
    const intento = incomeInvoicesService.crearIngreso(
      { companyId: e.id, customer: { id: e.clienteId }, serie: 'F2026', numero: 7, fechaEmision: '2026-03-10', lineas: [linea(-100)] } as never,
      { origen: 'lector', numeroLeido: 'F2026/0007' },
    );
    await expect(intento).rejects.toMatchObject({ statusCode: 400, details: { codigo: 'IMPORTE_NEGATIVO', campo: 'lineas' } });
    // La serie de la factura leída se da de alta antes de mirar los importes (como en los demás
    // rechazos del lector), pero queda a cero: no se gasta ningún número.
    const despues = await foto();
    expect([despues.emitidas, despues.rastro]).toEqual([antes.emitidas, antes.rastro]);
    expect(despues.series.filter((s) => s.codigo !== 'F2026')).toEqual(antes.series);
    expect(despues.series.find((s) => s.codigo === 'F2026')?.ultimoNumero ?? 0).toBe(0);
  });

  describe('controles: lo que sigue valiendo', () => {
    it('una línea de descuento en negativo dentro de una factura positiva se emite', async () => {
      const r = await alta({ lineas: [linea(100), linea(-10)] });
      expect(r.status).toBe(201);
      expect(r.body.data.invoice).toMatchObject({ estadoDocumento: 'FINAL', totalFactura: 108.9 });
    });

    it('el borrador negativo se guarda y se modifica', async () => {
      const id = await borradorNegativo();
      const r = await e.pide('put', `/income-invoices/${id}`, { lineas: [linea(50, 21, -1)] });
      expect(r.status).toBe(200);
      expect(r.body.data.invoice).toMatchObject({ estadoDocumento: 'BORRADOR', totalFactura: -60.5 });
    });

    it('la proforma negativa se guarda', async () => {
      const r = await alta({ proforma: true, lineas: [linea(100, 21, -1)] });
      expect(r.status).toBe(201);
    });

    it('una rectificativa por diferencias en negativo se emite', async () => {
      const original = await alta({ lineas: [linea(100)] });
      expect(original.status).toBe(201);
      const r = await alta({
        lineas: [linea(-10)],
        rectificativa: { ticket: false, forma: 'I', motivo: 'DEVOLUCION', explicacion: 'Devuelve parte', originales: [{ id: original.body.data.invoice.id }] },
      });
      expect(r.status).toBe(201);
      expect(r.body.data.invoice).toMatchObject({ estadoDocumento: 'FINAL', totalFactura: -12.1 });
    });

    it('cuota negativa con la base y el total positivos (100 al 0 % y -10 al 21 %) no se bloquea', async () => {
      const r = await alta({ lineas: [linea(100, 0), linea(-10, 21)] });
      expect(r.status).not.toBe(400);
    });

    it('total a cero (100 y -100): pasa como antes (decisión pendiente)', async () => {
      const r = await alta({ lineas: [linea(100), linea(-100)] });
      expect(r.body?.details?.codigo).not.toBe('IMPORTE_NEGATIVO');
    });
  });
});
