/**
 * README-DEPLOY: la guia de despliegue y operacion tiene las secciones
 * obligatorias, documenta todas las variables de entorno que usa la API y no
 * lleva ningun secreto (ni URL con credenciales). Solo lee ficheros.
 */
import { readFileSync } from 'fs';
import { join } from 'path';

const RAIZ = join(__dirname, '..', '..');
const leer = (f: string) => readFileSync(join(RAIZ, f), 'utf8');

const README = leer('README-DEPLOY.md');
const TITULOS = README.split(/\r?\n/).filter((l) => /^#{1,3} /.test(l)).map((l) => l.replace(/^#+ /, '').trim());

describe('README-DEPLOY.md: secciones obligatorias', () => {
  const OBLIGATORIAS = [
    'Orden de despliegue',
    'Cómo revertir',
    'Vista previa del backend',
    'Variables de entorno',
    'Rotación de secretos',
    'Restauración de copias',
    'Qué presenta la app y qué solo genera',
    'Limitaciones conocidas',
    'Tests',
    'Scripts de operación',
    'Rescate de administrador',
    'Criterios de permisos y decisiones aplazadas',
    'Seguridad y conformidad',
  ];
  it.each(OBLIGATORIAS)('tiene la sección «%s»', (titulo) => {
    expect(TITULOS.some((t) => t === titulo || t.startsWith(`${titulo} `) || t.startsWith(`${titulo}:`))).toBe(true);
  });

  it('documenta todas las variables de .env.example', () => {
    const nombres = new Set<string>();
    for (const linea of leer('.env.example').split(/\r?\n/)) {
      const m = /^#?\s*([A-Z][A-Z0-9_]{2,})=/.exec(linea);
      if (m) nombres.add(m[1]);
    }
    expect(nombres.size).toBeGreaterThan(10);
    const faltan = [...nombres].filter((n) => !README.includes(`\`${n}\``));
    expect(faltan).toEqual([]);
  });

  it('documenta las variables que lee src/config/env.ts', () => {
    const env = leer('src/config/env.ts');
    const nombres = new Set<string>();
    for (const m of env.matchAll(/^\s{2}([A-Z][A-Z0-9_]{2,}):/gm)) nombres.add(m[1]);
    for (const m of env.matchAll(/(?:fuente|vars)\.([A-Z][A-Z0-9_]{2,})/g)) nombres.add(m[1]);
    expect(nombres.has('JWT_SECRET')).toBe(true);
    const faltan = [...nombres].filter((n) => !README.includes(`\`${n}\``));
    expect(faltan).toEqual([]);
  });

  it('recoge las reglas de produccion y los scripts reales', () => {
    for (const texto of [
      'sslaccept=strict',
      '32 caracteres',
      'scripts/rotar-encryption-key.ts',
      '--simular',
      'scripts/rescatar-admin.ts',
      'scripts/aplicar-esquema-prod.sh',
      'scripts/aplicar-arreglos-datos.sh',
      'pentest',
      '/health/detalle',
      // Vista previa (bloque 7, B5) y almacen por entorno (B4).
      'VERCEL_ENV=preview',
      'vercel env ls',
      'Nunca la de producción',
      'selectorAlmacen',
      // Lo que la revision de la tanda B encontro mal contado.
      'enseña el servidor (no el nombre de la base)',
      'genera `JWT_SECRET` y `ENCRYPTION_KEY` nuevas',
      'SEED_DEMO_PASSWORD',
      'preview/',
      'development/',
      // D30: nombrar administrador global cambia la contraseña y cierra sesiones.
      'script:hacer-admin-global',
      '**contraseña provisional nueva**',
      '**cierra todas sus sesiones**',
      'enseña el nombre y el host de la base',
    ]) {
      expect(README).toContain(texto);
    }
  });
});

describe('README-DEPLOY.md: criterios decididos por el propietario el 28-12-2026', () => {
  /** El texto de la sección, de su título al siguiente título del mismo nivel. */
  const seccion = (() => {
    const desde = README.indexOf('## Criterios de permisos y decisiones aplazadas');
    if (desde < 0) return '';
    const hasta = README.indexOf('\n## ', desde + 1);
    return README.slice(desde, hasta < 0 ? undefined : hasta);
  })();

  it('la sección lleva la fecha y dice que son decisiones del propietario', () => {
    expect(seccion).toContain('28-12-2026');
    expect(seccion).toContain('decisión del propietario');
  });

  it.each([
    ['D32', 'El administrador global puede todo'],
    ['D32', 'marcar como listas las cuentas anuales de cualquier empresa'],
    ['D35', 'crear asientos al conciliar'],
    ['D35', 'archivo de documentos'],
    ['D35', 'salvo los PDF de nóminas'],
    ['D35', 'datos legales'],
    ['D47', 'perfil de solo lectura'],
    ['D47', 'Puesta en marcha'],
  ])('recoge el criterio de %s: «%s»', (id, frase) => {
    expect(seccion).toContain(id);
    expect(seccion).toContain(frase);
  });

  it.each([
    ['D7', 'lector antiguo de gastos'],
    ['D29', 'contraseña provisional'],
    ['D42', 'intentos rechazados'],
    ['D44', 'rastro de plataforma'],
    ['D50', 'NIF único'],
  ])('%s figura como «no se hace ahora», con su motivo', (id, frase) => {
    const desde = seccion.indexOf('### No se hace ahora');
    expect(desde).toBeGreaterThan(-1);
    const aplazadas = seccion.slice(desde);
    const linea = aplazadas.split(/\r?\n(?=- )/).find((l) => l.startsWith(`- **${id}.`)) ?? '';
    expect(linea).toContain(frase);
    expect(linea).toContain('Motivo:');
  });

  it('no promete seguridad total', () => {
    expect(seccion).not.toMatch(/100 ?% segur|totalmente segur|seguridad total|sin ningún riesgo/i);
  });
});

describe('README-DEPLOY.md: lo que dice de las vistas previas coincide con el repositorio', () => {
  it('«no hay vistas previas automáticas»: vercel.json solo despliega main', () => {
    expect(README).toContain('**Hoy no hay vistas previas automáticas**');
    expect(JSON.parse(leer('vercel.json')).git.deploymentEnabled).toEqual({ '**': false, main: true });
  });

  it('la tabla del almacen describe lo que hace selectorAlmacen', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { selectorAlmacen } = require('../utils/storage') as typeof import('../utils/storage');
    const con = (VERCEL_ENV?: string) => selectorAlmacen({ BLOB_READ_WRITE_TOKEN: 't', ...(VERCEL_ENV ? { VERCEL_ENV } : {}) } as NodeJS.ProcessEnv).prefijo;
    expect([con('production'), con('preview'), con('development'), con()]).toEqual(['', 'preview/', 'development/', '']);
    for (const fila of ['| `VERCEL_ENV=production` | Vercel Blob, en la raíz', '| `VERCEL_ENV=preview` | Vercel Blob, bajo `preview/`', '| `VERCEL_ENV=development` | Vercel Blob, bajo `development/`']) {
      expect(README).toContain(fila);
    }
  });

  it('lo que dice de los scripts es lo que hacen', () => {
    // rescatar-admin enseña el servidor, no la base.
    expect(leer('src/services/rescateAdmin.service.ts')).toMatch(/hostname/);
    expect(README).not.toContain('enseña servidor y base');
    // hacer-admin-global: lo que promete el README lo hace el servicio, no SQL suelto.
    const adminGlobal = leer('src/services/adminGlobalScript.service.ts');
    for (const trozo of ["'script:hacer-admin-global'", "'UPDATE_USUARIO'", 'descripcionBaseDeDatos', 'caducidadContrasenaProvisional', '$transaction']) {
      expect(adminGlobal).toContain(trozo);
    }
    expect(leer('scripts/hacer-admin-global.sh')).not.toContain('prisma db execute');
    // configurar-vercel-prod hace mas que subir variables.
    const sh = leer('scripts/configurar-vercel-prod.sh');
    for (const trozo of ['db push', 'seed', '--force']) expect(sh).toContain(trozo);
    // No se pide mandar un secreto de produccion a una vista previa.
    expect(README).not.toMatch(/`CRON_SECRET` de producción da 401/);
  });

  it('la guia de secretos no manda marcar las variables de produccion para Preview', () => {
    expect(leer('docs/SEGURIDAD_Y_SECRETOS.md')).not.toMatch(/\*Production\* y \*Preview\*/);
  });
});

