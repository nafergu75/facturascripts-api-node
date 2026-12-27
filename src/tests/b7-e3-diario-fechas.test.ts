/**
 * Bloque 7, tanda E (E3-02): un apunte del diario (cuenta e importe) con una fecha que no
 * se entiende no se salta en silencio: va a «filas descartadas» y es un error del fichero.
 * Los titulos, los totales y los encabezados de un mayor siguen sin contar. Sin base de datos.
 */
import { describe, it, expect } from '@jest/globals';
import { leerDiarioDeFilas } from '../services/puestaEnMarcha/lectorContable';

const CAB = ['Asiento', 'Fecha', 'Cuenta', 'Concepto', 'Debe', 'Haber'];
const BIEN: Array<Array<string | number>> = [
  [1, '05/12/2026', '628', 'Luz', 80.5, ''],
  [1, '05/12/2026', '572', 'Luz', '', 80.5],
];

describe('diario: apuntes con la fecha ilegible (B7-E3-02)', () => {
  it.each(['12/20/2026', '31/02/2026', '20 de diciembre de 2026', '20261220', 'ayer'])('«%s» en un apunte: fila descartada con motivo y error del fichero', (fecha) => {
    const lectura = leerDiarioDeFilas([CAB, ...BIEN, [2, fecha, '430', 'Factura', 1210, ''], [2, fecha, '700', 'Factura', '', 1210]]);
    expect(lectura.apuntes).toHaveLength(2);
    expect(lectura.filasDescartadas).toEqual([
      { fila: 4, motivo: `Fecha ilegible: «${fecha}»` },
      { fila: 5, motivo: `Fecha ilegible: «${fecha}»` },
    ]);
    expect(lectura.errores).toHaveLength(1);
    expect(lectura.errores?.[0]).toMatch(/^Hay 2 apuntes con una fecha que no se entiende \(el primero, fila 4: «/);
  });

  it('un numero de serie de Excel fuera de rango en la fecha tambien se dice', () => {
    const lectura = leerDiarioDeFilas([CAB, ...BIEN, [2, 20261220, '430', 'Factura', 1210, ''], [2, 20261220, '700', 'Factura', '', 1210]]);
    expect(lectura.errores?.[0]).toMatch(/Hay 2 apuntes con una fecha que no se entiende/);
  });

  it('titulos repetidos, totales, «suma y sigue», filas sin fecha y filas sin importe no son apuntes: ni error ni descarte', () => {
    const lectura = leerDiarioDeFilas([
      ['Libro diario'],
      CAB,
      ...BIEN,
      CAB,
      ['', 'Suma y sigue', '', '', 80.5, 80.5],
      ['', 'Total', '628', '', 80.5, 80.5],
      ['', 'TOTALES', '', '', 80.5, 80.5],
      ['', '', '628', 'Total diciembre', 80.5, 80.5],
      ['', 'Página 2', '', '', '', ''],
      ['', 'pendiente', '628', 'Sin importe', '', ''],
      ['', 'Observaciones', 'texto', 'Sin cuenta', 10, ''],
      [2, '06/12/2026', '629', 'Varios', 10, ''],
      [2, '06/12/2026', '572', 'Varios', '', 10],
    ]);
    expect(lectura.apuntes).toHaveLength(4);
    expect(lectura.errores).toEqual([]);
    expect(lectura.filasDescartadas).toEqual([]);
  });

  const CAB_MAYOR = ['Fecha', 'Asiento', 'Concepto', 'Debe', 'Haber'];
  it('listado de mayor (sin columna de cuenta): los encabezados y totales de cuenta no cuentan; una fecha mal escrita, si', () => {
    const filas = (fechaMala: string): unknown[][] => [
      CAB_MAYOR,
      ['Cuenta: 43000001 Cliente Muñoz', '', '', '', ''],
      ['Saldo anterior', '', '', 100, ''],
      ['05/12/2026', 1, 'Factura', 1210, ''],
      [fechaMala, 2, 'Cobro', '', 1210],
      ['Total 43000001', '', '', 1310, 1210],
      ['Cuenta: 57200001 Banco', '', '', 500, ''],
      ['05/12/2026', 2, 'Cobro', 1210, ''],
      ['Total cuenta 57200001', '', '', 1210, 0],
    ];
    const bien = leerDiarioDeFilas(filas('06/12/2026'));
    expect(bien.mayorPorCuenta).toBe(true);
    expect(bien.apuntes).toHaveLength(3);
    expect(bien.errores).toEqual([]);
    expect(bien.filasDescartadas).toEqual([]);

    const mal = leerDiarioDeFilas(filas('12/20/2026'));
    expect(mal.apuntes).toHaveLength(2);
    expect(mal.filasDescartadas).toEqual([{ fila: 5, motivo: 'Fecha ilegible: «12/20/2026»' }]);
    expect(mal.errores?.[0]).toMatch(/^Hay 1 apunte con una fecha que no se entiende \(fila 5: «12\/20\/2026»\)/);
  });
});
