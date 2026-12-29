import { HttpError, badRequest } from '../../utils/http-errors';

/**
 * Los errores que impiden presentar el 190 nombran a cada trabajador (y a su
 * conyuge) con su NIF: son datos de la plantilla. Quien marca el 190 desde
 * Impuestos sin permiso de Nominas recibe solo cuantos hay y donde se corrigen
 * (bloque 7, A2). Con Nominas, y en los demas modelos, el error pasa tal cual.
 */
export async function sinErroresDePlantilla<T>(codigo: string, veNominas: boolean, accion: () => Promise<T>): Promise<T> {
  try {
    return await accion();
  } catch (e) {
    const errores = (e as HttpError | undefined)?.details as { errores?: unknown } | undefined;
    if (codigo !== '190' || veNominas || !(e instanceof HttpError) || e.statusCode !== 400 || !Array.isArray(errores?.errores)) throw e;
    const n = errores.errores.length;
    throw badRequest(
      `Al 190 le ${n === 1 ? 'falta 1 dato' : `faltan ${n} datos`} por corregir antes de marcarlo como presentado. Son datos de los trabajadores: los ve y los corrige quien tiene permiso de Nóminas (Fiscalidad > Modelo 190).`,
      { erroresOcultos: n },
    );
  }
}
