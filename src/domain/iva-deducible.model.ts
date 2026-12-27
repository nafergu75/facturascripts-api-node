/**
 * IVA soportado deducible por linea de gasto (FIS-04). Puro, sin BD.
 *
 * Cada linea de una factura de gasto lleva el % de su IVA que se deduce (100
 * por defecto; 50 en los turismos, art. 95.Tres.2.ª LIVA; 0 si no es
 * deducible). Son los LIMITES de los arts. 95 y 96 LIVA. La parte no deducible
 * de la cuota es mas gasto en la cuenta de la linea (NRV 12.ª PGC). Criterio del
 * manual de IVA 2026 de la AEAT (ejemplo del turismo en el 390): en las casillas
 * de deduccion del 303 y del 390 van la base de la parte deducible y la cuota
 * deducible; la base de la parte no deducible va en la [232] del 390. No es la
 * prorrata (arts. 102-106 LIVA: base entera y solo se reduce la cuota), que la
 * app no aplica.
 *
 * parteDeducibleCentimos es la UNICA regla de redondeo: la usan el 303, el 390
 * y el asiento, para que [29] y el saldo de la 472 cuadren al centimo. El
 * reparto de base y cuota lo hace repartoDeduccionParcial, una sola funcion
 * para el 303, el 390 y el libro de facturas recibidas.
 */

export const PORCENTAJE_DEDUCIBLE_DEFECTO = 100;

/** Parte deducible de un importe en céntimos, con signo (los abonos, simétricos). */
export function parteDeducibleCentimos(centimos: number, porcentaje: number): number {
  if (porcentaje >= 100) return centimos;
  if (porcentaje <= 0) return 0;
  return Math.sign(centimos) * Math.round((Math.abs(centimos) * porcentaje) / 100);
}

/** Parte NO deducible de un importe en céntimos (lo que queda tras parteDeducibleCentimos). */
export function parteNoDeducibleCentimos(centimos: number, porcentaje: number): number {
  return centimos - parteDeducibleCentimos(centimos, porcentaje);
}

export type ModoDeduccion = 'afectacion' | 'prorrata';

/** Reparto de la base y la cuota de una linea entre lo deducible y lo no deducible, en centimos con signo. */
export interface RepartoDeduccion {
  /** Casillas de deduccion del 303 y del 390. */
  baseDeducibleCentimos: number;
  /** Casillas de deduccion y cuenta 472. */
  cuotaDeducibleCentimos: number;
  /** [232] del 390. */
  baseNoDeducibleCentimos: number;
  /** Mayor gasto en la cuenta de la linea. */
  cuotaNoDeducibleCentimos: number;
}

/**
 * LA funcion del reparto de la deduccion parcial (bloque 7, D5): la usan el 303
 * (casillas y pantalla), el 390 (casillas de deduccion y [232]) y el libro de
 * facturas recibidas. Criterio en docs/CRITERIO_BASE_PARCIAL.md, pendiente de
 * confirmacion escrita de la asesoria.
 *
 * - 'afectacion' (limites de los arts. 95 y 96 LIVA: turismo, renting...): se
 *   reparten la base y la cuota. Turismo de 30.000 + 6.300 al 50 %: deducibles
 *   15.000 / 3.150; base no deducible 15.000 ([232]).
 * - 'prorrata' (arts. 102-106 LIVA): base entera y solo se reduce la cuota. La
 *   app NO aplica la prorrata: ningun calculo de produccion usa este modo; esta
 *   para que la diferencia entre los dos criterios quede escrita y probada.
 *
 * Lo no deducible es siempre el complemento exacto: no se pierde ni un centimo.
 */
export function repartoDeduccionParcial(
  baseCentimos: number,
  cuotaCentimos: number,
  porcentaje: number,
  modo: ModoDeduccion = 'afectacion',
): RepartoDeduccion {
  const baseDeducibleCentimos = modo === 'prorrata' ? baseCentimos : parteDeducibleCentimos(baseCentimos, porcentaje);
  const cuotaDeducibleCentimos = parteDeducibleCentimos(cuotaCentimos, porcentaje);
  return {
    baseDeducibleCentimos,
    cuotaDeducibleCentimos,
    baseNoDeducibleCentimos: baseCentimos - baseDeducibleCentimos,
    cuotaNoDeducibleCentimos: cuotaCentimos - cuotaDeducibleCentimos,
  };
}

