/**
 * CFG-15: zod está en la versión mayor 4 (como mínimo 4.6.6, que corrige
 * GHSA-mrhx-c7xc-m3w5) y @vercel/blob en la 3, subidas con la PR de Dependabot
 * y la batería completa. La decisión está en docs/DEPENDENCIAS.md.
 *
 * Si este test falla porque alguien (o Dependabot) ha cambiado la versión mayor:
 * no lo relajes sin más. Pasa la batería completa, revisa los usos de zod
 * (z.object().strict(), errores, refine) y de @vercel/blob (put/del/head), y
 * actualiza a la vez este test y docs/DEPENDENCIAS.md.
 */
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';

const raiz = join(__dirname, '..', '..');
const leerJson = (f: string) => JSON.parse(readFileSync(join(raiz, f), 'utf8'));

const MAYORES: Record<string, number> = { zod: 4, '@vercel/blob': 3 };

/** Versión mínima de zod: la que corrige GHSA-mrhx-c7xc-m3w5. */
const ZOD_MINIMO = [4, 6, 6];

describe('CFG-15: versiones mayores de zod y @vercel/blob', () => {
  const pkg = leerJson('package.json');
  const lock = leerJson('package-lock.json');

  for (const [nombre, mayor] of Object.entries(MAYORES)) {
    it(`${nombre}: package.json pide ^${mayor}`, () => {
      expect(pkg.dependencies?.[nombre]).toMatch(new RegExp(`^\\^${mayor}\\.`));
    });

    it(`${nombre}: el lock declara y resuelve la ${mayor}.x`, () => {
      expect(lock.packages[''].dependencies[nombre]).toMatch(new RegExp(`^\\^${mayor}\\.`));
      expect(lock.packages[`node_modules/${nombre}`].version).toMatch(new RegExp(`^${mayor}\\.`));
    });
  }

  it(`zod resuelve como mínimo la ${ZOD_MINIMO.join('.')}`, () => {
    const v = String(lock.packages['node_modules/zod'].version).split('.').map(Number);
    const comparacion = v.map((n, i) => n - ZOD_MINIMO[i]).find((d) => d !== 0) ?? 0;
    expect(comparacion).toBeGreaterThanOrEqual(0);
  });

  it('docs/DEPENDENCIAS.md explica los avisos que quedan y la decisión', () => {
    const doc = join(raiz, 'docs', 'DEPENDENCIAS.md');
    expect(existsSync(doc)).toBe(true);
    const texto = readFileSync(doc, 'utf8');
    for (const palabra of ['CFG-15', 'zod', '@vercel/blob', 'Dependabot', 'npm audit']) {
      expect(texto).toContain(palabra);
    }
  });
});
