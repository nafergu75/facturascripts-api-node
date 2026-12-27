/**
 * Bloque 7, tanda E, repaso (B7-E3-R3): un sumas y saldos SIN fila de titulos y con los
 * importes en texto con punto decimal («1200.50») vuelve a reconocerse. Desde B7-E3-01
 * «1200.50» con coma decimal ya no es un importe (NaN), y al deducir las columnas por su
 * contenido solo se probaba con la coma: ninguna columna contaba como de numeros y la
 * hoja pedia el mapeo a mano. Sin base de datos.
 */
import { describe, it, expect } from '@jest/globals';
import { extraerHoja, type Extraccion } from '../services/arranque/extractores';

type SumasSaldos = Extract<Extraccion, { tipo: 'SUMAS_Y_SALDOS' }>;
const sinTitulos = (filas: unknown[][]) => extraerHoja('SUMAS_Y_SALDOS', filas, { cabecera: null });

describe('sumas y saldos sin títulos: columnas deducidas por el contenido (B7-E3-R3)', () => {
  it('debe y haber en texto con punto decimal', () => {
    const r = sinTitulos([
      ['4300000001', 'Cliente Alfa SL', '1200.50', '0.00'],
      ['5720000001', 'Banco', '80.25', '0.00'],
      ['1000000000', 'Capital social', '0.00', '1280.75'],
    ]);
    expect(r.error).toBeNull();
    expect(r.mapeo).toEqual({ cuenta: 0, nombre: 1, debe: 2, haber: 3 });
    expect(r.avisos.join(' ')).toMatch(/no trae títulos/);
    const e = r.extraccion as SumasSaldos;
    expect(e.lectura.separadorDecimal).toBe('.');
    // El lector las devuelve ordenadas por código.
    expect(e.lectura.cuentas.map((c) => [c.codigo, c.saldo])).toEqual([
      ['1000000000', -1280.75],
      ['4300000001', 1200.5],
      ['5720000001', 80.25],
    ]);
  });

  it('una sola columna de saldo en texto con punto decimal', () => {
    const r = sinTitulos([
      ['4300000001', 'Cliente Alfa SL', '1200.50'],
      ['5720000001', 'Banco', '80.25'],
      ['1000000000', 'Capital social', '-1280.75'],
    ]);
    expect(r.error).toBeNull();
    expect(r.mapeo).toEqual({ cuenta: 0, nombre: 1, saldo: 2 });
    expect((r.extraccion as SumasSaldos).lectura.cuentas.map((c) => c.saldo)).toEqual([-1280.75, 1200.5, 80.25]);
  });

  it('con coma decimal y con celdas numéricas sigue reconociéndose igual', () => {
    for (const filas of [
      [
        ['4300000001', 'Cliente Alfa SL', '1.200,50', '0,00'],
        ['5720000001', 'Banco', '0,00', '1.200,50'],
      ],
      [
        ['4300000001', 'Cliente Alfa SL', 1200.5, 0],
        ['5720000001', 'Banco', 0, 1200.5],
      ],
    ]) {
      const r = sinTitulos(filas);
      expect(r.error).toBeNull();
      expect(r.mapeo).toEqual({ cuenta: 0, nombre: 1, debe: 2, haber: 3 });
      expect((r.extraccion as SumasSaldos).lectura.cuentas.map((c) => c.saldo)).toEqual([1200.5, -1200.5]);
    }
  });

  it('una columna que no es de números sigue sin contar: se pide el mapeo', () => {
    const r = sinTitulos([
      ['4300000001', 'Cliente Alfa SL', 'A-1'],
      ['5720000001', 'Banco', 'B-2'],
    ]);
    expect(r.extraccion).toBeNull();
    expect(r.error).toMatchObject({ necesitaMapeo: true });
  });
});
