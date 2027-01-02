/**
 * CFG-VPROD: scripts/configurar-vercel-prod.sh debe rechazar una DATABASE_URL mal
 * pegada ANTES de enviar nada a Vercel. La validacion vive en
 * scripts/validar-database-url.sh (lee la URL por stdin, nunca la muestra).
 * Solo URLs SINTETICAS: no se ejecuta el script de produccion ni se lee su fichero.
 */
import { spawnSync } from 'child_process';
import { existsSync, readFileSync } from 'fs';
import path from 'path';

const RAIZ = path.resolve(__dirname, '..', '..');
const VALIDADOR = 'scripts/validar-database-url.sh';
const CONTRASENA = 'Sintetica-9xQ';
const BUENA = `mysql://u:${CONTRASENA}@h:4000/db?sslaccept=strict`;

function bash(): string {
  if (process.platform !== 'win32') return 'bash';
  return ['C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files\\Git\\usr\\bin\\bash.exe'].find((p) => existsSync(p)) ?? 'bash';
}

function validar(url: string) {
  const r = spawnSync(bash(), [VALIDADOR], { cwd: RAIZ, input: url, encoding: 'utf8', timeout: 30000 });
  return { codigo: r.status, salida: `${r.stdout ?? ''}${r.stderr ?? ''}` };
}

describe('CFG-VPROD validar-database-url.sh', () => {
  it('acepta una URL correcta', () => {
    const r = validar(BUENA);
    expect(r.codigo).toBe(0);
    expect(r.salida).not.toContain(CONTRASENA);
  });

  it('acepta la URL con connection_limit anadido por el script', () => {
    expect(validar(`${BUENA}&connection_limit=1`).codigo).toBe(0);
  });

  it.each([
    ['repetida dos veces (pegada concatenada)', `${BUENA}${BUENA}`],
    ['repetida con connection_limit en medio', `${BUENA}&connection_limit=1${BUENA}&connection_limit=1`],
    ['sin sslaccept=strict', `mysql://u:${CONTRASENA}@h:4000/db`],
    ['con sslaccept distinto de strict', `mysql://u:${CONTRASENA}@h:4000/db?sslaccept=accept_invalid_certs`],
    // La API tampoco arranca con estas (D49).
    ['con sslaccept repetido, el ultimo sin verificar', `${BUENA}&sslaccept=accept_invalid_certs`],
    ['con sslaccept repetido, el primero sin verificar', `mysql://u:${CONTRASENA}@h:4000/db?sslaccept=accept_invalid_certs&sslaccept=strict`],
    ['con # sin codificar en la contrasena', `mysql://u:p#${CONTRASENA}@h:4000/db?sslaccept=strict`],
    ['con dos signos ?', `mysql://u:${CONTRASENA}@h:4000/db?connection_limit=1?sslaccept=strict`],
    ['con espacio final', `${BUENA} `],
    ['con salto de linea final', `${BUENA}\n`],
    ['con retorno de carro final (fichero CRLF)', `${BUENA}\r`],
    ['con espacio inicial', ` ${BUENA}`],
    ['sin mysql:// al principio', `postgres://u:${CONTRASENA}@h:4000/db?sslaccept=strict`],
    ['vacia', ''],
  ])('rechaza la URL %s sin mostrar la contrasena', (_caso, url) => {
    const r = validar(url);
    expect(r.codigo).not.toBe(0);
    expect(r.salida).toMatch(/DATABASE_URL/);
    expect(r.salida).not.toContain(CONTRASENA);
  });

  it('configurar-vercel-prod.sh valida la URL antes de cualquier llamada a vercel', () => {
    const lineas = readFileSync(path.join(RAIZ, 'scripts/configurar-vercel-prod.sh'), 'utf8').split('\n');
    const codigo = (l: string) => !l.trim().startsWith('#');
    // validar_url_bd() es el envoltorio que pasa la URL por stdin al validador.
    expect(lineas.some((l) => codigo(l) && /^validar_url_bd\(\).*bash scripts\/validar-database-url\.sh/.test(l))).toBe(true);
    const llamadas = lineas.map((l, i) => (codigo(l) && /validar_url_bd\s+"/.test(l) ? i : -1)).filter((i) => i >= 0);
    const primerVercel = lineas.findIndex((l) => codigo(l) && (/^\s*vercel\s/.test(l) || /\|\s*vercel\s/.test(l)));
    const subida = lineas.findIndex((l) => /^subir DATABASE_URL/.test(l));
    expect(primerVercel).toBeGreaterThan(0);
    expect(subida).toBeGreaterThan(0);
    // Una antes de enlazar con Vercel (la URL ya guardada) y otra sobre lo que se va a subir.
    expect(llamadas.length).toBeGreaterThanOrEqual(2);
    expect(Math.min(...llamadas)).toBeLessThan(primerVercel);
    expect(Math.max(...llamadas)).toBeLessThan(subida);
  });
});
