/**
 * FIS-01/FIS-03: el diseño de registro se elige por ejercicio («Ejercicio X y
 * siguientes»), con aviso fuera de lo comprobado y bloqueo si hay uno
 * publicado y sin transcribir. Ningún texto dice «aún no ha publicado».
 */
import { describe, it, expect } from '@jest/globals';
import { elegirDiseno, type TablaDisenos } from '../domain/aeat/disenosPorEjercicio';

const tabla = (b: string | null): TablaDisenos<string> => ({
  modelo: '303',
  comprobadoEnSede: '20-12-2026',
  comprobadoHasta: 2027,
  versiones: [
    { desde: 2026, version: '1.01', fuente: 'A.xlsx', diseno: 'A' },
    { desde: 2027, version: '1.00', fuente: 'B.xlsx', diseno: b },
  ],
});

describe('elegirDiseno', () => {
  it('cada ejercicio con el suyo, exacto y sin avisos', () => {
    expect(elegirDiseno(tabla('B'), 2026)).toMatchObject({ diseno: 'A', desde: 2026, exacto: true, aviso: null, bloqueo: null });
    expect(elegirDiseno(tabla('B'), 2027)).toMatchObject({ diseno: 'B', desde: 2027, version: '1.00', exacto: true, aviso: null, bloqueo: null });
  });

  it('después de lo comprobado: el último, con aviso y sin bloqueo', () => {
    const e = elegirDiseno(tabla('B'), 2028);
    expect(e).toMatchObject({ diseno: 'B', exacto: false, bloqueo: null });
    expect(e.aviso).toMatch(/2027.*20-12-2026.*2028/);
  });

  it('antes del primero: el más antiguo, con aviso', () => {
    const e = elegirDiseno(tabla('B'), 2025);
    expect(e).toMatchObject({ diseno: 'A', exacto: false, bloqueo: null });
    expect(e.aviso).toMatch(/el más antiguo/);
  });

  it('publicado y sin transcribir: el anterior y bloqueo; los años de antes no cambian', () => {
    const e = elegirDiseno(tabla(null), 2027);
    expect(e.diseno).toBe('A');
    expect(e.bloqueo).toMatch(/formulario de la sede/);
    expect(elegirDiseno(tabla(null), 2026)).toMatchObject({ exacto: true, bloqueo: null });
  });

  it('ningún texto dice «aún no ha publicado»', () => {
    for (const b of ['B', null]) for (const a of [2024, 2025, 2026, 2027, 2028, 2030]) {
      const e = elegirDiseno(tabla(b), a);
      expect(`${e.aviso ?? ''} ${e.bloqueo ?? ''}`).not.toMatch(/aún no ha publicado/);
    }
  });
});
