/** Que no conto la gestoria: la explicacion mas sencilla que cuadra al centimo (services/arranque/explicarDiferencia). */
import { describe, expect, it } from '@jest/globals';
import { explicarDiferencia, type Apunte } from '../services/arranque/explicarDiferencia';

const en = (partes: Record<string, number>): Apunte => ({ cent: Object.values(partes).reduce((s, x) => s + x, 0), partes: new Map(Object.entries(partes)) });
const dif = (x: Record<string, number>) => new Map(Object.entries(x));

describe('explicarDiferencia', () => {
  it('sin diferencia no falta nada, aunque no case por factura', () => {
    expect(explicarDiferencia([en({ f: 100 })], dif({ f: 0 }))).toEqual([]);
    expect(explicarDiferencia([en({ f: 100 }), en({ g: -100 })], dif({ f: 100, g: -100 }))).toEqual([]);
  });

  it('el cobro que coincide, no el más grande', () => {
    expect(explicarDiferencia([en({ f: 121000 }), en({ f: 12100 })], dif({ f: 12100 }))).toEqual([1]);
  });

  it('dos cobros a la vez, o uno que sube y otro que baja', () => {
    expect(explicarDiferencia([en({ f: 500 }), en({ f: 300 }), en({ f: 70 })], dif({ f: 370 }))).toEqual([1, 2]);
    expect(explicarDiferencia([en({ f: 121000 }), en({ f: -12100 })], dif({ f: 108900 }))).toEqual([0, 1]);
  });

  it('con el mismo importe, el de la factura a la que le falta', () => {
    expect(explicarDiferencia([en({ f: 242 }), en({ g: 242 })], dif({ f: 0, g: 242 }))).toEqual([1]);
    expect(explicarDiferencia([en({ f: 121, g: 121 }), en({ g: 242 })], dif({ f: 121, g: 121 }))).toEqual([0]);
  });

  it('dos que casan en cada factura, antes que uno que no', () => {
    expect(explicarDiferencia([en({ f: 242 }), en({ f: 121 }), en({ g: 121 })], dif({ f: 121, g: 121 }))).toEqual([1, 2]);
  });

  it('entre las que no casan por factura, la de menos apuntes', () => {
    expect(explicarDiferencia([en({ f: 60, g: 60 }), en({ f: 70 }), en({ f: 50 })], dif({ f: -1, g: 121 }))).toEqual([0]);
  });

  it('si ninguna casa por factura, la primera: la rectificativa puede estar entera en una', () => {
    expect(explicarDiferencia([en({ f: 60, g: 60 }), en({ g: 120 })], dif({ f: -60, g: 180 }))).toEqual([0]);
  });

  it('si nada cuadra, no lo inventa', () => {
    expect(explicarDiferencia([en({ f: 500 }), en({ f: 300 })], dif({ f: 100 }))).toBeUndefined();
    expect(explicarDiferencia([], dif({ f: 100 }))).toBeUndefined();
  });

  it('con muchos cobros prueba solo combinaciones pequeñas, sin eternizarse', () => {
    const muchos = Array.from({ length: 300 }, (_, k) => en({ f: 1000 + 7 * k }));
    const t0 = Date.now();
    expect(explicarDiferencia(muchos, dif({ f: 1000 + 1000 + 7 }))).toEqual([0, 1]);
    expect(explicarDiferencia(muchos, dif({ f: 5 }))).toBeUndefined();
    expect(Date.now() - t0).toBeLessThan(2000);
  });
});
