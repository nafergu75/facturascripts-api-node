/**
 * Trabajo en segundo plano despues de responder (plan VERI*FACTU F3, B3).
 *
 * En Vercel, la funcion se congela al enviar la respuesta salvo que se le pase
 * la promesa a `waitUntil`. Es lo mismo que hace `@vercel/functions`, en linea
 * para no añadir la dependencia: el contexto de la peticion esta en
 * globalThis[Symbol.for('@vercel/request-context')]. Sin contexto (local,
 * tests) la promesa sigue sola.
 *
 * La promesa nunca rechaza: un fallo se deja en el log y ya. Nunca retrasa ni
 * rompe la respuesta.
 */
import { logger } from './logger';

const CONTEXTO_VERCEL = Symbol.for('@vercel/request-context');

type ContextoVercel = { get?: () => { waitUntil?: (p: Promise<unknown>) => void } | undefined };

/** Lo que sigue en marcha (para que los tests puedan esperarlo). */
const enMarcha = new Set<Promise<void>>();

function waitUntil(p: Promise<void>): void {
  try {
    const ctx = (globalThis as Record<symbol, ContextoVercel | undefined>)[CONTEXTO_VERCEL];
    ctx?.get?.()?.waitUntil?.(p);
  } catch {
    // Sin contexto usable: la promesa sigue sola.
  }
}

/**
 * Lanza `tarea` sin esperarla. `que` sale en el log si falla (sin datos de
 * clientes ni secretos). La tarea empieza en el siguiente tick: nunca dentro de
 * la peticion que la lanza.
 */
export function segundoPlano(que: string, tarea: () => Promise<unknown>): void {
  const p: Promise<void> = new Promise<void>((resolve) => setImmediate(resolve))
    .then(tarea)
    .then(
      () => undefined,
      (e) => {
        logger.error(`[segundo plano] ${que} ha fallado`, { detalle: String((e as Error)?.message ?? e) });
      },
    )
    .finally(() => {
      enMarcha.delete(p);
    });
  enMarcha.add(p);
  waitUntil(p);
}

/** Solo para tests: espera a que acabe todo lo lanzado en segundo plano. */
export async function esperarSegundoPlano(): Promise<void> {
  while (enMarcha.size) await Promise.all([...enMarcha]);
}
