/**
 * FIS-01/FIS-03: elección del diseño de registro de un modelo según el
 * ejercicio. La sede publica «Ejercicio X y siguientes»: vale la última versión
 * con `desde <= ejercicio`. Puro, sin imports.
 *
 * Reglas:
 *  1. Ejercicio anterior al primer diseño: el más antiguo, con aviso.
 *  2. Versión registrada como publicada y no transcrita (diseno null): la
 *     anterior con diseño, y bloqueo (el fichero no se puede generar).
 *  3. Ejercicio posterior a lo comprobado en la sede: el último, con aviso.
 *  4. Si no, exacto y sin aviso.
 */
export interface VersionDiseno<T> {
  desde: number;
  version: string;
  fuente: string;
  /** null: publicado y aún no transcrito. */
  diseno: T | null;
}

export interface TablaDisenos<T> {
  modelo: string;
  /** dd-mm-aaaa: último día en que se miró la sede. */
  comprobadoEnSede: string;
  /** Último ejercicio para el que se comprobó que el diseño sigue vigente. */
  comprobadoHasta: number;
  /** Ascendente por desde. */
  versiones: readonly VersionDiseno<T>[];
}

export interface EleccionDiseno<T> {
  diseno: T;
  desde: number;
  version: string;
  fuente: string;
  exacto: boolean;
  aviso: string | null;
  bloqueo: string | null;
}

export function elegirDiseno<T>(tabla: TablaDisenos<T>, ejercicio: number): EleccionDiseno<T> {
  const conDiseno = tabla.versiones.filter((v) => v.diseno !== null);
  if (!conDiseno.length) throw new Error(`La tabla de diseños del ${tabla.modelo} no tiene ninguno.`);
  const eleccion = (v: VersionDiseno<T>, exacto: boolean, aviso: string | null, bloqueo: string | null): EleccionDiseno<T> => ({
    diseno: v.diseno as T,
    desde: v.desde,
    version: v.version,
    fuente: v.fuente,
    exacto,
    aviso,
    bloqueo,
  });
  const v = [...tabla.versiones].reverse().find((x) => x.desde <= ejercicio);
  if (!v) {
    const p = conDiseno[0];
    return eleccion(
      p,
      false,
      `El ${tabla.modelo} de ${ejercicio} se monta con el diseño de registro de ${p.desde} (versión ${p.version}), el más antiguo que tiene la app. Puede no coincidir con el de ese ejercicio: revísalo en el formulario de la sede.`,
      null,
    );
  }
  if (v.diseno === null) {
    const u = [...conDiseno].reverse().find((x) => x.desde < v.desde) ?? conDiseno[0];
    const texto = `La AEAT ha publicado un diseño de registro nuevo del ${tabla.modelo} para ${v.desde} y siguientes (${v.fuente}) y la app todavía tiene el de ${u.desde}. El fichero no se puede generar: presenta el ${tabla.modelo} de ${ejercicio} con el formulario de la sede.`;
    return eleccion(u, false, texto, texto);
  }
  if (ejercicio > tabla.comprobadoHasta) {
    return eleccion(
      v,
      false,
      `Se usa el diseño de registro de ${v.desde} (versión ${v.version}), el último que tiene la app, comprobado en la sede el ${tabla.comprobadoEnSede}. No está comprobado que siga vigente para ${ejercicio}: mira en la sede (Ayuda > Diseños de registro) si hay uno nuevo antes de importar el fichero.`,
      null,
    );
  }
  return eleccion(v, true, null, null);
}
