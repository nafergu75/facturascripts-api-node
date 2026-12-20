/**
 * MC-05: cadenaOficial dice que subgrupo y cuenta del cuadro oficial del PGC
 * faltan en un plan para colgar una subcuenta. Sin base de datos.
 */
import { describe, it, expect } from '@jest/globals';
import { cadenaOficial } from '../domain/pgc-oficial';

const en = (...codigos: string[]) => (c: string) => codigos.includes(c);

describe('cadenaOficial', () => {
  it('falta solo la cuenta de 3 digitos', () => {
    expect(cadenaOficial('2817', en('2', '28'))).toEqual([{ codigo: '281', nombre: 'Amortización acumulada del inmovilizado material', padre: '28', naturaleza: 'ACTIVO' }]);
    expect(cadenaOficial('217', en('2', '21'))).toMatchObject([{ codigo: '217', padre: '21' }]);
  });

  it('faltan el subgrupo y la cuenta: van en orden', () => {
    expect(cadenaOficial('2600000001', en('2'))).toMatchObject([
      { codigo: '26', padre: '2' },
      { codigo: '260', padre: '26' },
    ]);
  });

  it('no falta nada', () => {
    expect(cadenaOficial('6810', en('6', '68', '681'))).toEqual([]);
  });

  it('null si la cuenta de 3 digitos no es del PGC, es de los grupos 8 o 9, o el codigo es mas corto', () => {
    expect(cadenaOficial('1390001', en('1', '13'))).toBeNull();
    expect(cadenaOficial('8000001', en())).toBeNull();
    expect(cadenaOficial('21', en('2', '21'))).toBeNull();
  });
});
