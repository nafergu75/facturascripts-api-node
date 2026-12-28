/**
 * D22: lo que enseña «Traer la contabilidad de 2026» a quien tiene Contabilidad y NO Nóminas. El
 * sumas y saldos de la gestoría trae una 465 por trabajador, casi siempre con su nombre: van en
 * una sola fila. El análisis y lo guardado no cambian; se aplica al responder (el controlador).
 */
import { fundirFilas, type LectorContable } from '../nominas/lecturaAgrupada';
import type { VistaCarga } from './analisis.service';

/** El resumen de la carga para ese lector: las 465 y 460 que cambian frente a la carga vigente, en una fila. */
export function vistaParaLector<V extends VistaCarga | null>(vista: V, lector: LectorContable): V {
  if (!vista?.repeticion || lector.verNominas) return vista;
  const antes = vista.repeticion.diferencias;
  const diferencias = fundirFilas(antes, { cuenta: 'subcuenta', nombre: 'nombre', importes: ['anterior', 'nuevo', 'diferencia', 'movimientos2027'] });
  const totalDiferencias = vista.repeticion.totalDiferencias - (antes.length - diferencias.length);
  return { ...vista, repeticion: { ...vista.repeticion, diferencias, totalDiferencias } };
}
