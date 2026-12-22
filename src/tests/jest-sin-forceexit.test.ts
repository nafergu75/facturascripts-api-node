// CAL-16: la suite tiene que terminar sola. forceExit tapaba cualquier conexion,
// temporizador o servidor que se quedara abierto (Jest mata el proceso sin avisar).
// Prisma lo cierra jest.cerrar-bd.ts al acabar cada fichero; si un test deja algo
// abierto, que se vea (--detectOpenHandles) en vez de esconderlo otra vez.
import { readFileSync } from 'fs';
import { join } from 'path';

const raiz = join(__dirname, '..', '..');

describe('Jest sin forceExit (CAL-16)', () => {
  it('jest.config.js no fuerza la salida', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const config = require(join(raiz, 'jest.config.js')) as { forceExit?: boolean };
    expect(config.forceExit).toBeFalsy();
  });

  it('ni los scripts de package.json ni el workflow de CI pasan --forceExit', () => {
    const pkg = JSON.parse(readFileSync(join(raiz, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
    for (const [nombre, orden] of Object.entries(pkg.scripts)) {
      expect({ nombre, forceExit: /forceExit/.test(orden) }).toEqual({ nombre, forceExit: false });
    }
    const workflow = readFileSync(join(raiz, '.github', 'workflows', 'tests.yml'), 'utf8');
    expect(workflow).not.toMatch(/forceExit/);
  });

  it('se mantiene el script de cobertura', () => {
    const pkg = JSON.parse(readFileSync(join(raiz, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
    expect(pkg.scripts['test:coverage']).toMatch(/--coverage/);
  });
});
