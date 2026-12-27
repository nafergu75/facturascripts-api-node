/**
 * B8-IMP-11: un importe que no es un número («mil», «abc») en el diario o en el balance es
 * un error del fichero, como el ambiguo y el demasiado grande. Antes la fila iba solo a
 * «filas descartadas»: un asiento con todas sus líneas ilegibles desaparecía sin error y una
 * cuenta del balance se perdía. Un guion suelto es una celda vacía (0). Sin base de datos.
 */
import { describe, it, expect } from '@jest/globals';
import { leerBalanceDeFilas, leerDiarioDeFilas } from '../services/puestaEnMarcha/lectorContable';

const CAB = ['Asiento', 'Fecha', 'Cuenta', 'Concepto', 'Debe', 'Haber'];

describe('importe ilegible: error del fichero (B8-IMP-11)', () => {
  it('diario: un asiento con sus dos líneas en «mil» no desaparece en silencio', () => {
    const lectura = leerDiarioDeFilas([
      CAB,
      [1, '05/12/2026', '628', 'Luz', '80,50', ''],
      [1, '05/12/2026', '572', 'Luz', '', '80,50'],
      [2, '12/12/2026', '430', 'Factura', 'mil', ''],
      [2, '12/12/2026', '700', 'Factura', '', 'mil'],
    ]);
    expect(lectura.apuntes).toHaveLength(2);
    expect(lectura.filasDescartadas.map((d) => d.fila)).toEqual([4, 5]);
    expect(lectura.errores).toHaveLength(1);
    expect(lectura.errores?.[0]).toMatch(/^Hay 2 filas con un importe que no se entiende \(la primera, fila 4: «mil» no es un importe\)/);
  });

  it('balance: una cuenta con el saldo «abc» no se pierde en silencio', () => {
    const lectura = leerBalanceDeFilas([
      ['Cuenta', 'Descripción', 'Debe', 'Haber'],
      ['4300000001', 'Cliente Alfa SL', '1.500,00', '0,00'],
      ['5720000001', 'Banco', 'abc', '0,00'],
      ['1000000000', 'Capital', '0,00', '1.500,00'],
    ]);
    expect(lectura.cuentas.map((c) => c.codigo)).toEqual(['1000000000', '4300000001']);
    expect(lectura.errores).toHaveLength(1);
    expect(lectura.errores?.[0]).toMatch(/^Hay 1 fila con un importe que no se entiende \(fila 3: «abc» no es un importe\)/);
  });

  it('un guion en el lado vacío es 0: ni error ni fila descartada', () => {
    const diario = leerDiarioDeFilas([CAB, [1, '05/12/2026', '628', 'Luz', '80,50', '-'], [1, '05/12/2026', '572', 'Luz', '-', '80,50']]);
    expect(diario.errores).toEqual([]);
    expect(diario.filasDescartadas).toEqual([]);
    expect(diario.apuntes.map((a) => [a.debe, a.haber])).toEqual([
      [80.5, 0],
      [0, 80.5],
    ]);

    const balance = leerBalanceDeFilas([
      ['Cuenta', 'Descripción', 'Debe', 'Haber'],
      ['4300000001', 'Cliente Alfa SL', '1.500,00', '-'],
      ['1000000000', 'Capital', '–', '1.500,00'],
    ]);
    expect(balance.errores).toEqual([]);
    expect(balance.filasDescartadas).toEqual([]);
    expect(balance.cuentas.map((c) => [c.codigo, c.saldo])).toEqual([
      ['1000000000', -1500],
      ['4300000001', 1500],
    ]);
  });

  // B8-IMP-11-R1: el cero del formato «Contabilidad» de Excel sale en el CSV como « -   € ».
  it.each(['- €', ' -   € ', '-   €', '– EUR', '- euros'])('el guion con el símbolo de moneda («%s») también es 0', (cero) => {
    const diario = leerDiarioDeFilas([CAB, [1, '05/12/2026', '628', 'Luz', '80,50', cero], [1, '05/12/2026', '572', 'Luz', cero, '80,50']]);
    expect(diario.errores).toEqual([]);
    expect(diario.filasDescartadas).toEqual([]);
    expect(diario.apuntes.map((a) => [a.debe, a.haber])).toEqual([
      [80.5, 0],
      [0, 80.5],
    ]);

    const balance = leerBalanceDeFilas([
      ['Cuenta', 'Descripción', 'Debe', 'Haber'],
      ['4300000001', 'Cliente Alfa SL', '1.500,00', cero],
      ['1000000000', 'Capital', cero, '1.500,00'],
    ]);
    expect(balance.errores).toEqual([]);
    expect(balance.filasDescartadas).toEqual([]);
    expect(balance.cuentas.map((c) => [c.codigo, c.saldo])).toEqual([
      ['1000000000', -1500],
      ['4300000001', 1500],
    ]);
  });

  it('un negativo con el símbolo de moneda no es un guion: se lee con su signo', () => {
    const diario = leerDiarioDeFilas([CAB, [1, '05/12/2026', '628', 'Abono luz', '-80,50 €', ''], [1, '05/12/2026', '572', 'Abono luz', '', '- 80,50 €']]);
    expect(diario.errores).toEqual([]);
    expect(diario.apuntes.map((a) => [a.debe, a.haber])).toEqual([
      [0, 80.5],
      [80.5, 0],
    ]);
  });
});
