/**
 * CAL-13: parseSkipTake / parsePageLimit acotan la paginacion de los listados.
 * Numero fuera de rango: se recorta. No numero: 400.
 */
import { describe, it, expect } from '@jest/globals';
import { parseSkipTake, parsePageLimit, TAKE_MAXIMO, TAKE_POR_DEFECTO } from '../utils/skipTake';
import { HttpError } from '../utils/http-errors';

function estado(f: () => unknown): number | null {
  try {
    f();
    return null;
  } catch (e) {
    return e instanceof HttpError ? e.statusCode : -1;
  }
}

describe('CAL-13 parseSkipTake', () => {
  it('sin valores: skip 0 y take por defecto', () => {
    expect(parseSkipTake({})).toEqual({ skip: 0, take: TAKE_POR_DEFECTO });
    expect(parseSkipTake({ skip: '', take: '' })).toEqual({ skip: 0, take: TAKE_POR_DEFECTO });
    expect(parseSkipTake({}, { takePorDefecto: 20 })).toEqual({ skip: 0, take: 20 });
  });

  it('take se recorta a 1..500 y skip a >= 0', () => {
    expect(TAKE_MAXIMO).toBe(500);
    expect(parseSkipTake({ take: '100000' }).take).toBe(500);
    expect(parseSkipTake({ take: '0' }).take).toBe(1);
    expect(parseSkipTake({ take: '-3' }).take).toBe(1);
    expect(parseSkipTake({ take: '10.9' }).take).toBe(10);
    expect(parseSkipTake({ skip: '-5' }).skip).toBe(0);
    expect(parseSkipTake({ skip: '40.7' }).skip).toBe(40);
    expect(parseSkipTake({ skip: '1e30' }).skip).toBeLessThanOrEqual(1_000_000_000);
  });

  it('el tope se puede bajar o subir por listado', () => {
    expect(parseSkipTake({ take: '900' }, { takeMaximo: 100 }).take).toBe(100);
    expect(parseSkipTake({}, { takePorDefecto: 1000, takeMaximo: 1000 }).take).toBe(1000);
    expect(parseSkipTake({ take: '5000' }, { takePorDefecto: 1000, takeMaximo: 1000 }).take).toBe(1000);
  });

  it('lo que no es numero da 400', () => {
    expect(estado(() => parseSkipTake({ take: 'abc' }))).toBe(400);
    expect(estado(() => parseSkipTake({ skip: 'x' }))).toBe(400);
    expect(estado(() => parseSkipTake({ take: ['1'] }))).toBe(400);
    expect(estado(() => parseSkipTake({ take: 'Infinity' }))).toBe(400);
    expect(estado(() => parseSkipTake({ take: ' ' }))).toBe(400);
  });
});

describe('CAL-13 parsePageLimit', () => {
  it('page >= 1, limit acotado y skip calculado', () => {
    expect(parsePageLimit({})).toEqual({ page: 1, limit: TAKE_POR_DEFECTO, skip: 0, take: TAKE_POR_DEFECTO });
    expect(parsePageLimit({ page: '3', limit: '25' })).toEqual({ page: 3, limit: 25, skip: 50, take: 25 });
    expect(parsePageLimit({ page: '0', limit: '100000' }, { takeMaximo: 100 })).toMatchObject({ page: 1, limit: 100, skip: 0 });
    expect(parsePageLimit({ page: '1e30', limit: '10' }).skip).toBeLessThanOrEqual(1_000_000_000);
  });

  it('lo que no es numero da 400', () => {
    expect(estado(() => parsePageLimit({ limit: 'abc' }))).toBe(400);
    expect(estado(() => parsePageLimit({ page: 'x' }))).toBe(400);
  });
});
