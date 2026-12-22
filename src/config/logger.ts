type Level = 'info' | 'warn' | 'error' | 'debug';

/**
 * Claves cuyo valor no debe llegar nunca al log (secretos y datos personales).
 * Se comparan sin mayusculas y sin guiones ni subrayados.
 */
const CLAVE_SENSIBLE = /pass(word|wd)?|contrase|token|authorization|cookie|secret|apikey|nif|iban|pfx|certificado|privatekey/i;
const PROFUNDIDAD_MAXIMA = 6;

/**
 * Copia de `valor` apta para el log (SEG-15): sustituye por '***' el valor de
 * las claves sensibles a cualquier profundidad, de un Error deja solo name,
 * code, message y stack (no sus otras propiedades: la config de axios con la
 * cabecera Authorization, el meta de Prisma...), corta en PROFUNDIDAD_MAXIMA y
 * tolera referencias circulares.
 */
export function redactar(valor: unknown, profundidad = 0, vistos: WeakSet<object> = new WeakSet()): unknown {
  if (valor === null || typeof valor !== 'object') return valor;
  if (vistos.has(valor)) return '[circular]';
  if (profundidad >= PROFUNDIDAD_MAXIMA) return '[...]';
  vistos.add(valor);
  if (valor instanceof Error) {
    const code = (valor as Error & { code?: unknown }).code;
    return { name: valor.name, ...(code !== undefined ? { code: redactar(code, profundidad + 1, vistos) } : {}), message: valor.message, stack: valor.stack };
  }
  if (Buffer.isBuffer(valor)) return `[Buffer ${valor.length} bytes]`;
  if (valor instanceof Date) return valor;
  if (Array.isArray(valor)) return valor.map((v) => redactar(v, profundidad + 1, vistos));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(valor)) {
    out[k] = CLAVE_SENSIBLE.test(k.replace(/[-_]/g, '')) ? '***' : redactar(v, profundidad + 1, vistos);
  }
  return out;
}

function log(level: Level, message: string, meta?: unknown): void {
  // En tests silenciamos todo salvo errores para no ensuciar la salida. Se mira
  // process.env y no config/env: env.ts escribe sus avisos con este logger y
  // una importacion en los dos sentidos dejaria el logger sin definir al cargar.
  if (process.env.NODE_ENV === 'test' && level !== 'error') return;

  const ts = new Date().toISOString();
  const line = `[${ts}] ${level.toUpperCase()} ${message}`;
  const fn = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log;

  if (meta !== undefined) {
    fn(line, redactar(meta));
  } else {
    fn(line);
  }
}

export const logger = {
  info: (m: string, meta?: unknown) => log('info', m, meta),
  warn: (m: string, meta?: unknown) => log('warn', m, meta),
  error: (m: string, meta?: unknown) => log('error', m, meta),
  debug: (m: string, meta?: unknown) => log('debug', m, meta),
};
