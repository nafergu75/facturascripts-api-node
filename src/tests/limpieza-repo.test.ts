/**
 * Bloque 5 (borrados): ficheros y scripts retirados del repositorio no vuelven.
 * Cada caso falla si el fichero reaparece o si algo sigue apuntando a el.
 */
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';

const raiz = join(__dirname, '..', '..');
const pkg = JSON.parse(readFileSync(join(raiz, 'package.json'), 'utf8')) as {
  main?: string;
  scripts: Record<string, string>;
  engines?: Record<string, string>;
  devDependencies: Record<string, string>;
};

describe('limpieza del repositorio (bloque 5)', () => {
  it('CFG-18: no hay server.ts ni tsconfig.server.json y los scripts no los usan', () => {
    expect(existsSync(join(raiz, 'server.ts'))).toBe(false);
    expect(existsSync(join(raiz, 'tsconfig.server.json'))).toBe(false);
    const scripts = Object.values(pkg.scripts).join('\n');
    expect(scripts).not.toMatch(/tsconfig\.server|dist\/server\.js/);
    // npm start arranca el src/index.ts compilado (escucha en PORT, por defecto 3000)
    expect(pkg.scripts.start).toBe('node dist/index.js');
    expect(pkg.scripts.build).toBe('tsc -p tsconfig.json');
  });
});
