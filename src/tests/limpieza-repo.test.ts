/**
 * Bloque 5 (borrados): ficheros y scripts retirados del repositorio no vuelven.
 * Cada caso falla si el fichero reaparece o si algo sigue apuntando a el.
 */
import { execFileSync } from 'child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'fs';
import { join, relative } from 'path';

const raiz = join(__dirname, '..', '..');

/** Ficheros de codigo y configuracion del repo (sin node_modules, dist ni docs/). */
function ficherosDelRepo(): string[] {
  const salida: string[] = [join(raiz, 'package.json'), join(raiz, '.gitignore'), join(raiz, 'vercel.json')];
  const recorrer = (dir: string) => {
    for (const nombre of readdirSync(dir)) {
      const ruta = join(dir, nombre);
      if (statSync(ruta).isDirectory()) recorrer(ruta);
      else if (/\.(ts|js|mjs|json|sh|yml)$/.test(nombre)) salida.push(ruta);
    }
  };
  for (const dir of ['src', 'scripts', 'api', 'prisma', '.github']) {
    if (existsSync(join(raiz, dir))) recorrer(join(raiz, dir));
  }
  return salida.filter((f) => f !== __filename);
}

/** Ficheros que mencionan el texto dado (rutas relativas a la raiz). */
function quienCita(texto: string): string[] {
  return ficherosDelRepo()
    .filter((f) => readFileSync(f, 'utf8').includes(texto))
    .map((f) => relative(raiz, f).replace(/\\/g, '/'));
}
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

  it('no hay scripts/reconcile-clientes.ts y nadie lo cita', () => {
    expect(existsSync(join(raiz, 'scripts', 'reconcile-clientes.ts'))).toBe(false);
    expect(quienCita('reconcile-clientes')).toEqual([]);
  });

  it('no hay scripts/find-dead-endpoints.ts (dependia de endpoints.json) ni su script npm', () => {
    expect(existsSync(join(raiz, 'scripts', 'find-dead-endpoints.ts'))).toBe(false);
    expect(pkg.scripts['script:find-dead-endpoints']).toBeUndefined();
    expect(quienCita('find-dead-endpoints')).toEqual([]);
  });

  it('no hay scripts/list-endpoints.ts y nadie lo cita ni pide ejecutarlo', () => {
    expect(existsSync(join(raiz, 'scripts', 'list-endpoints.ts'))).toBe(false);
    expect(quienCita('list-endpoints')).toEqual([]);
  });

  it('no hay registro-mercantil.service.ts (sin uso; la logica vive en helpers/documento y registroMercantil.*)', () => {
    expect(existsSync(join(raiz, 'src', 'services', 'registro-mercantil.service.ts'))).toBe(false);
    expect(existsSync(join(raiz, 'src', 'tests', 'registro-mercantil-versioning.test.ts'))).toBe(false);
    expect(quienCita('registro-mercantil.service')).toEqual([]);
  });

  it('package.json fija Node 24 (engines 24.x)', () => {
    expect(pkg.engines?.node).toBe('24.x');
  });

  it('la CI usa Node 24 en todos los setup-node', () => {
    const dir = join(raiz, '.github', 'workflows');
    const versiones = readdirSync(dir)
      .filter((f) => /\.ya?ml$/.test(f))
      .flatMap((f) => [...readFileSync(join(dir, f), 'utf8').matchAll(/node-version:\s*['"]?([\w.]+)/g)].map((m) => m[1]));
    expect(versiones.length).toBeGreaterThan(0);
    expect(versiones.every((v) => v === '24')).toBe(true);
  });

  describe('informes generados en la raiz: fuera del repo y en .gitignore', () => {
    const ignorados = () =>
      readFileSync(join(raiz, '.gitignore'), 'utf8')
        .split(/\r?\n/)
        .map((l) => l.trim());

    it('endpoints.json', () => {
      expect(existsSync(join(raiz, 'endpoints.json'))).toBe(false);
      expect(ignorados()).toContain('/endpoints.json');
    });

    it('dead-endpoints.csv y dead-endpoints-report.json', () => {
      expect(existsSync(join(raiz, 'dead-endpoints.csv'))).toBe(false);
      expect(existsSync(join(raiz, 'dead-endpoints-report.json'))).toBe(false);
      expect(ignorados()).toEqual(expect.arrayContaining(['/dead-endpoints.*', '/dead-endpoints-report.json']));
    });

    it('openapi-audit-report.json', () => {
      expect(existsSync(join(raiz, 'openapi-audit-report.json'))).toBe(false);
      expect(ignorados()).toContain('/openapi-audit-report.json');
    });

    it('RECONCILE.md (documentaba el script reconcile-clientes ya borrado)', () => {
      expect(existsSync(join(raiz, 'RECONCILE.md'))).toBe(false);
    });  });

  describe('SOB-15 / CAL-21: la raiz versionada solo tiene producto, config y carpetas conocidas', () => {
    // Ficheros versionados en la raiz (sin subcarpetas), segun git.
    const versionadosEnRaiz = () =>
      execFileSync('git', ['ls-files', '--cached'], { cwd: raiz, encoding: 'utf8' })
        .split(/\r?\n/)
        .filter((f) => f && !f.includes('/'));
    // Primer nivel de las rutas versionadas que estan dentro de una carpeta.
    const carpetasVersionadas = () =>
      [
        ...new Set(
          execFileSync('git', ['ls-files', '--cached'], { cwd: raiz, encoding: 'utf8' })
            .split(/\r?\n/)
            .filter((f) => f.includes('/'))
            .map((f) => f.split('/')[0]),
        ),
      ].sort();

    const PERMITIDOS = [
      '.env.example',
      '.gitattributes',
      '.gitignore',
      '.vercelignore',
      'LICENSE',
      'MIGRATION.md', // guia del script migrate:fs (package.json)
      'PROVEEDORES_DATOS.md', // lista de proveedores, CFG-21, enlazado desde README.md
      'README-DEPLOY.md', // enlazado desde README.md
      'README.md',
      'jest.config.js',
      'package-lock.json',
      'package.json',
      'tsconfig.json',
      'vercel.json',
    ];
    const CARPETAS = ['.claude', '.github', 'api', 'docs', 'prisma', 'scripts', 'src'];
    // Nombres tipicos de informes de fase o de auditoria que no deben volver a la raiz.
    const INFORME_DE_FASE =
      /^(BLOQUE|FASE|RESUMEN|AUDITORIA|AUDIT|INFORME|REPORT|STATUS|ESTADO|PLAN_|VALIDACION|VERIFICACION|CHECKLIST|IMPLEMENTATION|SUMMARY)|_(REPORT|RESUMEN|SUMMARY|STATUS|COMPLETE|COMPLETADO)\b|(report|audit|auditoria)[^/]*\.(json|html|csv|txt)$/i;

    it('ningun fichero versionado en la raiz parece un informe de fase o de auditoria', () => {
      expect(versionadosEnRaiz().filter((f) => INFORME_DE_FASE.test(f))).toEqual([]);
    });

    it('los ficheros versionados en la raiz son solo los permitidos', () => {
      expect(versionadosEnRaiz().filter((f) => !PERMITIDOS.includes(f))).toEqual([]);
    });

    it('las carpetas versionadas de primer nivel son solo las conocidas (sin _archive ni frontend-chakra)', () => {
      expect(carpetasVersionadas().filter((d) => !CARPETAS.includes(d))).toEqual([]);
    });
  });
});
