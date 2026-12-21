/**
 * IVA soportado deducible por linea de gasto (FIS-04). Puro, sin BD.
 *
 * Cada linea de una factura de gasto lleva el % de su IVA que se deduce (100
 * por defecto; 50 en los turismos, art. 95.Tres.2.ª LIVA; 0 si no es
 * deducible). La parte no deducible de la CUOTA es mas gasto en la cuenta de la
 * linea (NRV 12.ª PGC) y no entra en el 303 ni en el 390. La BASE va entera
 * (sin prorratear) en las casillas de base del 303 y del 390, como piden las
 * instrucciones del 303 de la AEAT: solo la cuota se escala. No es la prorrata
 * (arts. 102-106 LIVA), que la app no aplica.
 *
 * parteDeducibleCentimos es la UNICA regla de redondeo de la cuota: la usan el
 * 303, el 390 y el asiento, para que [29] y el saldo de la 472 cuadren al centimo.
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

const eur = (n: number) => `${n.toLocaleString('es-ES', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} €`;

/**
 * Nota del libro de facturas recibidas. Las filas van con la cuota entera de
 * la factura (art. 64 RIVA), y la 472 y el 303 solo con la parte deducible: la
 * nota dice cuanto IVA no deducible llevan las cuotas. El autoliquidado
 * (intracomunitarias e inversion del sujeto pasivo) no va en las filas; si
 * parte no es deducible, la 472 y el deducible del 303 solo llevan el resto.
 * Importes en euros; null si no hay nada que decir.
 */
export function notaLibroRecibidas(d: { autoliquidado: number; noDeducible: number; noDeducibleAutoliquidado: number }): string | null {
  const partes: string[] = [];
  if (d.autoliquidado) {
    const base = `Las cuotas no incluyen ${eur(d.autoliquidado)} de IVA autoliquidado (adquisiciones intracomunitarias e inversión del sujeto pasivo)`;
    partes.push(
      d.noDeducibleAutoliquidado
        ? `${base}: está en la 477 y en el IVA devengado del 303; en la 472 y en el IVA deducible del 303, solo la parte deducible (${eur(d.noDeducibleAutoliquidado)} no lo son).`
        : `${base}: está en la 472 (y en la 477) y en el 303.`,
    );
  }
  if (d.noDeducible) partes.push(`Las cuotas incluyen ${eur(d.noDeducible)} de IVA no deducible: no está en la 472 ni en el 303.`);
  return partes.length ? partes.join(' ') : null;
}
