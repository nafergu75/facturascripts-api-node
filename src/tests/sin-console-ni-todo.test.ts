/**
 * SOB-14: el backend escribe en el log solo a traves de config/logger.ts, que
 * pone nivel y fecha y redacta secretos y datos personales (SEG-15). Un
 * console.* suelto se salta esa redaccion. Ademas, los textos que devuelve la
 * API (mensajes de error, fichas, documentacion) no llevan marcas de
 * programador como «TODO» ni «pendiente de implementar».
 *
 * Se recorre src/ entero salvo los tests y el propio logger. Los scripts de
 * scripts/ quedan fuera: son herramientas de consola.
 */
import fs from 'fs';
import path from 'path';

const SRC = path.join(__dirname, '..');
const LOGGER = path.join(SRC, 'config', 'logger.ts');
const TESTS = path.join(SRC, 'tests');

function ficheros(dir: string, extensiones: string[]): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const ruta = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (ruta !== TESTS) out.push(...ficheros(ruta, extensiones));
    } else if (extensiones.includes(path.extname(e.name)) && ruta !== LOGGER) {
      out.push(ruta);
    }
  }
  return out;
}

/** Lineas de codigo (sin las de comentario) que cumplen `re`, como «fichero:linea». */
function buscar(extensiones: string[], re: RegExp): string[] {
  const hallados: string[] = [];
  for (const f of ficheros(SRC, extensiones)) {
    fs.readFileSync(f, 'utf8')
      .split('\n')
      .forEach((linea, i) => {
        const t = linea.trim();
        if (t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')) return;
        const codigo = path.extname(f) === '.json' ? linea : linea.replace(/\s\/\/.*$/, '');
        if (re.test(codigo)) hallados.push(`${path.relative(SRC, f).replace(/\\/g, '/')}:${i + 1}`);
      });
  }
  return hallados;
}

describe('SOB-14 sin console.* fuera del logger', () => {
  it('ningun fichero de src/ (salvo tests y config/logger.ts) usa console.*', () => {
    expect(buscar(['.ts'], /\bconsole\s*\.\s*(log|error|warn|info|debug|trace|dir|table)\b/)).toEqual([]);
  });
});

describe('SOB-14 sin TODO en los textos de la API', () => {
  // Un literal de texto ('...', "..." o `...`) que contiene la marca.
  const literalCon = (marca: string): RegExp => new RegExp(`(['"\`])(?:(?!\\1).)*${marca}(?:(?!\\1).)*\\1`, 'i');

  it('ningun texto lleva «TODO» o «FIXME»', () => {
    expect(buscar(['.ts', '.json'], new RegExp(literalCon('\\b(?:TODO|FIXME)\\b').source))).toEqual([]);
  });

  it('ningun texto dice «pendiente de implementar» o «no implementado»', () => {
    expect(buscar(['.ts', '.json'], literalCon('(?:pendientes? de implementa|no implementad|not implemented)'))).toEqual([]);
  });
});
