/**
 * Plazos de VERI*FACTU. Único sitio donde se escriben las fechas (sin imports:
 * lo usan también los tests de Carmen).
 *
 * Norma vigente: RD 1007/2023, disposición final 4.ª, en la redacción del
 * RDL 43/2026 (BOE-A-2026-24701, en vigor el 26-11-2026), que remite a la letra
 * b) del apartado 1 de la disposición final 4.ª del RD 238/2026: veinticuatro
 * meses desde la entrada en vigor de la Orden HAC/1028/2026 (BOE-A-2026-20587,
 * en vigor el 6-10-2026). La AEAT: «antes del 6 de octubre de 2028». La norma
 * ya no distingue sociedades de autónomos.
 *
 * Comprobado en boe.es el 20-12-2026. La convalidación del RDL 43/2026 por el
 * Congreso no consta: si no se convalidara, volverían las fechas del RDL
 * 15/2025 (1-1-2027 sociedades, 1-7-2027 resto) y habría que cambiarlas aquí.
 */

/** Primer día en que es obligatorio (AAAA-MM-DD, hora de Madrid). */
export const INICIO_SOCIEDADES = '2028-10-06';
/** Hoy coincide: la norma vigente no distingue autónomos. Se mantiene por si vuelve a separarse. */
export const INICIO_RESTO = '2028-10-06';
/** Un mes antes: desde este día se avisa en Ventas. */
export const INICIO_AVISOS = '2028-09-06';

/** Fecha (AAAA-MM-DD, hora de Madrid) desde la que se bloquea la emisión según el tipo de obligado. */
export function inicioRedSeguridad(tipoSociedad: string | null | undefined): string {
  return String(tipoSociedad ?? '').trim().toUpperCase() === 'AUTONOMO' ? INICIO_RESTO : INICIO_SOCIEDADES;
}

const MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];

/** «2028-10-06» -> «6 de octubre de 2028», como se escribe en los avisos (no se parte en dos líneas). */
export function fechaLarga(iso: string): string {
  const [a, m, d] = iso.split('-');
  return `${Number(d)} de ${MESES[Number(m) - 1]} de ${a}`;
}
