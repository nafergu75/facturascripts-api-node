/**
 * ARI-12: el justificante de la sede no se valida solo por su forma. El número
 * tiene 13 letras o cifras (la misma regla que la rectificación) y la fecha no
 * puede ser posterior a hoy (hora de España) ni anterior al fin del periodo.
 */
jest.mock('../config/database', () => ({ prisma: {} }));

import { justificanteDe } from '../services/declaracionesAeat/declaraciones.service';

const cuerpo = (numero: string, fecha: string) => ({ justificante: { numero, fecha } });
const T1 = { ejercicio: 2026, periodo: '1T' };
const HOY = '2026-12-21';

const estado = (f: () => unknown): number | 'ok' => {
  try {
    f();
    return 'ok';
  } catch (e) {
    return (e as { statusCode?: number; status?: number }).statusCode ?? (e as { status?: number }).status ?? -1;
  }
};

describe('justificanteDe (ARI-12)', () => {
  it('acepta un justificante de 13 caracteres con fecha entre el fin del periodo y hoy', () => {
    expect(justificanteDe(cuerpo('3032026000001', '2026-04-15'), T1, HOY)).toEqual({ numero: '3032026000001', fecha: '2026-04-15' });
  });

  it('número de 10 caracteres en el 303 → 400', () => {
    expect(estado(() => justificanteDe(cuerpo('3032026000', '2026-04-15'), T1, HOY))).toBe(400);
  });

  it('fecha futura → 400', () => {
    expect(estado(() => justificanteDe(cuerpo('3032026000001', '2026-12-22'), T1, HOY))).toBe(400);
  });

  it('2026-03-01 para el 1T de 2026 (antes de que acabe el periodo) → 400', () => {
    expect(estado(() => justificanteDe(cuerpo('3032026000001', '2026-03-01'), T1, HOY))).toBe(400);
  });

  it('el último día del periodo y el mismo día de hoy se aceptan', () => {
    expect(estado(() => justificanteDe(cuerpo('3032026000001', '2026-03-31'), T1, HOY))).toBe('ok');
    expect(estado(() => justificanteDe(cuerpo('3032026000001', HOY), T1, HOY))).toBe('ok');
  });

  it('fecha que no existe → 400', () => {
    expect(estado(() => justificanteDe(cuerpo('3032026000001', '2026-02-30'), T1, HOY))).toBe(400);
  });
});
