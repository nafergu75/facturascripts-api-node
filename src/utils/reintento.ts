import { Prisma } from '@prisma/client';

/** P2002 (indice unico). Con `indices`, solo si el indice que salta contiene alguno de esos textos. */
export function esClaveRepetida(e: unknown, indices?: Array<string | RegExp>): boolean {
  if (!(e instanceof Prisma.PrismaClientKnownRequestError) || e.code !== 'P2002') return false;
  if (!indices) return true;
  const target = (e.meta as { target?: unknown } | undefined)?.target;
  const texto = Array.isArray(target) ? target.join(',') : String(target ?? '');
  return indices.some((i) => (typeof i === 'string' ? texto.includes(i) : i.test(texto)));
}

/**
 * Repite la operacion (normalmente una transaccion entera) si falla por un
 * indice unico: dos procesos a la vez han sacado el mismo numero o codigo. Con
 * `indices`, solo ante esos indices; el resto de errores sale tal cual. Como
 * mucho `intentos` repeticiones (3 por defecto).
 */
export async function conReintento<T>(fn: () => Promise<T>, opciones: { indices?: Array<string | RegExp>; intentos?: number } = {}): Promise<T> {
  const max = opciones.intentos ?? 3;
  for (let intento = 0; ; intento++) {
    try {
      return await fn();
    } catch (e) {
      if (!esClaveRepetida(e, opciones.indices) || intento >= max) throw e;
    }
  }
}

/**
 * Codigos con los que MySQL o TiDB abortan una transaccion que se puede repetir
 * entera (no ha confirmado nada): 1213 interbloqueo; y de TiDB, 9007 conflicto
 * de escritura, 8022 y 8002 «repite la transaccion», 8028 cambio de esquema en
 * vivo. No estan el 1205 (espera de bloqueo agotada: cada intento puede esperar
 * 50 s; ver esEsperaDeBloqueo en errores-bd) ni el 8027.
 */
const CODIGOS_REPETIBLES = new Set(['1213', '9007', '8022', '8002', '8028']);
/**
 * Lo mismo, en el texto de un error que llega sin codigo. El numero solo cuenta
 * como codigo del error («code: 9007», «Code: `9007`», «ERROR HY000 (9007)»), no
 * suelto: un id o un importe con 9007 no es un choque.
 */
const TEXTO_REPETIBLE =
  /\b(?:code|error)\b[^\d\n]{0,12}(?:1213|9007|8022|8002|8028)\b|\((?:1213|9007|8022|8002|8028)\)|Write conflict|Deadlock found|Information schema is changed/i;

/**
 * Conflicto de escritura o interbloqueo: la base de datos ha abortado esta
 * transaccion para dejar pasar a otra. En una consulta normal es P2034; en una
 * directa ($queryRaw, un SELECT ... FOR UPDATE), P2010 con el codigo en
 * meta.code. Prisma solo convierte el 1213 en P2034: los de TiDB llegan como
 * P2010 o, en una consulta normal o en el COMMIT, como error sin codigo
 * (PrismaClientUnknownRequestError) con el codigo en el texto. Solo errores de
 * Prisma: un Error cualquiera con ese texto no lo es.
 */
export function esConflictoEscritura(e: unknown): boolean {
  if (e instanceof Prisma.PrismaClientUnknownRequestError) return TEXTO_REPETIBLE.test(e.message);
  if (!(e instanceof Prisma.PrismaClientKnownRequestError)) return false;
  if (e.code === 'P2034') return true;
  if (e.code !== 'P2010') return false;
  const meta = e.meta as { code?: unknown; message?: unknown } | undefined;
  // Con codigo, manda el codigo; sin el, el texto.
  if (meta?.code !== undefined && meta.code !== null) return CODIGOS_REPETIBLES.has(String(meta.code));
  return TEXTO_REPETIBLE.test(`${e.message} ${typeof meta?.message === 'string' ? meta.message : ''}`);
}

/**
 * Repite una transaccion entera que ha chocado con otra a la vez (no ha grabado
 * nada). Espera un poco, distinto cada vez, para que las dos no vuelvan a
 * chocar. Si sigue chocando, sale el error original (503: base de datos ocupada).
 */
export async function conReintentoConflicto<T>(fn: () => Promise<T>, intentos = 5): Promise<T> {
  for (let intento = 0; ; intento++) {
    try {
      return await fn();
    } catch (e) {
      if (!esConflictoEscritura(e) || intento >= intentos) throw e;
      await new Promise((r) => setTimeout(r, 20 + Math.random() * 60 * (intento + 1)));
    }
  }
}
