/**
 * Reglas del usuario demo@empresa.com que crea prisma/seed.ts (AUT-08). Aparte
 * del seed para poder probarlas sin base de datos.
 */

type Entorno = Partial<Record<'NODE_ENV' | 'VERCEL' | 'DATABASE_URL' | 'SEED_DEMO_PASSWORD' | 'SEED_RESET_DEMO', string>>;

/** Hosts que se dan por maquina local (incluido Docker en el mismo equipo). */
const HOSTS_LOCALES = new Set(['localhost', '127.0.0.1', '::1', '[::1]', 'host.docker.internal', 'db', 'mysql']);

/** ¿DATABASE_URL apunta a una base de esta maquina? Sin URL o ilegible: no. */
export function esBaseDeDatosLocal(url: string | undefined): boolean {
  if (!url) return false;
  try {
    return HOSTS_LOCALES.has(new URL(url).hostname.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * Contrasena del usuario demo: SEED_DEMO_PASSWORD (12 o mas) y, solo contra
 * una base local fuera de produccion y de Vercel, 'demo1234'. Mira el host de
 * DATABASE_URL y no solo NODE_ENV: lanzar el seed en un portatil con
 * NODE_ENV=development contra la base de produccion ya no le pone la publica.
 */
export function contrasenaDemo(env: Entorno = process.env): string {
  const definida = env.SEED_DEMO_PASSWORD;
  if (definida) {
    if (definida.length < 12) throw new Error('SEED_DEMO_PASSWORD debe tener al menos 12 caracteres.');
    return definida;
  }
  if (env.NODE_ENV === 'production' || env.VERCEL || !esBaseDeDatosLocal(env.DATABASE_URL)) {
    throw new Error('Define SEED_DEMO_PASSWORD: fuera de una base local la contrasena por defecto (publica) no se usa.');
  }
  return 'demo1234';
}

/**
 * Guarda de los scripts de datos de prueba (scripts/seed-demo-data.ts borra las
 * facturas de 'Empresa Demo'; scripts/seed-test-data.ts crea una empresa):
 * abortan en produccion, en Vercel o si DATABASE_URL no es una base local
 * (SOB-01).
 */
export function exigirBaseDeDesarrollo(env: Entorno = process.env): void {
  if (env.NODE_ENV === 'production' || env.VERCEL) {
    throw new Error('Script de datos de prueba: no se ejecuta en produccion ni en Vercel.');
  }
  if (!esBaseDeDatosLocal(env.DATABASE_URL)) {
    throw new Error('Script de datos de prueba: DATABASE_URL debe apuntar a una base local (localhost o 127.0.0.1).');
  }
}

/**
 * Lo que el seed cambia en demo@empresa.com si ya existe. Por defecto nada: re-
 * ejecutarlo no le pisa la contrasena ni reactiva la cuenta si el propietario
 * la desactivo. Con SEED_RESET_DEMO=1 se repone a proposito.
 */
export function actualizacionDemo(env: Entorno, passwordHash: string): { isActive?: true; passwordHash?: string } {
  return env.SEED_RESET_DEMO === '1' ? { isActive: true, passwordHash } : {};
}
