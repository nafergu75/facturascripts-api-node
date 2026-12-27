/**
 * Bloque 7, tanda E (E3-01): importes en texto de los ficheros de la gestoria (nominas,
 * diario, balance). El separador decimal se decide por fichero; un importe escrito con el
 * otro separador es un error, nunca una cifra multiplicada por 100. Sin base de datos.
 */
import { describe, it, expect } from '@jest/globals';
import { detectarSeparadorDecimal, falloDeImporte, leerDiarioDeFilas, parsearImporte } from '../services/puestaEnMarcha/lectorContable';
import { leerNominasDeFilas } from '../services/nominas/lector';

describe('importes en texto: el otro separador solo vale como separador de miles (B7-E3-01)', () => {
  it.each([
    ['1.234,56', ',', 1234.56],
    ['1234,5', ',', 1234.5],
    ['1.234', ',', 1234],
    ['1.234.567,89', ',', 1234567.89],
    ['-1.234,56', ',', -1234.56],
    ['(1.234,56)', ',', -1234.56],
    ['1.234,56 €', ',', 1234.56],
    ['1.234,56 H', ',', -1234.56],
    ['1 234,56', ',', 1234.56],
    [',5', ',', 0.5],
    ['1,234.56', '.', 1234.56],
    ['1234.5', '.', 1234.5],
    ['1,234', '.', 1234],
    ['1,234,567.89', '.', 1234567.89],
    ['1200', ',', 1200],
    ['', ',', 0],
  ] as Array<[string, ',' | '.', number]>)('«%s» con decimal «%s» es %d', (celda, decimal, esperado) => {
    expect(parsearImporte(celda, decimal)).toBe(esperado);
    expect(falloDeImporte(celda, decimal)).toBeNull();
  });

  it.each([
    ['1200.00', ','],
    ['1200.5', ','],
    ['0.50', ','],
    ['1,234.56', ','],
    ['12.34', ','],
    ['1200,00', '.'],
    ['1.234,56', '.'],
    ['12,34', '.'],
  ] as Array<[string, ',' | '.']>)('«%s» con decimal «%s» no se convierte: es un importe ambiguo', (celda, decimal) => {
    expect(parsearImporte(celda, decimal)).toBeNaN();
    expect(falloDeImporte(celda, decimal)).toMatchObject({ tipo: 'ambiguo', texto: expect.stringContaining(`importe ambiguo: «${celda}»`) });
  });

  it('lo que no es un importe con ningun separador es ilegible, no ambiguo', () => {
    for (const celda of ['mil', '1.2.3,4,5', '12.34.56']) {
      expect(parsearImporte(celda, ',')).toBeNaN();
      expect(falloDeImporte(celda, ',')?.tipo).toBe('ilegible');
    }
  });

  it('un fichero coherente sigue decidiendo su separador como antes', () => {
    expect(detectarSeparadorDecimal(['1.234,56', '12,30'])).toBe(',');
    expect(detectarSeparadorDecimal(['1,234.56', '12.30'])).toBe('.');
    expect(detectarSeparadorDecimal(['1234.5', '80.50'])).toBe('.');
    expect(detectarSeparadorDecimal(['1.234', '2.500'])).toBe(',');
    expect(detectarSeparadorDecimal([1200, 80.5])).toBe(',');
  });

  const CAB = ['Asiento', 'Fecha', 'Cuenta', 'Concepto', 'Debe', 'Haber'];
  it('diario con un asiento en «1210.00» y el resto con coma: error del fichero, y ese asiento no entra por 121.000', () => {
    const lectura = leerDiarioDeFilas([
      CAB,
      [1, '05/12/2026', '628', 'Luz', '80,50', ''],
      [1, '05/12/2026', '572', 'Luz', '', '80,50'],
      [2, '12/12/2026', '430', 'Factura', '1210.00', ''],
      [2, '12/12/2026', '700', 'Factura', '', '1210.00'],
      [3, '20/12/2026', '629', 'Varios', '605,00', ''],
      [3, '20/12/2026', '572', 'Varios', '', '605,00'],
    ]);
    expect(lectura.separadorDecimal).toBe(',');
    expect(lectura.apuntes.map((a) => a.debe + a.haber)).toEqual([80.5, 80.5, 605, 605]);
    expect(lectura.errores).toHaveLength(1);
    expect(lectura.errores?.[0]).toMatch(/Hay 2 filas con el importe escrito con otro separador decimal.*fila 4: importe ambiguo: «1210\.00» lleva el punto/);
    expect(lectura.filasDescartadas.map((d) => d.fila)).toEqual([4, 5]);
  });

  it('diario coherente (todo con coma o todo con punto): sin errores', () => {
    for (const fmt of [(n: number) => n.toFixed(2).replace('.', ','), (n: number) => n.toFixed(2)]) {
      const lectura = leerDiarioDeFilas([CAB, [1, '05/12/2026', '628', 'Luz', fmt(1210), ''], [1, '05/12/2026', '572', 'Luz', '', fmt(1210)]]);
      expect(lectura.errores).toEqual([]);
      expect(lectura.apuntes.map((a) => a.debe + a.haber)).toEqual([1210, 1210]);
    }
  });

  it('nominas con una fila en «1200.00» y el resto con coma: la fila lleva el error y sus importes no se multiplican', () => {
    const lectura = leerNominasDeFilas([
      ['Trabajador', 'NIF', 'Mes', 'Total devengado', 'SS trabajador', 'IRPF', 'Líquido a percibir', 'SS empresa'],
      ['Lucía', '00000001R', '06/2026', '1.800,00', '114,30', '270,00', '1.415,70', '540,00'],
      ['Begoña', '00000002W', '06/2026', '1200.00', '76.20', '60.00', '1063.80', '360.00'],
    ]);
    expect(lectura.filas[0].errores).toEqual([]);
    expect(lectura.filas[0].brutoDinerario).toBe(1800);
    expect(lectura.filas[1].brutoDinerario).toBe(0);
    expect(lectura.filas[1].errores.join(' ')).toMatch(/Importe ambiguo: «1200\.00» lleva el punto como separador decimal y el resto del fichero usa la coma \(Bruto/);
  });
  it('B7-E3-06: por encima del tope (99.999.999.999,99) no es un importe: «demasiado grande», en numero o en texto', () => {
    expect(parsearImporte(99999999999.99)).toBe(99999999999.99);
    expect(parsearImporte('99.999.999.999,99')).toBe(99999999999.99);
    expect(parsearImporte(-99999999999.99)).toBe(-99999999999.99);
    for (const celda of [1e15, 100000000000, -100000000000, '100.000.000.000,00', '1000000000000000']) {
      expect(parsearImporte(celda)).toBeNaN();
      expect(falloDeImporte(celda, ',')).toMatchObject({ tipo: 'grande', texto: expect.stringContaining('es demasiado grande (el máximo es 99.999.999.999,99 €)') });
    }
  });
});
