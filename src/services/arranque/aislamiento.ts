import { Prisma } from '@prisma/client';
import { OPCIONES_TX } from '../puestaEnMarcha/asientosEnBloque';

/**
 * Opciones de las transacciones que bloquean la fila de la carga (SELECT ... FOR UPDATE)
 * y despues la releen con una lectura normal: aplicar una fase, deshacer y los guardados
 * del seguimiento (B8-TIDB-04).
 *
 * En TiDB una lectura normal ve la foto del INICIO de la transaccion: la llamada que
 * espera el bloqueo no veria el cursor que la otra acaba de avanzar (repetiria la fase)
 * ni el resumen que acaba de guardar (lo pisaria). Con READ COMMITTED cada lectura ve lo
 * ultimo confirmado. Mismo patron que AISLAMIENTO_CIERRE (cierreEjercicio.service).
 */
export const AISLAMIENTO_CARGA = { ...OPCIONES_TX, isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted };
