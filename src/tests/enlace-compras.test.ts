/** Que compra de la app es cada factura pendiente de pago de la gestoria, sin base de datos (la carga entera esta en carga-enlaza-compras.db.test.ts). */
import { describe, it, expect } from '@jest/globals';
import { enlazarCompras, type CompraDeLaApp } from '../services/arranque/enlaceCompras';
import type { SubcuentaTercero } from '../services/puestaEnMarcha/planAnterior';

const pago = (subcuenta: string, documento: string, pendiente: number, importeOriginal: number | null = null) => ({ tipo: 'PAGO', subcuenta, documento, pendiente, importeOriginal });
const tercero = (codigo: string, nombre: string, nif: string | null = null, ficha: SubcuentaTercero['ficha'] = null): SubcuentaTercero => ({ codigo, nombre, nif, ficha, tipo: 'proveedor', accion: 'pendiente' });
const ficha = (id: string, nombreFiscal: string, nifCif: string) => ({ id, nombreFiscal, nifCif });
const compra = (id: string, supplierId: string, numeroFacturaProveedor: string, totalFactura: number, pagadoAntes = 0): CompraDeLaApp => ({ id, supplierId, numeroFacturaProveedor, totalFactura, pagadoAntes });
const [NIF_DELTA, NIF_OTRO] = ['B46000055', 'B71000012'];
/** Enlaces como lista «subcuenta → compra». */
const enlaces = (...a: Parameters<typeof enlazarCompras>) => Object.fromEntries([...enlazarCompras(...a).enlaces].map(([clave, id]) => [clave.split('|')[1], id]));

describe('la gestoría no da el NIF', () => {
  const otro = ficha('otro', 'Otro Proveedor SL', NIF_OTRO);
  const delta = ficha('delta', 'Proveedor Delta SL', NIF_DELTA);
  // En la app esa subcuenta es de Otro Proveedor: solo coincide el numero de la subcuenta.
  const enLaApp = tercero('40000001', 'PROVEEDOR DELTA, S.L.', null, { id: 'otro', nombre: 'Otro Proveedor SL' });

  it('la subcuenta ya es de otro en la app: manda el nombre, no la subcuenta', () => {
    const p = [pago('40000001', 'D-1', 1500)];
    expect(enlaces(p, [enLaApp], [otro, delta], [compra('d1', 'delta', 'D-1', 1500)])).toEqual({ '40000001': 'd1' });
    expect(enlaces(p, [enLaApp], [otro, delta], [compra('x1', 'otro', 'D-1', 121), compra('d1', 'delta', 'D-1', 1500)])).toEqual({ '40000001': 'd1' });
    // La de Otro, sola y por otro importe: no es la suya, y se avisa.
    const r = enlazarCompras(p, [enLaApp], [otro, delta], [compra('x1', 'otro', 'D-1', 121)]);
    expect(r.enlaces.size).toBe(0);
    expect(r.sinEnlazar).toEqual(['D-1 · PROVEEDOR DELTA, S.L.']);
  });

  it('con otro nombre: por el importe, también si ya se había pagado una parte en su año', () => {
    const t = tercero('40000002', 'Suministros Dos');
    const dos = ficha('dos', 'Dos Industriales SA', NIF_DELTA);
    expect(enlaces([pago('40000002', 'FD-12', 2420)], [t], [dos], [compra('g', 'dos', 'FD-12', 3025, 605)])).toEqual({ '40000002': 'g' });
    expect(enlaces([pago('40000002', 'FD-12', 2420, 3025)], [t], [dos], [compra('g', 'dos', 'FD-12', 3025)])).toEqual({ '40000002': 'g' });
    expect(enlaces([pago('40000002', 'FD-12', 2420)], [t], [dos], [compra('g', 'dos', 'FD-12', 3025)])).toEqual({});
  });

  it('dos proveedores con el mismo número e importe: la compra no salda la de los dos', () => {
    const p = [pago('4000000001', '1', 2420), pago('4000000002', '1', 2420)];
    const dos = ficha('dos', 'Dos Industriales SA', NIF_DELTA);
    const una = [compra('g', 'dos', '1', 2420)];
    const r = enlazarCompras(p, [tercero('4000000001', 'Proveedor Uno'), tercero('4000000002', 'Proveedor Dos')], [dos], una);
    expect(r.enlaces.size).toBe(0);
    expect(r.sinEnlazar).toHaveLength(2);
    // Si una tiene su nombre, es la suya.
    expect(enlaces(p, [tercero('4000000001', 'Proveedor Uno'), tercero('4000000002', 'Dos Industriales, S.A.')], [dos], una)).toEqual({ '4000000002': 'g' });
    // El mismo proveedor en dos subcuentas (400 y 410): la misma compra en las dos.
    const partida = [pago('4000000002', '1', 600, 1210), pago('4100000002', '1', 610, 1210)];
    expect(enlaces(partida, [tercero('4000000002', 'Dos'), tercero('4100000002', 'Dos')], [dos], [compra('g', 'dos', '1', 1210)])).toEqual({ '4000000002': 'g', '4100000002': 'g' });
  });
});

