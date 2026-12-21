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

  it('no hay frontend-chakra/ ni sus scripts ni sus dependencias de desarrollo', () => {
    expect(existsSync(join(raiz, 'frontend-chakra'))).toBe(false);
    expect(Object.keys(pkg.scripts).filter((s) => s.endsWith(':chakra'))).toEqual([]);
    const deps = Object.keys(pkg.devDependencies);
    const fuera = deps.filter((d) =>
      /^(@chakra-ui\/|@emotion\/|@vitejs\/|@types\/react)/.test(d) ||
      ['react', 'react-dom', 'react-router-dom', 'framer-motion', 'recharts', 'vite'].includes(d),
    );
    expect(fuera).toEqual([]);
  });
});
