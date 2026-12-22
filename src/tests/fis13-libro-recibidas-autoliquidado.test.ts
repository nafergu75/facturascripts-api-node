/**
 * FIS-13, sin MySQL: filas del libro de recibidas con la cuota autoliquidada
 * (doble de BD en memoria) y la nota del libro.
 */
jest.mock('../config/database', () => ({ prisma: {} }));

import { accountingEngineService } from '../services/accounting-engine.service';
import { notaLibroRecibidas } from '../domain/iva-deducible.model';

function dbFalsa() {
  const libroIva: Array<Record<string, unknown>> = [];
  const db = {
    journalEntry: { create: jest.fn(async () => ({ id: 'asiento-1' })) },
    vATBook: { createMany: jest.fn(async ({ data }: { data: Array<Record<string, unknown>> }) => ({ count: libroIva.push(...data) })) },
    retentionBook: { createMany: jest.fn(async ({ data }: { data: unknown[] }) => ({ count: data.length })) },
    legalConfig: { findUnique: jest.fn(async () => null) },
  };
  return { db, libroIva };
}

const gasto = {
  retencionTotal: 0,
  retencionRate: 0,
  fechaEmision: '2027-02-10',
  numeroFactura: 'G-1',
  numeroFacturaProveedor: 'IT-1',
  proveedorId: 'p1',
  proveedorNif: 'IT12345678901',
  proveedorNombre: 'Rossi SpA',
};

describe('FIS-13: filas del libro de recibidas', () => {
  it('compra intracomunitaria con una línea con IVA del proveedor y otra sin él, a tipos distintos: las dos filas', async () => {
    const { db, libroIva } = dbFalsa();
    await accountingEngineService.contabilizarFacturaGasto(
      'c1',
      'g-1',
      {
        ...gasto,
        baseTotal: 1100,
        ivaTotal: 10,
        ivaRate: 10,
        totalFactura: 1110,
        desgloseIva: [
          { tipoIva: 10, base: 100, cuota: 10 },
          { tipoIva: 0, base: 1000, cuota: 0 },
        ],
        autoliquidacion: [{ tipoIva: 21, base: 1000, cuota: 210 }],
        libroAutoliquidacion: { clase: 'INTRACOMUNITARIA', sinAutoliquidar: [{ tipoIva: 10, base: 100, cuota: 10 }] },
      },
      db as never,
    );
    expect(libroIva.map((r) => [r.tipoIva, r.baseImponible, r.cuotaIva, r.tipoOperacion ?? null])).toEqual([
      [10, 100, 10, null],
      [21, 1000, 210, 'AUTOLIQ_INTRACOMUNITARIA'],
    ]);
  });

  it('factura antigua con el mismo tipo con y sin IVA del proveedor: el libro de siempre (no choca con la clave única anterior)', async () => {
    const { db, libroIva } = dbFalsa();
    await accountingEngineService.contabilizarFacturaGasto(
      'c1',
      'g-2',
      {
        ...gasto,
        baseTotal: 1100,
        ivaTotal: 21,
        ivaRate: 21,
        totalFactura: 1121,
        desgloseIva: [{ tipoIva: 21, base: 1100, cuota: 21 }],
        autoliquidacion: [{ tipoIva: 21, base: 1000, cuota: 210 }],
        libroAutoliquidacion: { clase: 'INTRACOMUNITARIA', sinAutoliquidar: [{ tipoIva: 21, base: 100, cuota: 21 }] },
      },
      db as never,
    );
    expect(libroIva.map((r) => [r.tipoIva, r.baseImponible, r.cuotaIva, r.tipoOperacion ?? null])).toEqual([[21, 1100, 21, null]]);
  });

  it('sin libroAutoliquidacion (quien no lo pasa): el libro de siempre', async () => {
    const { db, libroIva } = dbFalsa();
    await accountingEngineService.contabilizarFacturaGasto(
      'c1',
      'g-3',
      { ...gasto, baseTotal: 1000, ivaTotal: 0, ivaRate: 0, totalFactura: 1000, desgloseIva: [{ tipoIva: 0, base: 1000, cuota: 0 }], autoliquidacion: [{ tipoIva: 21, base: 1000, cuota: 210 }] },
      db as never,
    );
    expect(libroIva.map((r) => [r.tipoIva, r.baseImponible, r.cuotaIva, r.tipoOperacion ?? null])).toEqual([[0, 1000, 0, null]]);
  });
});

describe('FIS-13: nota del libro de recibidas', () => {
  it('con todo el autoliquidado en las filas no hay nada que decir', () => {
    expect(notaLibroRecibidas({ autoliquidado: 210, noDeducible: 0, noDeducibleAutoliquidado: 0, autoliquidadoEnFilas: 210 })).toBeNull();
  });

  it('con filas anteriores sin el autoliquidado, avisa de lo que falta', () => {
    expect(notaLibroRecibidas({ autoliquidado: 273, noDeducible: 0, noDeducibleAutoliquidado: 0, autoliquidadoEnFilas: 210 })).toBe(
      'Las cuotas no incluyen 63,00 € de IVA autoliquidado de facturas anotadas en el libro sin él (adquisiciones intracomunitarias e inversión del sujeto pasivo): está en la 477 y en el 303.',
    );
  });

  // La 477 va por fecha del asiento y las filas por fecha de imputación del IVA: si la
  // factura imputa el IVA a otro trimestre, las filas pueden llevar más que la 477.
  it('no da un importe negativo cuando las filas llevan más autoliquidado que la 477 del periodo', () => {
    expect(notaLibroRecibidas({ autoliquidado: 0, noDeducible: 0, noDeducibleAutoliquidado: 0, autoliquidadoEnFilas: 210 })).toBeNull();
    expect(notaLibroRecibidas({ autoliquidado: 63, noDeducible: 0, noDeducibleAutoliquidado: 0, autoliquidadoEnFilas: 210 })).toBeNull();
  });

  it('avisa de la parte no deducible del autoliquidado que llevan las filas', () => {
    expect(notaLibroRecibidas({ autoliquidado: 210, noDeducible: 0, noDeducibleAutoliquidado: 105, autoliquidadoEnFilas: 210 })).toBe(
      'Del IVA autoliquidado, 105,00 € no es deducible: está en la 477 y en el IVA devengado del 303, pero no en la 472 ni en el IVA deducible del 303.',
    );
  });
});
