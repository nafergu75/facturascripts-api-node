/**
 * B8-IMP-12: un % de IRPF escrito en texto que no se entiende con el separador del fichero
 * («15.5» en un fichero de coma, «quince») se quedaba vacío sin decir nada. Ahora la fila
 * lleva un aviso. No afecta a los importes ni impide importar. Sin base de datos.
 */
import { describe, it, expect } from '@jest/globals';
import { leerNominasDeFilas } from '../services/nominas/lector';

const CAB = ['Trabajador', 'NIF', 'Mes', 'Total devengado', 'SS trabajador', 'IRPF', 'Líquido a percibir', 'SS empresa', '% IRPF'];
const NIFS = ['00000001R', '00000002W', '00000003A', '00000004G'];

function leerConComa(pcts: unknown[]) {
  return leerNominasDeFilas([CAB, ...pcts.map((p, i) => [`Persona ${i + 1}`, NIFS[i], '06/2026', '1.800,00', '114,30', '270,00', '1.415,70', '540,00', p])]);
}

describe('% de IRPF en texto que no se entiende (B8-IMP-12)', () => {
  it('«15.5» y «quince» en un fichero de coma: sin porcentaje, con aviso y sin error', () => {
    const l = leerConComa(['15.5', 'quince %']);
    expect(l.separadorDecimal).toBe(',');
    expect(l.filas.map((f) => f.porcentajeIrpf)).toEqual([null, null]);
    expect(l.filas[0].avisos).toContain('No entiendo el % de IRPF «15.5»: no se guardará.');
    expect(l.filas[1].avisos).toContain('No entiendo el % de IRPF «quince %»: no se guardará.');
    for (const f of l.filas) expect(f.errores).toEqual([]);
  });

  it('lo que se entiende, o la celda vacía, no lleva ese aviso', () => {
    const l = leerConComa(['15,5', '15 %', 15.5, '']);
    expect(l.filas.map((f) => f.porcentajeIrpf)).toEqual([15.5, 15, 15.5, null]);
    for (const f of l.filas) expect(f.avisos.join(' ')).not.toMatch(/No entiendo el % de IRPF/);
  });
});
