/**
 * MC-01: forma del asiento manual (sin base de datos): fecha, concepto, líneas,
 * importes con dos decimales exactos, cuadre en céntimos y conceptos del cierre.
 */
import { describe, it, expect } from '@jest/globals';
import { conceptoReservado, validarAsientoManual } from '../domain/asiento-manual.model';
import { HttpError } from '../utils/http-errors';

const L = (cuenta: string, debe: unknown, haber: unknown, concepto?: unknown) => ({ cuenta, debe, haber, ...(concepto !== undefined ? { concepto } : {}) });
const datos = (lineas: unknown[], extra: Record<string, unknown> = {}) => ({ fecha: '2027-03-31', descripcion: 'Ajuste', lineas, ...extra });

function campo(d: unknown): string | undefined {
  try {
    validarAsientoManual(d);
  } catch (e) {
    expect((e as HttpError).statusCode).toBe(400);
    return ((e as HttpError).details as { campo?: string } | undefined)?.campo ?? '(sin campo)';
  }
  throw new Error('No dio error');
}

describe('validarAsientoManual', () => {
  it('devuelve el concepto y las cuentas recortados y los importes tal cual', () => {
    const v = validarAsientoManual(datos([L(' 600 ', 0.1, 0, '  Compra  '), L('600', 0.2, 0), L('572', 0, 0.3, '')], { descripcion: '  Ajuste de marzo ' }));
    expect(v).toEqual({
      fecha: '2027-03-31',
      descripcion: 'Ajuste de marzo',
      lineas: [
        { cuenta: '600', debe: 0.1, haber: 0, concepto: 'Compra' },
        { cuenta: '600', debe: 0.2, haber: 0, concepto: null },
        { cuenta: '572', debe: 0, haber: 0.3, concepto: null },
      ],
    });
  });

  it('importes: dos decimales exactos y como mucho 999.999.999,99', () => {
    expect(() => validarAsientoManual(datos([L('600', 999999999.99, 0), L('572', 0, 999999999.99)]))).not.toThrow();
    expect(() => validarAsientoManual(datos([L('600', 1234567.89, 0), L('572', 0, 1234567.89)]))).not.toThrow();
    expect(() => validarAsientoManual(datos([L('600', 0.07, 0), L('572', 0, 0.07)]))).not.toThrow();
    expect(campo(datos([L('600', 1000000000, 0), L('572', 0, 1000000000)]))).toBe('lineas.0.debe');
    expect(campo(datos([L('600', 10.005, 0), L('572', 0, 10.005)]))).toBe('lineas.0.debe');
    expect(campo(datos([L('600', -10, 0), L('572', 0, -10)]))).toBe('lineas.0.debe');
    expect(campo(datos([L('600', '100', 0), L('572', 0, 100)]))).toBe('lineas.0.debe');
  });

  it('líneas: al menos dos, como mucho 200, y cada una con importe en una sola columna', () => {
    expect(campo(datos([L('600', 10, 0)]))).toBe('lineas');
    expect(campo(datos(Array.from({ length: 201 }, (_, i) => (i % 2 ? L('572', 0, 1) : L('600', 1, 0)))))).toBe('lineas');
    expect(campo(datos([L('600', 50, 50), L('572', 0, 0)]))).toBe('lineas.0.haber');
    expect(campo(datos([L('600', 0, 0), L('572', 0, 0)]))).toBe('lineas.0.debe');
    expect(campo(datos([L('57', 1, 0), L('572', 0, 1)]))).toBe('lineas.0.cuenta');
    expect(campo(datos([L('', 1, 0), L('572', 0, 1)]))).toBe('lineas.0.cuenta');
  });

  it('fecha y concepto', () => {
    expect(campo({ descripcion: 'x', lineas: [L('600', 1, 0), L('572', 0, 1)] })).toBe('fecha');
    expect(campo(datos([L('600', 1, 0), L('572', 0, 1)], { fecha: '2027-02-30' }))).toBe('fecha');
    expect(campo(datos([L('600', 1, 0), L('572', 0, 1)], { fecha: '0001-01-01' }))).toBe('fecha');
    expect(campo(datos([L('600', 1, 0), L('572', 0, 1)], { descripcion: '   ' }))).toBe('descripcion');
    expect(campo(datos([L('600', 1, 0), L('572', 0, 1)], { descripcion: 'x'.repeat(191) }))).toBe('descripcion');
    expect(campo(null)).toBe('fecha');
  });

  it('descuadre: 400 con el motivo y la diferencia', () => {
    try {
      validarAsientoManual(datos([L('600', 100, 0), L('572', 0, 99.99)]));
      throw new Error('No dio error');
    } catch (e) {
      expect((e as HttpError).message).toMatch(/no cuadra: Debe 100,00 y Haber 99,99 \(diferencia 0,01\)/);
      expect((e as HttpError).details).toMatchObject({ motivo: 'descuadre', debe: 100, haber: 99.99 });
    }
  });
});

describe('conceptoReservado', () => {
  it('reconoce los conceptos del cierre sin mayúsculas ni tildes, solo al principio', () => {
    for (const d of ['Cierre ejercicio 2027', 'APERTURA EJERCICIO 2028', 'Regularización ejercicio 2027', 'regularizacion ejercicio 2027', '  cierre contable 2027', 'Cíerre ejercicio 2027']) {
      expect(conceptoReservado(d)).toBe(true);
    }
    expect(conceptoReservado('Anulación Cierre ejercicio 2027 (AJUSTE-00003)')).toBe(false);
    expect(conceptoReservado('Ajuste previo al cierre ejercicio 2027')).toBe(false);
  });
});
