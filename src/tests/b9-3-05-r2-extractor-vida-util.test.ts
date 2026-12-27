/**
 * B9-3-05-R2: en «Traer la contabilidad», la hoja de inmovilizado que trae la columna
 * «Vida útil» (y no el coeficiente) seguía calculando el coeficiente redondeado al más
 * cercano: 3 años = 33,333 %. La vida útil entera se quedaba céntimos corta (10.000 € a
 * 3 años: 3.333,30 al año, faltan 0,10) y ese resto se dotaba después de acabarla, que es
 * lo que B9-3-05 cerró en el alta a mano. Las dos puertas usan ahora la misma cuenta.
 * Sin base de datos.
 */
import { describe, it, expect } from '@jest/globals';
import { clasificarHoja } from '../services/arranque/clasificador';
import { extraerHoja, type Extraccion } from '../services/arranque/extractores';
import { cuotaDelMes, mesesEntre, type ActivoParaAmortizar } from '../services/arranque/amortizacion';

const CAB = ['Descripción', 'Cuenta', 'Cuenta amortización', 'Fecha alta', 'Coste', 'Amort. acumulada', 'Valor residual', 'Vida útil'];

function coeficientes(bienes: unknown[][]): Array<number | undefined> {
  const filas = [['Fichas de inmovilizado'], CAB, ...bienes];
  const c = clasificarHoja({ fichero: 'inmovilizado.xlsx', hoja: 'Hoja1', filas, formato: 'xlsx' });
  expect(c.tipo).toBe('INMOVILIZADO');
  const r = extraerHoja(c.tipo, filas, { cabecera: c.cabecera, longitud: null, formato: 'xlsx' });
  expect(r.error).toBeNull();
  return (r.extraccion as Extract<Extraccion, { tipo: 'INMOVILIZADO' }>).activos.map((a) => a.coeficiente);
}

const bien = (descripcion: string, vida: unknown) => [descripcion, '2130000000', '2813000000', '01/01/2027', '10.000,00', '', '', vida];

describe('B9-3-05-R2: coeficiente a partir de la vida útil en la carga de la gestoría', () => {
  it('control: una vida útil que divide a 100 da el coeficiente exacto (10 años = 10 %, 4 años = 25 %)', () => {
    expect(coeficientes([bien('Torno', 10), bien('Ordenador', 4)])).toEqual([10, 25]);
  });

  it('3 años entra con 33,334 % (hacia arriba), no con 33,333 %', () => {
    expect(coeficientes([bien('Ordenador', 3)])).toEqual([33.334]);
  });

  it('12 años entra con 8,334 % y 7 años con 14,286 %', () => {
    expect(coeficientes([bien('Nave', 12), bien('Furgoneta', 7)])).toEqual([8.334, 14.286]);
  });

  it('con ese coeficiente los 36 meses suman el coste y el mes 37 no dota nada', () => {
    const [coeficiente] = coeficientes([bien('Ordenador', 3)]);
    const a: ActivoParaAmortizar = { coste: 10000, valorResidual: 0, amortAcumuladaInicial: 0, coeficiente: coeficiente!, fechaInicioAmortizacion: '2027-01-01' };
    let dotado = 0;
    const cuotas = mesesEntre('2027-01', '2030-03').map((p) => {
      const c = cuotaDelMes(a, p, dotado);
      dotado = Math.round((dotado + c) * 100) / 100;
      return c;
    });
    expect(Math.round(cuotas.slice(0, 36).reduce((s, c) => s + c, 0) * 100) / 100).toBe(10000);
    expect(cuotas.slice(36)).toEqual([0, 0, 0]);
  });
});
