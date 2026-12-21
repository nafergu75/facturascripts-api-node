/**
 * SOB-10 / CFG-16 / CFG-18: guardas del package.json del backend.
 *
 * Completa package-scripts.test.ts (ficheros de ts-node) y limpieza-repo.test.ts
 * (devDependencies de Chakra):
 * - Todo fichero que cite un script (node, ts-node, ts-node-dev, tsc -p) o
 *   prisma.seed existe en el repo.
 * - Cada ejecutable de un script es node/npx o está en node_modules/.bin.
 * - Ni dependencies ni devDependencies ni el package-lock traen de vuelta
 *   Chakra, Emotion, Vite, React ni react-router-dom (eran del frontend-chakra
 *   retirado; el frontend vive en el repo frontend-aeat).
 */
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';

const raiz = join(__dirname, '..', '..');

type Pkg = {
  scripts?: Record<string, string>;
  prisma?: { seed?: string };
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
};

const leerJson = <T>(f: string): T => JSON.parse(readFileSync(join(raiz, f), 'utf8')) as T;

/** Ficheros del repo que citan los comandos (`a.ts`, `scripts/x.mjs`, `tsconfig.json`...). */
function ficherosCitados(pkg: Pkg): Array<{ origen: string; fichero: string }> {
  const comandos = Object.entries(pkg.scripts ?? {});
  if (pkg.prisma?.seed) comandos.push(['prisma.seed', pkg.prisma.seed]);
  const out: Array<{ origen: string; fichero: string }> = [];
  for (const [origen, cmd] of comandos) {
    for (const parte of cmd.split(/&&|\|\||;/)) {
      const tokens = parte.trim().split(/\s+/);
      const bin = tokens[0];
      const args = tokens.slice(1).filter((t) => !t.startsWith('-'));
      if (['node', 'ts-node', 'ts-node-dev'].includes(bin) && args[0]) {
        out.push({ origen, fichero: args[0] });
      }
      const p = tokens.indexOf('-p');
      if (bin === 'tsc' && p >= 0 && tokens[p + 1]) out.push({ origen, fichero: tokens[p + 1] });
    }
  }
  return out;
}

/** Ficheros citados que no existen. `dist/` lo genera el build y no se comprueba. */
function ficherosQueFaltan(pkg: Pkg, base: string): string[] {
  return ficherosCitados(pkg)
    .filter((x) => !x.fichero.startsWith('dist/'))
    .filter((x) => !existsSync(join(base, x.fichero)))
    .map((x) => `${x.origen}: ${x.fichero}`);
}

/** Ejecutables de los scripts que no son node/npx ni están instalados en node_modules/.bin. */
function ejecutablesQueFaltan(pkg: Pkg, base: string): string[] {
  const faltan: string[] = [];
  for (const [script, cmd] of Object.entries(pkg.scripts ?? {})) {
    for (const parte of cmd.split(/&&|\|\||;/)) {
      const bin = parte.trim().split(/\s+/)[0];
      if (!bin || bin === 'node' || bin === 'npx' || bin === 'npm') continue;
      if (!existsSync(join(base, 'node_modules', '.bin', bin))) faltan.push(`${script}: ${bin}`);
    }
  }
  return faltan;
}

const PROHIBIDA = (d: string) =>
  /^(@chakra-ui\/|@emotion\/|@vitejs\/|@types\/react)/.test(d) ||
  ['react', 'react-dom', 'react-router', 'react-router-dom', 'framer-motion', 'vite'].includes(d);

/** Dependencias del frontend Chakra/Vite declaradas en cualquier sección. */
function dependenciasProhibidas(pkg: Pkg): string[] {
  return [
    ...Object.keys(pkg.dependencies ?? {}),
    ...Object.keys(pkg.devDependencies ?? {}),
    ...Object.keys(pkg.optionalDependencies ?? {}),
    ...Object.keys(pkg.peerDependencies ?? {}),
  ].filter(PROHIBIDA);
}

/** Paquetes prohibidos presentes en el package-lock (raíz o cualquier node_modules). */
function prohibidasEnLock(lock: { packages?: Record<string, Pkg> }): string[] {
  const paquetes = lock.packages ?? {};
  const raizLock = paquetes[''] ?? {};
  const instalados = Object.keys(paquetes)
    .filter((k) => k.startsWith('node_modules/'))
    .map((k) => k.slice(k.lastIndexOf('node_modules/') + 'node_modules/'.length))
    .filter(PROHIBIDA);
  return [...dependenciasProhibidas(raizLock), ...instalados];
}

describe('package.json del backend: scripts y dependencias (SOB-10/CFG-16/CFG-18)', () => {
  const pkg = leerJson<Pkg>('package.json');

  it('todo fichero citado por un script o por prisma.seed existe', () => {
    expect(ficherosCitados(pkg).length).toBeGreaterThan(0);
    expect(ficherosQueFaltan(pkg, raiz)).toEqual([]);
  });

  it('cada ejecutable de los scripts está instalado', () => {
    expect(ejecutablesQueFaltan(pkg, raiz)).toEqual([]);
  });

  it('no declara Chakra, Vite, React ni react-router-dom en ninguna sección', () => {
    expect(dependenciasProhibidas(pkg)).toEqual([]);
  });

  it('el package-lock tampoco los trae', () => {
    expect(prohibidasEnLock(leerJson('package-lock.json'))).toEqual([]);
  });

  it('las guardas detectan un script roto y una dependencia de Chakra/Vite', () => {
    const malo: Pkg = {
      scripts: { roto: 'node scripts/no-existe.mjs', otro: 'ts-node-dev --respawn src/nada.ts' },
      prisma: { seed: 'ts-node prisma/no-existe.ts' },
      dependencies: { 'react-router-dom': '^6.0.0' },
      devDependencies: { vite: '^5.0.0', '@chakra-ui/react': '^2.0.0' },
    };
    expect(ficherosQueFaltan(malo, raiz)).toEqual([
      'roto: scripts/no-existe.mjs',
      'otro: src/nada.ts',
      'prisma.seed: prisma/no-existe.ts',
    ]);
    expect(dependenciasProhibidas(malo)).toEqual(['react-router-dom', 'vite', '@chakra-ui/react']);
    expect(
      prohibidasEnLock({ packages: { '': malo, 'node_modules/@vitejs/plugin-react': {} } }),
    ).toEqual(['react-router-dom', 'vite', '@chakra-ui/react', '@vitejs/plugin-react']);
    expect(ejecutablesQueFaltan({ scripts: { x: 'vite build' } }, raiz)).toEqual(['x: vite']);
  });
});
