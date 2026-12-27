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

  // B8-IMP-01-R1: la revisión vio que, tras el primer arreglo, estos encabezados dejaban de
  // reconocerse y los apuntes siguientes se cargaban a la cuenta anterior, sin error.
  const trasBanco = (encabezado: unknown[], cabecera: unknown[] = CAB_MAYOR) =>
    leerDiarioDeFilas([
      cabecera,
      ['Cuenta: 57200001 Banco', '', '', '', ''],
      ['05/12/2026', 1, 'Cobro', 1210, ''],
      encabezado,
      ['06/12/2026', 2, 'Factura', 1210, ''],
    ]);

  it.each([
    ['«Código»', ['Código', '43000001', 'Cliente SL']],
    ['«Nº cuenta»', ['Nº cuenta', '43000001', 'Cliente SL']],
    ['«Cód. cuenta:» con el código como número', ['Cód. cuenta:', 43000001, 'Cliente SL']],
    ['«Subcta.»', ['Subcta.', '43000001', 'Cliente SL']],
    ['«Mayor de la cuenta»', ['Mayor de la cuenta', '43000001', 'Cliente SL']],
    ['el nombre de la empresa delante de «Cuenta»', ['Empresa SL', 'Cuenta', '43000001', 'Cliente SL']],
    ['el nombre delante del código', ['Cliente SL', '43000001']],
  ])('encabezado con %s: los apuntes siguientes van a esa cuenta', (_caso, encabezado) => {
    const lectura = trasBanco(encabezado as unknown[]);
    expect(lectura.apuntes.map((a) => a.cuenta)).toEqual(['57200001', '43000001']);
    expect(lectura.errores).toEqual([]);
    expect(lectura.filasDescartadas).toEqual([]);
  });

  it('«Página | 2 | | 43000001 | Cliente SL» con el código fuera de las columnas de importe', () => {
    const lectura = leerDiarioDeFilas([
      ['Fecha', 'Asiento', 'Documento', 'Concepto', 'Debe', 'Haber'],
      ['Cuenta: 57200001 Banco', '', '', '', '', ''],
      ['05/12/2026', 1, 'F-1', 'Cobro', 1210, ''],
      ['Página', '2', '', '43000001', 'Cliente SL'],
      ['06/12/2026', 2, 'F-2', 'Factura', 1210, ''],
    ]);
    expect(lectura.apuntes.map((a) => a.cuenta)).toEqual(['57200001', '43000001']);
  });

  it('un rótulo de código vale también para una cuenta corta («Código | 4300»)', () => {
    const lectura = trasBanco(['Código', '4300', 'Clientes']);
    expect(lectura.apuntes.map((a) => a.cuenta)).toEqual(['57200001', '4300']);
  });

  it('un saldo o un total de seis cifras sin separadores no es una cuenta', () => {
    const lectura = leerDiarioDeFilas([
      [...CAB_MAYOR, 'Saldo'],
      ['Cuenta: 43000001 Cliente Muñoz', '', '', '', '', ''],
      ['Saldo anterior', '', '', '', '', '100000'],
      ['', '', 'Saldo anterior', '', '', 100000],
      ['05/12/2026', 1, 'Factura', 1210, '', 101210],
      ['Suma y sigue', '', '', 101210, '', '101210'],
      ['', 7, 'Suma y sigue', '', '', 101210],
      ['', '', 'Arrastre', '', '', '101210'],
      ['', '', 'Arrastre', 101210, '', ''],
      ['Arrastre', 101210, '', 101210, '', ''],
      ['06/12/2026', 2, 'Cobro', '', 1210, 100000],
      ['Total 43000001', '', '', 101210, 1210, '100000'],
      ['', '', 'Total', 101210, 1210, 100000],
      ['07/12/2026', 3, 'Factura', 500, '', 100500],
    ]);
    expect(lectura.apuntes.map((a) => a.cuenta)).toEqual(['43000001', '43000001', '43000001']);
  });

  it('una celda en columna de importe nunca es código, aunque tenga seis cifras', () => {
    const lectura = trasBanco(['Regularización', '', '', 430000, '']);
    expect(lectura.apuntes.map((a) => a.cuenta)).toEqual(['57200001', '57200001']);
  });

  it('un apunte con la fecha ilegible y un número de asiento largo no pasa a ser la cuenta', () => {
    const lectura = trasBanco(['12/20/2026', 2026000123, 'Factura', 300, '']);
    expect(lectura.apuntes.map((a) => a.cuenta)).toEqual(['57200001', '57200001']);
    expect(lectura.errores).toHaveLength(1);
  });

  it('siguen valiendo «Cuenta contable:», «Cta.» y el encabezado tras otro texto', () => {
    for (const encabezado of [['Cuenta contable:', '43000001', 'Cliente SL'], ['Cta.', '43000001'], ['Periodo 2026', 'Cuenta: 43000001 Cliente SL']]) {
      expect(trasBanco(encabezado).apuntes.map((a) => a.cuenta)).toEqual(['57200001', '43000001']);
    }
  });
});
