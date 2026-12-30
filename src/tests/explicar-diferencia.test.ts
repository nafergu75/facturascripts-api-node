/** Que no conto la gestoria: la explicacion mas sencilla que cuadra al centimo (services/arranque/explicarDiferencia). */
import { describe, expect, it } from '@jest/globals';
import { explicarDiferencia, type Apunte } from '../services/arranque/explicarDiferencia';

const en = (partes: Record<string, number>, mas: Partial<Apunte> = {}): Apunte => ({ doc: Object.keys(partes).join('+'), cent: Object.values(partes).reduce((s, x) => s + x, 0), partes: new Map(Object.entries(partes)), ...mas });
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

  /** Una rectificativa de las dos facturas, que puede estar entera en cualquiera. */
  const deLasDos = (cent: number) => [new Map([['f', cent], ['g', cent]])];

  it('entre las que no casan por factura, la de menos apuntes', () => {
    expect(explicarDiferencia([en({ f: 60, g: 60 }), en({ f: 70 }), en({ f: 50 })], dif({ f: -60, g: 180 }), deLasDos(200))).toEqual([0]);
  });

  it('lo que falta en una factura y sobra en otra tiene que caber en la rectificativa de las dos', () => {
    expect(explicarDiferencia([en({ f: 605 }), en({ g: 605 })], dif({ f: 121, g: 484 }), deLasDos(121))).toEqual([1]);
    expect(explicarDiferencia([en({ f: 605 }), en({ g: 605 })], dif({ f: 121, g: 484 }))).toBeUndefined();
  });

  it('si ninguna casa por factura, la primera: la rectificativa puede estar entera en una', () => {
    expect(explicarDiferencia([en({ f: 60, g: 60 }), en({ g: 120 })], dif({ f: -60, g: 180 }), deLasDos(120))).toEqual([0]);
  });

  it('si nada cuadra, no lo inventa', () => {
    expect(explicarDiferencia([en({ f: 500 }), en({ f: 300 })], dif({ f: 100 }))).toBeUndefined();
    expect(explicarDiferencia([], dif({ f: 100 }))).toBeUndefined();
  });

  it('a plazos iguales, un plazo pagado fuera no se toma por uno sin contar', () => {
    const [recibo, fuera] = [en({ f: 60500 }), en({ f: -121000 }, { fuera: 'todo' })];
    expect(explicarDiferencia([recibo, fuera], dif({ f: -60500 }))).toBeUndefined();
    expect(explicarDiferencia([recibo, fuera], dif({ f: -121000 }))).toEqual([1]);
    // En otro documento si: son dos hechos, cada uno entero.
    expect(explicarDiferencia([en({ f: 12100 }, { doc: 'r' }), fuera], dif({ f: -108900 }))).toEqual([0, 1]);
  });

  it('algo que la app sabe, antes que un pago fuera que solo se supone', () => {
    const [devuelto, fuera] = [en({ f: -60, g: -60 }, { doc: 'a' }), en({ g: -120 }, { doc: 'r', fuera: 'todo' })];
    expect(explicarDiferencia([devuelto, fuera], dif({ f: 0, g: -120 }), [new Map([['f', -60], ['g', -60]])])).toEqual([0]);
  });

  it('lo pagado fuera por el neto ya llevaba el abono descontado', () => {
    const [abono, neto, todo] = [en({ f: 12100 }, { doc: 'a', abono: true }), en({ f: -108900 }, { fuera: 'neto' }), en({ f: -121000 }, { fuera: 'todo' })];
    expect(explicarDiferencia([abono, neto, todo], dif({ f: -96800 }))).toBeUndefined();
    expect(explicarDiferencia([abono, neto, todo], dif({ f: -108900 }))).toEqual([1]);
  });

  it('por unos céntimos de redondeo, la que cuadra casi justo; antes, la que cuadra justo', () => {
    expect(explicarDiferencia([en({ f: 121000 }), en({ f: 500 })], dif({ f: 121001 }))).toEqual([0]);
    expect(explicarDiferencia([en({ f: 121003 }), en({ f: 121001 })], dif({ f: 121001 }))).toEqual([1]);
    expect(explicarDiferencia([en({ f: 500 })], dif({ f: 2 }))).toEqual([]);
  });

  it('con muchos cobros prueba solo combinaciones pequeñas, sin eternizarse', () => {
    const muchos = Array.from({ length: 300 }, (_, k) => en({ f: 1000 + 7 * k }));
    const t0 = Date.now();
    expect(explicarDiferencia(muchos, dif({ f: 1000 + 1000 + 7 }))).toEqual([0, 1]);
    expect(explicarDiferencia(muchos, dif({ f: 50 }))).toBeUndefined();
    expect(Date.now() - t0).toBeLessThan(2000);
  });
});
