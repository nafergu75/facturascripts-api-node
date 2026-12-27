/**
 * Bloque 7, tanda E, repaso (B7-E3-R1): el % de IRPF de una celda numerica de Excel no
 * pasa por texto. En un fichero con coma decimal, una celda numerica 0.15 (formato
 * porcentaje) o 15.5 se leia como el texto «0.15» / «15.5» con la coma como separador:
 * importe ambiguo -> NaN -> null, sin aviso. Sin base de datos.
 */
import { describe, it, expect } from '@jest/globals';
import { leerNominasDeFilas } from '../services/nominas/lector';

const CAB = ['Trabajador', 'NIF', 'Mes', 'Total devengado', 'SS trabajador', 'IRPF', 'Líquido a percibir', 'SS empresa', '% IRPF'];
const NIFS = ['00000001R', '00000002W', '00000003A', '00000004G'];

/** Una nomina por cada valor de la columna «% IRPF»; los importes, como texto con coma. */
function leerConComa(pcts: unknown[]) {
  return leerNominasDeFilas([CAB, ...pcts.map((p, i) => [`Persona ${i + 1}`, NIFS[i], '06/2026', '1.800,00', '114,30', '270,00', '1.415,70', '540,00', p])]);
}

describe('% de IRPF de las nóminas (B7-E3-R1)', () => {
  it('la columna «% IRPF» se reconoce y el fichero es de coma decimal', () => {
    const l = leerConComa([15]);
    expect(l.mapeo.porcentajeIrpf).toBe(8);
    expect(l.separadorDecimal).toBe(',');
    expect(l.filas[0].porcentajeIrpf).toBe(15);
  });

  it('celda numérica en un fichero con coma decimal: 0.15 (formato porcentaje) es 15 y 15.5 es 15,5', () => {
    const l = leerConComa([0.15, 15.5, 0.155, 2]);
    expect(l.separadorDecimal).toBe(',');
    expect(l.filas.map((f) => f.porcentajeIrpf)).toEqual([15, 15.5, 15.5, 2]);
    for (const f of l.filas) expect(f.errores).toEqual([]);
  });

  it('lo mismo con todos los importes numéricos (Excel de verdad) y la coma indicada a mano', () => {
    const l = leerNominasDeFilas(
      [CAB, ['Lucía', NIFS[0], '06/2026', 1800, 114.3, 270, 1415.7, 540, 0.15], ['Begoña', NIFS[1], '06/2026', 1800, 114.3, 270, 1415.7, 540, 15.5]],
      { separadorDecimal: ',' },
    );
    expect(l.filas.map((f) => f.porcentajeIrpf)).toEqual([15, 15.5]);
  });

  it('el texto sigue leyéndose igual: «15,5», «15,5 %», «15 %» y «15»', () => {
    const l = leerConComa(['15,5', '15,5 %', '15 %', '15']);
    expect(l.filas.map((f) => f.porcentajeIrpf)).toEqual([15.5, 15.5, 15, 15]);
  });

  it('celda vacía: sin porcentaje', () => {
    expect(leerConComa(['', null]).filas.map((f) => f.porcentajeIrpf)).toEqual([null, null]);
  });
});
