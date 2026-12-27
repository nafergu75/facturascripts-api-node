// B8-TIDB-09 (absorbe B8-CIE-21): los asientos de cierre antiguos (origen AJUSTE_MANUAL) se
// reconocen por el concepto. El filtro no puede dar por hecho que la base compara sin
// distinguir mayusculas ni tildes: aqui se simula la comparacion binaria (el startsWith de
// JavaScript sobre cada prefijo del filtro) y deben entrar igual.
import type { Prisma } from '@prisma/client';
import { CONCEPTO_APERTURA, CONCEPTOS_CIERRE, FILTRO_ASIENTOS_APERTURA, FILTRO_ASIENTOS_CIERRE } from '../domain/asientosCierre';

/** Los prefijos de `descripcion` que lleva el filtro. */
function prefijos(filtro: Prisma.JournalEntryWhereInput): string[] {
  const ramas = (filtro.OR ?? []) as Prisma.JournalEntryWhereInput[];
  return ramas.flatMap((r) => {
    const d = r.descripcion as { startsWith?: string } | undefined;
    return d?.startsWith ? [d.startsWith] : [];
  });
}
/** Como lo veria una base con intercalacion binaria. */
const entraEnBinario = (filtro: Prisma.JournalEntryWhereInput, descripcion: string) => prefijos(filtro).some((p) => descripcion.startsWith(p));

describe('B8-TIDB-09: asientos de cierre antiguos con una intercalacion que distingue', () => {
  it.each([
    'Cierre ejercicio 2025',
    'CIERRE EJERCICIO 2025',
    'cierre ejercicio 2025',
    'Regularizacion ejercicio 2025',
    'REGULARIZACION EJERCICIO 2025',
    'regularización ejercicio 2025',
    'REGULARIZACIÓN EJERCICIO 2025',
    'CIERRE CONTABLE 2025',
    'cierre contable 2025',
  ])('«%s» es un asiento de cierre', (descripcion) => {
    expect(entraEnBinario(FILTRO_ASIENTOS_CIERRE, descripcion)).toBe(true);
  });

  it.each(['Apertura ejercicio 2026', 'APERTURA EJERCICIO 2026', 'apertura ejercicio 2026'])('«%s» es un asiento de apertura', (descripcion) => {
    expect(entraEnBinario(FILTRO_ASIENTOS_APERTURA, descripcion)).toBe(true);
  });

  it('lo que no es un cierre sigue fuera', () => {
    for (const d of ['Cierre de caja', 'CIERRE DE CAJA', 'Apertura de cuenta', 'Factura cierre ejercicio 2025']) {
      expect(entraEnBinario(FILTRO_ASIENTOS_CIERRE, d)).toBe(false);
      expect(entraEnBinario(FILTRO_ASIENTOS_APERTURA, d)).toBe(false);
    }
    expect(entraEnBinario(FILTRO_ASIENTOS_CIERRE, 'APERTURA EJERCICIO 2026')).toBe(false);
    expect(entraEnBinario(FILTRO_ASIENTOS_APERTURA, 'CIERRE EJERCICIO 2025')).toBe(false);
  });

  it('cada rama por concepto sigue dejando fuera el diario historico, y la rama por origen no cambia', () => {
    for (const filtro of [FILTRO_ASIENTOS_CIERRE, FILTRO_ASIENTOS_APERTURA]) {
      const ramas = filtro.OR as Prisma.JournalEntryWhereInput[];
      expect(ramas[0]).toEqual({ origen: { in: expect.any(Array) } });
      for (const r of ramas.slice(1)) {
        expect(r).toEqual({ descripcion: { startsWith: expect.any(String) }, NOT: { origen: { startsWith: 'HISTORICO' } } });
      }
      expect(new Set(prefijos(filtro)).size).toBe(prefijos(filtro).length); // sin repetidos
    }
  });

  it('los conceptos exportados no cambian (los usan conceptoReservado y la conciliacion)', () => {
    expect([...CONCEPTOS_CIERRE]).toEqual(['Regularizacion ejercicio', 'Regularización ejercicio', 'Cierre ejercicio', 'Cierre contable']);
    expect(CONCEPTO_APERTURA).toBe('Apertura ejercicio');
  });
});
