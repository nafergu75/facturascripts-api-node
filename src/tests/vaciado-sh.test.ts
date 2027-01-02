/**
 * Lo que hace scripts/vaciar-produccion.sh antes de lanzar el vaciado: leer la
 * clave de Vercel Blob que se pega, comprobar la conexion, elegir los
 * administradores y pasar la contrasena de la prueba de acceso. Con un npx de
 * mentira que solo apunta con que lo llaman: no se conecta a nada.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { spawnSync } from 'child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import * as os from 'os';
import * as path from 'path';

const RAIZ = path.resolve(__dirname, '..', '..');
const barras = (p: string) => p.split(path.sep).join('/');
const LOCAL = 'mysql://root@127.0.0.1:3397/conta_vaciar_x';
const FUERA = 'mysql://usr4AbCd:ClaveFalsa99@gateway99.prod.invalid:4000/conta';

let tmp = '';

function bash(): string {
  if (process.platform !== 'win32') return 'bash';
  return ['C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files\\Git\\usr\\bin\\bash.exe'].find((p) => existsSync(p)) ?? 'bash';
}

/** Lanza el .sh con lo tecleado en `entrada`. `llamadas`: con que se ha llamado al vaciado. */
function lanzar(args: string[], entrada: string, url = LOCAL): { codigo: number | null; salida: string; llamadas: Array<{ orden: string; blob: string; clave: string; conservar: string }> } {
  const registro = path.join(tmp, 'llamadas.txt');
  rmSync(registro, { force: true });
  const envProd = path.join(tmp, 'prod.env');
  writeFileSync(envProd, `DATABASE_URL="${url}"\r\n`);
  const env: NodeJS.ProcessEnv = { ...process.env, ENV_PROD: barras(envProd), COPIA_DIR: barras(tmp), REGISTRO: registro };
  for (const v of ['BLOB_READ_WRITE_TOKEN', 'ENV_BLOB', 'VACIADO_ALMACEN_DISCO', 'DATABASE_URL']) delete env[v];
  const rutas = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
  env[rutas] = `${path.join(tmp, 'bin')}${path.delimiter}${env[rutas] ?? ''}`;
  const r = spawnSync(bash(), ['scripts/vaciar-produccion.sh', ...args], { cwd: RAIZ, input: entrada, env, encoding: 'utf8', timeout: 60_000 });
  const llamadas = existsSync(registro) ? readFileSync(registro, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
  return { codigo: r.status, salida: `${r.stdout ?? ''}${r.stderr ?? ''}`, llamadas };
}

beforeAll(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), 'vaciado-sh-'));
  mkdirSync(path.join(tmp, 'bin'));
  // Apunta la llamada desde node, que es quien recibe de verdad las variables, y escribe el plan con dos administradores.
  writeFileSync(
    path.join(tmp, 'npx.js'),
    `const fs = require('fs'); const a = process.argv.slice(2); const tras = (o) => (a.includes(o) ? a[a.indexOf(o) + 1] : '');
fs.appendFileSync(process.env.REGISTRO, JSON.stringify({ orden: a[a.findIndex((x) => x.endsWith('vaciar-produccion.ts')) + 1], blob: process.env.BLOB_READ_WRITE_TOKEN || '', clave: process.env.VACIADO_CLAVE || '', conservar: tras('--conservar') }) + '\\n');
if (tras('--plan')) fs.writeFileSync(tras('--plan'), 'ADMIN|a1|demo@x.test|si\\nADMIN|a2|jefe@x.test|si\\nPARADAS|0\\n');`,
  );
  const npx = path.join(tmp, 'bin', 'npx');
  writeFileSync(npx, `#!/usr/bin/env bash\nexec node "${barras(path.join(tmp, 'npx.js'))}" "$@"\n`);
  chmodSync(npx, 0o755);
});

