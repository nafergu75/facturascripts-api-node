/**
 * .vercelignore no puede dejar fuera codigo de src/.
 *
 * El 21-12-2026 la linea `data` (sin barra) tapo tambien src/data/ y el build de
 * produccion fallo con «Cannot find module '../data/contrasenas-comunes'».
 * Una regla sin barra vale para cualquier carpeta con ese nombre, a cualquier nivel.
 */
import { execSync } from 'child_process';
import { readFileSync } from 'fs';
import { join } from 'path';

const RAIZ = join(__dirname, '..', '..');

function reglas(): string[] {
  return readFileSync(join(RAIZ, '.vercelignore'), 'utf8')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#') && !l.startsWith('!'));
}

describe('.vercelignore', () => {
  it('ninguna regla sin anclar coincide con una carpeta o fichero de src/ que esta en git', () => {
    const ficheros = execSync('git ls-files src', { cwd: RAIZ, encoding: 'utf8' })
      .split(/\r?\n/)
      .filter(Boolean);
    const nombres = new Set<string>();
    for (const f of ficheros) for (const parte of f.split('/').slice(1)) nombres.add(parte);

    const tapados = reglas()
      .filter((r) => !r.startsWith('/') && !r.includes('*'))
      .filter((r) => nombres.has(r.replace(/\/$/, '')));

    expect(tapados).toEqual([]);
  });

  it('sigue excluyendo los secretos y la carpeta data/ de la raiz', () => {
    const r = reglas();
    expect(r).toEqual(expect.arrayContaining(['.env', '.env.*', '/data']));
  });
});
