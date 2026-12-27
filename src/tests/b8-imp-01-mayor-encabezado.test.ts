/**
 * B8-IMP-01: en un listado de mayor (sin columna de cuenta), las filas «Saldo anterior … 100»
 * o «Total 43000001 | 1310 | 1210» no son encabezados de cuenta: sus importes no pueden pasar
 * a ser la cuenta de los apuntes siguientes. Sin base de datos.
 */
import { describe, it, expect } from '@jest/globals';
import { leerDiarioDeFilas } from '../services/puestaEnMarcha/lectorContable';

const CAB_MAYOR = ['Fecha', 'Asiento', 'Concepto', 'Debe', 'Haber'];

describe('mayor por cuenta: que es encabezado de cuenta y que no (B8-IMP-01)', () => {
  it('«Saldo anterior» con importe y «Total …» con importes no cambian la cuenta', () => {
    const lectura = leerDiarioDeFilas([
      CAB_MAYOR,
      ['Cuenta: 43000001 Cliente Muñoz', '', '', '', ''],
      ['Saldo anterior', '', '', 100, ''],
      ['05/12/2026', 1, 'Factura', 1210, ''],
      ['06/12/2026', 2, 'Cobro', '', 1210],
      ['Total 43000001', '', '', 1310, 1210],
      ['Cuenta: 57200001 Banco', '', '', 500, ''],
      ['05/12/2026', 2, 'Cobro', 1210, ''],
      ['Total cuenta 57200001', '', '', 1210, 0],
    ]);
    expect(lectura.apuntes.map((a) => a.cuenta)).toEqual(['43000001', '43000001', '57200001']);
    expect(lectura.apuntes.map((a) => a.nombre)).toEqual(['Cliente Muñoz', 'Cliente Muñoz', 'Banco']);
    expect(lectura.errores).toEqual([]);
  });

  it('un saldo «1.000» en texto, en una columna de saldo sin mapear, tampoco es una cuenta', () => {
    const lectura = leerDiarioDeFilas([
      [...CAB_MAYOR, 'Saldo'],
      ['Cuenta: 43000001 Cliente Muñoz', '', '', '', '', ''],
      ['Saldo anterior', '', '', '', '', '1.000'],
      ['', '', 'Arrastre', '', '', '1.000'],
      ['05/12/2026', 1, 'Factura', '1.210,00', '', '2.210,00'],
      ['Total 43000001', '', '', '1.210', '', '2.210'],
      ['06/12/2026', 2, 'Cobro', '', '1.210,00', '1.000,00'],
    ]);
    expect(lectura.apuntes.map((a) => a.cuenta)).toEqual(['43000001', '43000001']);
  });

  it('un codigo suelto en la primera celda, con el nombre en la siguiente, sigue siendo encabezado', () => {
    const lectura = leerDiarioDeFilas([
      CAB_MAYOR,
      ['43000001', 'Cliente Muñoz', '', '', ''],
      ['05/12/2026', 1, 'Factura', 1210, ''],
      [57200001, 'Banco', '', '', ''],
      ['05/12/2026', 1, 'Factura', '', 1210],
    ]);
    expect(lectura.apuntes.map((a) => a.cuenta)).toEqual(['43000001', '57200001']);
  });

  it('«Cuenta» en una celda y el codigo en la siguiente tambien es encabezado', () => {
    const lectura = leerDiarioDeFilas([
      CAB_MAYOR,
      ['Cuenta', '43000001', 'Cliente Muñoz', '', ''],
      ['05/12/2026', 1, 'Factura', 1210, ''],
    ]);
    expect(lectura.apuntes.map((a) => a.cuenta)).toEqual(['43000001']);
  });
});