afterAll(() => {
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

describe('vaciar-produccion.sh: la clave de Vercel Blob', () => {
  it('vale pegada sola, entre comillas o con su nombre delante', () => {
    for (const pegado of ['vercel_blob_rw_prueba', '"vercel_blob_rw_prueba"', "'vercel_blob_rw_prueba'", 'BLOB_READ_WRITE_TOKEN="vercel_blob_rw_prueba"', '  BLOB_READ_WRITE_TOKEN=vercel_blob_rw_prueba ']) {
      const r = lanzar([], `${pegado}\n`);
      expect([pegado, r.llamadas.map((l) => [l.orden, l.blob])]).toEqual([pegado, [['simular', 'vercel_blob_rw_prueba']]]);
      expect(r.salida).not.toContain('vercel_blob_rw_prueba');
    }
  });

  it('si lo pegado no es la clave, --borrar se para; la simulación sigue sin los ficheros', () => {
    const borrar = lanzar(['--borrar'], 'otra-cosa\n2\nBORRAR TODO\n\n');
    expect(borrar.salida).toContain('No se ha borrado nada');
    expect(borrar.llamadas).toEqual([]);
    expect(borrar.codigo).not.toBe(0);

    const simular = lanzar([], 'otra-cosa\n');
    expect(simular.llamadas.map((l) => [l.orden, l.blob])).toEqual([['simular', '']]);
  });

  it('sin clave, el aviso de antes de borrar dice que los ficheros se quedan', () => {
    const sin = lanzar(['--borrar'], '\n2\nno\n');
    expect(sin.salida).toContain('Los ficheros guardados NO se borran');
    expect(sin.salida).not.toContain('y en sus ficheros');
    const con = lanzar(['--borrar'], 'vercel_blob_rw_prueba\n2\nno\n');
    expect(con.salida).toContain('y en sus ficheros');
    expect(con.salida).not.toContain('NO se borran');
    for (const r of [sin, con]) expect(r.llamadas.map((l) => l.orden)).toEqual(['simular']);
  });
});

describe('vaciar-produccion.sh: la conexión', () => {
  it('fuera de este equipo exige el certificado verificado, como la app; en local no', () => {
    for (const url of [FUERA, `${FUERA}?sslaccept=accept_invalid_certs`, `${FUERA}?sslaccept=strict&sslaccept=strict`]) {
      const r = lanzar([], '\n', url);
      expect([url, r.llamadas, r.codigo]).toEqual([url, [], 2]);
      expect(r.salida).toContain('sslaccept');
      expect(r.salida).not.toMatch(/usr4AbCd|ClaveFalsa99|gateway99/);
    }
    expect(lanzar([], '\n', `${FUERA}?sslaccept=strict`).llamadas).toHaveLength(1);
    for (const url of [LOCAL, 'mysql://root@localhost/conta_vaciar_x']) expect(lanzar([], '\n', url).llamadas).toHaveLength(1);
    // «127.0.0.1» en la contraseña no la hace local.
    expect(lanzar([], '\n', 'mysql://u:127.0.0.1@gateway99.prod.invalid:4000/conta').llamadas).toEqual([]);
  });
});

describe('vaciar-produccion.sh: administradores y prueba de acceso', () => {
  it('se queda solo el que se elige, y avisa de a qué tiene acceso cada uno', () => {
    const r = lanzar(['--borrar'], '\n2\nBORRAR TODO\n\n');
    expect(r.salida).toContain('1) demo@x.test');
    expect(r.salida).toContain('Cada uno de los que se queden podrá entrar en todas las empresas');
    expect(r.salida).toContain('Se quedan solo estos administradores: jefe@x.test\n');
    expect(r.llamadas.map((l) => [l.orden, l.conservar])).toEqual([['simular', ''], ['borrar', 'a2']]);
  });

  it('la contraseña llega tal cual, también si empieza por una barra', () => {
    for (const clave of ['/Hola1234', 'ab=/cd12', 'Hola/1234', 'ñandú 12$']) {
      const r = lanzar(['--comprobar'], `\n\n${clave}\n`);
      expect(r.llamadas.filter((l) => l.orden === 'acceso').map((l) => l.clave)).toEqual([clave]);
      expect(r.salida).not.toContain(clave);
    }
  });
});
