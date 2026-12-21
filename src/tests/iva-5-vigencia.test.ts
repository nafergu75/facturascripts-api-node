/**
 * FIS-10: el IVA del 5 % solo se aplicó hasta el 31-12-2024. Un alta nueva
 * con devengo de 2025 en adelante no lo admite; las de 2024 y las
 * rectificativas de facturas de 2024 sí. Corregir una factura que ya existe
 * no se bloquea por esto.
 */
import { describe, it, expect } from '@jest/globals';
import { tipoIvaVigente, MENSAJE_IVA_5 } from '../domain/tipos-iva-vigentes';
import { validarFacturaGasto } from '../schemas/factura-gasto.schemas';
import { HttpError } from '../utils/http-errors';

const gasto = (fecha: string, tipoIva = 5, extra: Record<string, unknown> = {}) => ({
  proveedor: { id: 'sup_1' },
  numeroFacturaProveedor: 'F-1',
  fechaEmision: fecha,
  tipoGasto: 'COMPRA',
  lineas: [{ descripcion: 'Aceite', cantidad: 1, precioUnitario: 100, tipoIva }],
  ...extra,
});

function error(cuerpo: unknown, opciones: Parameters<typeof validarFacturaGasto>[1]): { message: string; campo?: string } {
  try {
    validarFacturaGasto(cuerpo, opciones);
  } catch (e) {
    const h = e as HttpError;
    return { message: h.message, campo: (h.details as { campo?: string } | undefined)?.campo };
  }
  throw new Error('No dio error');
}

describe('tipoIvaVigente', () => {
  it('el 5 % vale hasta el 31-12-2024 y los demás tipos siempre', () => {
    expect(tipoIvaVigente(5, '2024-12-31')).toBe(true);
    expect(tipoIvaVigente(5, '2025-01-01')).toBe(false);
    expect(tipoIvaVigente(5, '2026-03-10')).toBe(false);
    for (const t of [0, 4, 10, 21]) expect(tipoIvaVigente(t, '2026-03-10')).toBe(true);
  });
});

describe('facturas de gasto (alta nueva)', () => {
  const alta = { altaNueva: true };

  it('2026 al 5 %: 400 con el campo de la línea', () => {
    expect(error(gasto('2026-03-10'), alta)).toEqual({ message: MENSAJE_IVA_5, campo: 'lineas.0.tipoIva' });
  });

  it('2024 al 5 %: pasa', () => {
    expect(validarFacturaGasto(gasto('2024-06-10'), alta).lineas[0].tipoIva).toBe(5);
  });

  it('abono de 2026 de una factura de 2024 al 5 %: pasa', () => {
    const abono = gasto('2026-03-10', 5, {
      numeroFacturaProveedor: 'A-1',
      lineas: [{ descripcion: 'Devolución', cantidad: 1, precioUnitario: -100, tipoIva: 5 }],
      rectificativa: { tipo: 'I', causa: 'DEVOLUCION', motivo: 'Devolución', originales: [{ numero: 'F-1', fecha: '2024-06-10' }] },
    });
    expect(validarFacturaGasto(abono, alta).lineas[0].tipoIva).toBe(5);
  });

  it('abono de una factura de 2025 al 5 %: 400', () => {
    const abono = gasto('2026-03-10', 5, {
      numeroFacturaProveedor: 'A-2',
      lineas: [{ descripcion: 'Devolución', cantidad: 1, precioUnitario: -100, tipoIva: 5 }],
      rectificativa: { tipo: 'I', causa: 'DEVOLUCION', motivo: 'Devolución', originales: [{ numero: 'F-2', fecha: '2025-02-10' }] },
    });
    expect(error(abono, alta).message).toBe(MENSAJE_IVA_5);
  });

  it('DUA de 2026 al 5 %: 400', () => {
    const dua = {
      importacionDua: true,
      proveedor: { id: 'sup_1' },
      numeroFacturaProveedor: '26ES00281110012345',
      fechaEmision: '2026-02-10',
      tipoGasto: 'COMPRA',
      lineas: [{ baseImportacion: 1000, tipoIva: 5 }],
    };
    expect(error(dua, { ...alta, paisProveedor: 'US', empresaEspanola: true })).toEqual({ message: MENSAJE_IVA_5, campo: 'lineas.0.tipoIva' });
  });

  it('corregir una factura que ya existe (sin altaNueva) no se bloquea', () => {
    expect(validarFacturaGasto(gasto('2026-03-10'), {}).lineas[0].tipoIva).toBe(5);
  });
});