describe('README-DEPLOY.md: sin secretos', () => {
  const PATRONES: Array<[string, RegExp]> = [
    ['URL de base de datos con usuario y contraseña', /\b(?:mysql|mariadb|postgres(?:ql)?|mongodb(?:\+srv)?|redis):\/\/[^\s:@/'"`]+:[^\s@/'"`]+@/i],
    ['clave sk- (Anthropic u OpenAI)', /\bsk-(?:ant-)?[A-Za-z0-9_-]{8,}/],
    ['clave de AWS', /\bAKIA[0-9A-Z]{16}\b/],
    ['clave privada', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
    ['token de Vercel Blob', /vercel_blob_rw_[A-Za-z0-9]{6,}/i],
    ['token de GitHub', /\bgh[pousr]_[A-Za-z0-9]{20,}/],
    ['secreto hexadecimal de 32 bytes', /\b[0-9a-fA-F]{64}\b/],
    ['Bearer con un valor literal', /Bearer\s+(?!\$|<)[A-Za-z0-9._~+/=-]{16,}/],
    ['contraseña demo publicada', /demo1234/],
  ];
  it.each(PATRONES)('no contiene %s', (_nombre, patron) => {
    expect(patron.test(README)).toBe(false);
  });

  it('los patrones detectan lo que deben (control del propio test)', () => {
    // Ejemplos sinteticos, montados por partes para que ningun escaner de secretos los tome por reales.
    const ejemplos = [
      ['mysql://usuario', 'contrasena@host:4000/conta'].join(':'),
      ['sk', 'ant', 'api03', 'abcdefghij'].join('-'),
      'AKIA' + 'X'.repeat(16),
      ['-----BEGIN RSA', 'PRIVATE KEY-----'].join(' '),
      ['vercel', 'blob', 'rw', 'abcdef123'].join('_'),
      'ghp' + '_' + 'x'.repeat(24),
      'a'.repeat(64),
      'Bearer ' + 'x'.repeat(20),
      'demo' + '1234',
    ];
    PATRONES.forEach(([, patron], i) => expect(patron.test(ejemplos[i])).toBe(true));
    // Lo que el README si puede llevar.
    expect(PATRONES[0][1].test('mysql://root@127.0.0.1:3306/conta_test')).toBe(false);
    expect(PATRONES[7][1].test('Bearer $CRON_SECRET')).toBe(false);
  });
});
