/**
 * D22: lo que enseña «Traer la contabilidad de 2026» a quien tiene Contabilidad y NO Nóminas. El
 * sumas y saldos de la gestoría trae una 465 por trabajador, casi siempre con su nombre: van en
 * una sola fila. El análisis y lo guardado no cambian; se aplica al responder (el controlador).
 */
import { cuentaAgregada, fundirFilas, nombreOficial, type LectorContable } from '../nominas/lecturaAgrupada';
import type { VistaCarga } from './analisis.service';
import type { PuntoComprobacion } from './comprobaciones';

/**
 * El detalle de un punto son textos que empiezan por la subcuenta («4650001 Nombre (-1.500,00 €)...»):
 * los de los trabajadores se cambian por una sola línea por cuenta, sin nombre ni importe.
 */
function sinTrabajadores(detalle: string[]): string[] {
  const puestas = new Set<string>();
  return detalle.flatMap((texto) => {
    const cuenta = /^\d+/.exec(texto)?.[0] ?? '';
    const grupo = cuentaAgregada(cuenta);
    if (grupo === cuenta) return [texto];
    if (puestas.has(grupo)) return [];
    puestas.add(grupo);
    return [`${grupo} ${nombreOficial(grupo)}: el detalle por trabajador está en Nóminas.`];
  });
}

/** Las comprobaciones de la carga para ese lector, sin el saldo de cada trabajador. */
export function comprobacionesParaLector<C extends { puntos: PuntoComprobacion[] } | null>(c: C, lector: LectorContable): C {
  if (!c || lector.verNominas) return c;
  return { ...c, puntos: c.puntos.map((p) => (p.detalle ? { ...p, detalle: sinTrabajadores(p.detalle) } : p)) };
}

/** El resumen de la carga para ese lector: también las 465 y 460 que cambian frente a la carga vigente, en una fila. */
export function vistaParaLector<V extends VistaCarga | null>(vista0: V, lector: LectorContable): V {
  if (!vista0 || lector.verNominas) return vista0;
  const vista = { ...vista0, comprobaciones: comprobacionesParaLector(vista0.comprobaciones, lector) };
  if (!vista.repeticion) return vista;
  const antes = vista.repeticion.diferencias;
  const diferencias = fundirFilas(antes, { cuenta: 'subcuenta', nombre: 'nombre', importes: ['anterior', 'nuevo', 'diferencia', 'movimientos2027'] });
  const totalDiferencias = vista.repeticion.totalDiferencias - (antes.length - diferencias.length);
  return { ...vista, repeticion: { ...vista.repeticion, diferencias, totalDiferencias } };
}