describe('la gestoría da el NIF', () => {
  it('solo en una de las dos subcuentas del proveedor: la misma compra en las dos', () => {
    const dos = ficha('dos', 'Dos SA', NIF_DELTA);
    const p = [pago('4000000001', 'F-1', 600, 1210), pago('4100000001', 'F-1', 610, 1210)];
    const t = [tercero('4000000001', 'Dos SA', NIF_DELTA), tercero('4100000001', 'Dos, S.A.')];
    expect(enlaces(p, t, [dos], [compra('g', 'dos', 'F-1', 1210)])).toEqual({ '4000000001': 'g', '4100000001': 'g' });
    // Entre las dos suman mas que la compra: la que no da NIF puede ser de otro que se llama igual.
    expect(enlaces([pago('4000000001', 'F-1', 1210), pago('4100000001', 'F-1', 300)], t, [dos], [compra('g', 'dos', 'F-1', 1210)])).toEqual({ '4000000001': 'g' });
    const fr = [tercero('4000000001', 'Fournisseur', 'FR40303265045'), tercero('4100000001', 'Fournisseur', '40303265045')];
    expect(enlaces(p, fr, [ficha('fr', 'Fournisseur SARL', 'FR40303265045')], [compra('g', 'fr', 'F-1', 1210)])).toEqual({ '4000000001': 'g', '4100000001': 'g' });
  });

  it('solo de uno de dos proveedores con el mismo número e importe: la otra compra es del otro', () => {
    const p = [pago('4000000001', '1', 1210), pago('4000000002', '1', 1210)];
    const t = [tercero('4000000001', 'Uno', NIF_DELTA), tercero('4000000002', 'Suministros')];
    const fichas = [ficha('u', 'Uno SL', NIF_DELTA), ficha('d', 'Dos Industriales SA', NIF_OTRO)];
    expect(enlaces(p, t, fichas, [compra('gu', 'u', '1', 1210), compra('gd', 'd', '1', 1210)])).toEqual({ '4000000001': 'gu', '4000000002': 'gd' });
  });

  it('extranjero, con el prefijo del país solo en un lado', () => {
    const p = [pago('4000000002', 'FD-12', 2420)];
    const una = [compra('g', 'fr', 'FD-12', 2420)];
    expect(enlaces(p, [tercero('4000000002', 'Fournisseur', '40303265045')], [ficha('fr', 'Fournisseur SARL', 'FR40303265045')], una)).toEqual({ '4000000002': 'g' });
    expect(enlaces(p, [tercero('4000000002', 'Fournisseur', 'FR40303265045')], [ficha('fr', 'Fournisseur SARL', '40303265045')], una)).toEqual({ '4000000002': 'g' });
  });

  it('en la app está mal escrito y la carga ya le ha creado otra ficha: por número e importe', () => {
    const fichas = [ficha('mala', 'Proveedor Dos SA', 'B46000129'), ficha('nueva', 'Proveedor Dos SA', NIF_DELTA)];
    const t = tercero('4000000002', 'Dos', NIF_DELTA, { id: 'nueva', nombre: 'Proveedor Dos SA' });
    expect(enlaces([pago('4000000002', 'FD-12', 2420)], [t], fichas, [compra('g', 'mala', 'FD-12', 2420)])).toEqual({ '4000000002': 'g' });
  });

  it('dos fichas del mismo NIF, una con ES delante: vale la compra de cualquiera', () => {
    const fichas = [ficha('a', 'Dos SA', NIF_DELTA), ficha('b', 'Dos SA', `ES${NIF_DELTA}`)];
    for (const de of ['a', 'b']) expect(enlaces([pago('4000000002', 'FD-12', 2420)], [tercero('4000000002', 'Dos', NIF_DELTA)], fichas, [compra('g', de, 'FD-12', 3000)])).toEqual({ '4000000002': 'g' });
  });

  it('la de otro NIF no, aunque coincidan el nombre, el número y el importe; y no se avisa', () => {
    const r = enlazarCompras([pago('4000000002', 'FD-12', 2420)], [tercero('4000000002', 'Dos SA', NIF_DELTA)], [ficha('x', 'Dos SA', NIF_OTRO)], [compra('g', 'x', 'FD-12', 2420)]);
    expect(r.enlaces.size).toBe(0);
    expect(r.sinEnlazar).toEqual([]);
  });
});

describe('al repetir la carga', () => {
  const p = [pago('4000000002', 'FD-12', 2420)];
  const dos = ficha('dos', 'Dos Industriales SA', NIF_DELTA);
  const antes = new Map([['PAGO|4000000002|FD-12', 'g']]);

  it('si ahora no se sabe cuál es, sigue con la que tenía', () => {
    expect(enlaces(p, [tercero('4000000002', 'Suministros Dos')], [dos], [compra('g', 'dos', 'FD-12', 3025)], antes)).toEqual({ '4000000002': 'g' });
  });

  it('salvo si ya no existe, si es de otro NIF o si hay otra mejor', () => {
    expect(enlaces(p, [tercero('4000000002', 'Suministros Dos')], [dos], [], antes)).toEqual({});
    expect(enlaces(p, [tercero('4000000002', 'Suministros Dos', NIF_OTRO)], [dos], [compra('g', 'dos', 'FD-12', 2420)], antes)).toEqual({});
    const otro = ficha('otro', 'Suministros Dos', NIF_OTRO);
    expect(enlaces(p, [tercero('4000000002', 'Suministros Dos', NIF_OTRO)], [dos, otro], [compra('g', 'dos', 'FD-12', 2420), compra('h', 'otro', 'FD-12', 2420)], antes)).toEqual({ '4000000002': 'h' });
  });
});
