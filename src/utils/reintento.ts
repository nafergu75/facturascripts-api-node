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
 * Conflicto de escritura o interbloqueo: la base de datos ha abortado esta
 * transaccion para dejar pasar a otra. En una consulta normal es P2034; en una
 * directa ($queryRaw, un SELECT ... FOR UPDATE), P2010 con el codigo 1213.
 */
export function esConflictoEscritura(e: unknown): boolean {
  if (!(e instanceof Prisma.PrismaClientKnownRequestError)) return false;
  return e.code === 'P2034' || (e.code === 'P2010' && String((e.meta as { code?: unknown } | undefined)?.code) === '1213');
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
