/**
 * SOB-10: los scripts de package.json tienen que poder ejecutarse.
 *
 * - Cada script `ts-node <fichero>.ts` apunta a un fichero que existe y que
 *   compila con el tsconfig del proyecto (antes había scripts que ni compilaban).
 * - Cada `npx <paquete>` usa un paquete declarado en el package.json (si no,
 *   npx lo descarga de internet al vuelo).
 * - El nombre y la descripción ya no son los del antiguo BFF de FacturaScripts.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as ts from 'typescript';

const raiz = path.resolve(__dirname, '..', '..');
const pkg = JSON.parse(fs.readFileSync(path.join(raiz, 'package.json'), 'utf8')) as {
  name: string;
  description: string;
  scripts: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
};

function ficherosTsNode(): Array<{ script: string; fichero: string }> {
  const out: Array<{ script: string; fichero: string }> = [];
  for (const [script, cmd] of Object.entries(pkg.scripts)) {
    const m = /\bts-node\s+(?:--\S+\s+)*(\S+\.ts)\b/.exec(cmd);
    if (m) out.push({ script, fichero: m[1] });
  }
  return out;
}

describe('package.json del backend (SOB-10)', () => {
  it('ya no se presenta como el BFF de FacturaScripts', () => {
    expect(pkg.name).not.toMatch(/facturascripts/i);
    expect(pkg.description).not.toMatch(/facturascripts/i);
  });

  it('cada npx usa un paquete declarado', () => {
    const declarados = new Set([
      ...Object.keys(pkg.dependencies ?? {}),
      ...Object.keys(pkg.devDependencies ?? {}),
    ]);
    const sinDeclarar: string[] = [];
    for (const [script, cmd] of Object.entries(pkg.scripts)) {
      for (const m of cmd.matchAll(/\bnpx\s+(?:-\S+\s+)*([@\w][\w@/.-]*)/g)) {
        if (!declarados.has(m[1])) sinDeclarar.push(`${script}: ${m[1]}`);
      }
    }
    expect(sinDeclarar).toEqual([]);
  });

  it('cada script de ts-node apunta a un fichero que existe y compila', () => {
    const lista = ficherosTsNode();
    expect(lista.length).toBeGreaterThan(0);

    const faltan = lista.filter((x) => !fs.existsSync(path.join(raiz, x.fichero)));
    expect(faltan).toEqual([]);

    const cfgPath = path.join(raiz, 'tsconfig.json');
    const cfg = ts.readConfigFile(cfgPath, ts.sys.readFile);
    const parsed = ts.parseJsonConfigFileContent(cfg.config, ts.sys, raiz);
    const opciones: ts.CompilerOptions = { ...parsed.options, noEmit: true, rootDir: undefined };
    const raices = lista.map((x) => path.join(raiz, x.fichero));
    const programa = ts.createProgram(raices, opciones);

    const normal = (p: string) => path.resolve(p).toLowerCase();
    const objetivo = new Set(raices.map(normal));
    const errores = ts
      .getPreEmitDiagnostics(programa)
      .filter((d) => d.file && objetivo.has(normal(d.file.fileName)))
      .map((d) => {
        const { line } = d.file!.getLineAndCharacterOfPosition(d.start ?? 0);
        return `${path.relative(raiz, d.file!.fileName)}:${line + 1} ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`;
      });
    expect(errores).toEqual([]);
  }, 180_000);
});
