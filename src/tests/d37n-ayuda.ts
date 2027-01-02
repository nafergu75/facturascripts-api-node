// Ayuda de las pruebas d37n: el rastro caído y dos operaciones que llegan a la vez.
import { jest } from '@jest/globals';
import { prisma } from '../config/database';
import * as auditoria from '../services/auditoria.service';

/** Rechaza la grabación del rastro (de todas las acciones o solo de una), vaya dentro o fuera de la transacción. */
export function rastroCaido(soloAccion?: string): void {
  const dentro = auditoria.registrarAuditoriaEnTransaccion;
  const fuera = auditoria.registrarAuditoria;
  const cae = (accion: string) => !soloAccion || accion === soloAccion;
  jest.spyOn(auditoria, 'registrarAuditoriaEnTransaccion').mockImplementation(async (tx, linea) => {
    if (cae(linea.action)) throw new Error('rastro caído');
    await dentro(tx, linea);
  });
  // La de fuera de la transacción se traga el fallo: no graba nada y sigue.
  jest.spyOn(auditoria, 'registrarAuditoria').mockImplementation(async (linea, origen) => {
    if (!cae(linea.action)) await fuera(linea, origen);
  });
}

/**
 * Lanza las operaciones a la vez y no deja entrar a ninguna en su transacción hasta que todas han
 * llegado a ella: todas han leído ya el mismo estado de partida. Con tope, por si alguna no llega.
 * Vale también con una sola conexión: mientras esperan no tienen ninguna cogida.
 */
export async function aLaVez<T>(...operaciones: Array<() => PromiseLike<T>>): Promise<T[]> {
  const abrir = prisma.$transaction.bind(prisma) as (...a: unknown[]) => Promise<unknown>;
  let llegadas = 0;
  let dejarPasar = () => {};
  const puerta = new Promise<void>((r) => (dejarPasar = r));
  const tope = setTimeout(() => dejarPasar(), 15_000);
  const espia = jest.spyOn(prisma, '$transaction').mockImplementation((async (...a: unknown[]) => {
    if (++llegadas === operaciones.length) dejarPasar();
    await puerta;
    return abrir(...a);
  }) as never);
  try {
    return await Promise.all(operaciones.map((o) => o()));
  } finally {
    clearTimeout(tope);
    espia.mockRestore();
  }
}