/** % deducible de una línea fiscal: 0 si la factura entera es no deducible (marca antigua). */
export function porcentajeDeducibleDe(f: { deducible?: boolean }, l: { porcentajeDeducible?: number | null }): number {
  return f.deducible === false ? 0 : (l.porcentajeDeducible ?? PORCENTAJE_DEDUCIBLE_DEFECTO);
}

/**
 * Como porcentajeDeducibleDe, pero una linea sin IVA (0 % y sin cuota) que no se
 * autoliquida (ni intracomunitaria ni inversion del sujeto pasivo) no tiene IVA
 * que deducir: su % se ignora (100) y su base no es «no deducible» ([232] del 390).
 */
export function porcentajeDeducibleConIvaDe(
  f: { deducible?: boolean; operacion?: string; isp?: boolean },
  l: { porcentajeDeducible?: number | null; tipoIva: number; cuota: number },
): number {
  const sinIva = l.cuota === 0 && l.tipoIva <= 0;
  const autoliquidada = f.operacion === 'intracomunitaria' || !!f.isp;
  if (sinIva && !autoliquidada && f.deducible !== false) return PORCENTAJE_DEDUCIBLE_DEFECTO;
  return porcentajeDeducibleDe(f, l);
}

const eur = (n: number) => `${n.toLocaleString('es-ES', { minimumFractionDigits: 2, maximumFractionDigits: 2, useGrouping: true })} €`;

/**
 * Nota del libro de facturas recibidas. Las filas van con la cuota entera de
 * la factura (art. 64 RIVA), y la 472 y el 303 solo con la parte deducible: la
 * nota dice cuanto IVA no deducible llevan las cuotas. El autoliquidado
 * (intracomunitarias e inversion del sujeto pasivo) va en las filas marcadas
 * desde FIS-13 (`autoliquidadoEnFilas`); el de las filas grabadas antes no va
 * en ellas. Si parte no es deducible, la 472 y el deducible del 303 solo
 * llevan el resto. Importes en euros; null si no hay nada que decir.
 */
export function notaLibroRecibidas(d: {
  autoliquidado: number;
  noDeducible: number;
  noDeducibleAutoliquidado: number;
  /** FIS-13: la parte de `autoliquidado` que ya llevan las filas (marcadas AUTOLIQ_*). */
  autoliquidadoEnFilas?: number;
}): string | null {
  const partes: string[] = [];
  const enFilas = d.autoliquidadoEnFilas ?? 0;
  const fuera = Math.round((d.autoliquidado - enFilas) * 100) / 100;
  if (!enFilas && d.autoliquidado) {
    const base = `Las cuotas no incluyen ${eur(d.autoliquidado)} de IVA autoliquidado (adquisiciones intracomunitarias e inversión del sujeto pasivo)`;
    partes.push(
      d.noDeducibleAutoliquidado
        ? `${base}: está en la 477 y en el IVA devengado del 303; en la 472 y en el IVA deducible del 303, solo la parte deducible (${eur(d.noDeducibleAutoliquidado)} no lo son).`
        : `${base}: está en la 472 (y en la 477) y en el 303.`,
    );
  } else if (enFilas) {
    // La 477 va por fecha del asiento y las filas por fecha de imputación del IVA, así que
    // en un periodo las filas pueden llevar más que la 477: entonces no hay nada fuera.
    if (fuera > 0) {
      partes.push(
        `Las cuotas no incluyen ${eur(fuera)} de IVA autoliquidado de facturas anotadas en el libro sin él (adquisiciones intracomunitarias e inversión del sujeto pasivo): está en la 477 y en el 303.`,
      );
    }
    if (d.noDeducibleAutoliquidado) {
      partes.push(
        `Del IVA autoliquidado, ${eur(d.noDeducibleAutoliquidado)} no es deducible: está en la 477 y en el IVA devengado del 303, pero no en la 472 ni en el IVA deducible del 303.`,
      );
    }
  }
  if (d.noDeducible) partes.push(`Las cuotas incluyen ${eur(d.noDeducible)} de IVA no deducible: no está en la 472 ni en el 303.`);
  return partes.length ? partes.join(' ') : null;
}
