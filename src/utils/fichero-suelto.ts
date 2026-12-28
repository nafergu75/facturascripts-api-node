import { logger } from '../config/logger';
import { deleteObject } from './storage';

/**
 * D37: la operación se ha deshecho (también si lo que falla es su rastro) y su fichero ya estaba
 * subido, porque la subida va antes de la transacción: se borra para no dejarlo suelto.
 *
 * Solo si consta que ninguna fila lo usa: si la conexión se cortó al confirmar, los datos pueden
 * haber quedado guardados y el fichero hace falta. Nunca lanza: al cliente le llega el error de la
 * operación. Se llama siempre FUERA de la transacción.
 */
export async function borrarFicheroSuelto(ref: string, filasQueLoUsan: () => Promise<number>): Promise<void> {
  try {
    if ((await filasQueLoUsan()) === 0) await deleteObject(ref);
  } catch (e) {
    logger.warn('[almacen] No se ha podido borrar el fichero de una operación que no se guardó', { error: (e as { name?: string })?.name ?? 'Error' });
  }
}
