/**
 * La columna del porcentaje de amortización con formato de porcentaje en Excel llega como
 * 0,025 (2,5 %). Al leerla se redondeaba a céntimos antes de multiplicar: entraba como un 3 %.
 * Sin base de datos.
 */
import { describe, it, expect } from '@jest/globals';
import { clasificarHoja } from '../services/arranque/clasificador';
import { extraerHoja, type Extraccion } from '../services/arranque/extractores';

const CAB = ['Descripción', 'Cuenta', 'Cuenta amortización', 'Fecha alta', 'Coste', 'Amort. acumulada', 'Coeficiente'];
function coeficientes(celdas: unknown[]): Array<number | undefined> {
  const filas = [['Fichas de inmovilizado'], CAB, ...celdas.map((c, i) => [`Nave ${i}`, '2110000000', '2811000000', '01/01/2020', '200.000,00', '', c])];
  const c = clasificarHoja({ fichero: 'inmovilizado.xlsx', hoja: 'Hoja1', filas, formato: 'xlsx' });
  const r = extraerHoja(c.tipo, filas, { cabecera: c.cabecera, longitud: null, formato: 'xlsx' });
  expect(r.error).toBeNull();
  return (r.extraccion as Extract<Extraccion, { tipo: 'INMOVILIZADO' }>).activos.map((a) => a.coeficiente);
}

describe('el porcentaje de amortización del fichero', () => {
  it('en una celda con formato de porcentaje conserva sus decimales', () => {
    expect(coeficientes([0.025, 0.125, 0.3333, 0.004, 0.33334])).toEqual([2.5, 12.5, 33.33, 0.4, 33.334]);
  });

  it('escrito como número o como texto, igual que antes', () => {
    expect(coeficientes([12.5, '12,5 %', '12,5', 0.1, 10, '33,334', '3%', '0,10'])).toEqual([12.5, 12.5, 12.5, 10, 10, 33.334, 3, 10]);
  });

  it('un cero escrito es un 0; una celda vacía o un guion, que no lo trae', () => {
    expect(coeficientes([0, '0,00', '', '-', null])).toEqual([0, 0, undefined, undefined, undefined]);
  });
});
