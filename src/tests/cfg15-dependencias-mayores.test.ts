/**
 * CFG-15: zod sigue en la versión mayor 3 y @vercel/blob en la 2 hasta que el
 * propietario decida la subida (zod 4 y @vercel/blob 3 rompen la API). Los avisos
 * de npm audit que quedan por ello están explicados en docs/DEPENDENCIAS.md.
 *
 * Si este test falla porque alguien (o Dependabot) ha subido la versión mayor:
 * no lo relajes sin más. Pasa la batería completa, revisa los usos de zod
 * (z.object().strict(), errores, refine) y de @vercel/blob (put/del/head), y
 * actualiza a la vez este test y docs/DEPENDENCIAS.md.
 */
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';

const raiz = join(__dirname, '..', '..');
const leerJson = (f: string) => JSON.parse(readFileSync(join(raiz, f), 'utf8'));

const MAYORES: Record<string, number> = { zod: 3, '@vercel/blob': 2 };

describe('CFG-15: versiones mayores fijadas de zod y @vercel/blob', () => {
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

  it('docs/DEPENDENCIAS.md explica los avisos que quedan y la decisión', () => {
    const doc = join(raiz, 'docs', 'DEPENDENCIAS.md');
    expect(existsSync(doc)).toBe(true);
    const texto = readFileSync(doc, 'utf8');
    for (const palabra of ['CFG-15', 'zod', '@vercel/blob', 'Dependabot', 'npm audit']) {
      expect(texto).toContain(palabra);
    }
  });
});
