/**
 * Que no conto la gestoria. Lo que dejo pendiente en unas facturas no siempre es lo que sale de la app: pudo no contar un
 * cobro o un pago, no descontar un abono o saber de un pago hecho fuera. Los importes no dicen cual, pero casi siempre hay
 * una sola manera de que cuadre al centimo. Puro: sin BD ni reloj.
 */

/** Algo que la app sabe y la gestoria pudo ver de otra manera, en centimos. */
export interface Apunte {
  /** Lo que cambia lo pendiente si fue asi: en positivo lo sube. */
  cent: number;
  /** Lo mismo, factura a factura. */
  partes: Map<string, number>;
}

/** Hasta aqui se prueban todas las combinaciones; con mas apuntes, solo las de uno, dos o tres. */
const TODAS = 12;
/** Y con mas de estos, solo las de uno o dos. */
const DE_TRES = 40;

/** Las combinaciones de `n` apuntes, de menos a mas: [0], [1], …, [0, 1], … */
function* combinaciones(n: number, max: number): Generator<number[]> {
  for (let k = 1; k <= max; k++) {
    const c = Array.from({ length: k }, (_, i) => i);
    while (c[k - 1] < n) {
      yield [...c];
      let i = k - 1;
      while (i >= 0 && c[i] === n - k + i) i--;
      if (i < 0) break;
      c[i]++;
      for (let j = i + 1; j < k; j++) c[j] = c[j - 1] + 1;
    }
  }
}

/**
 * Los apuntes que suman justo la diferencia (por factura: lo que dejo la gestoria menos lo que sale de la app). Gana la
 * explicacion con menos apuntes; una que ademas casa en cada factura vale lo que una con uno menos, porque una
 * rectificativa de varias puede estar entera en cualquiera de ellas. A igualdad, el orden en que vienen. Sin diferencia, ninguno. undefined: no hay manera de que cuadre.
 */
export function explicarDiferencia(apuntes: Apunte[], diferencia: Map<string, number>): number[] | undefined {
  const total = [...diferencia.values()].reduce((s, x) => s + x, 0);
  if (!total) return [];
  const n = apuntes.length;
  const max = n <= TODAS ? n : n <= DE_TRES ? 3 : 2;
  let mejor: { indices: number[]; coste: number } | undefined;
  for (const indices of combinaciones(n, max)) {
    // Las que vienen tienen al menos estos apuntes: ya no pueden ganar.
    if (mejor && indices.length > mejor.coste) break;
    if (indices.reduce((s, i) => s + apuntes[i].cent, 0) !== total) continue;
    const queda = new Map(diferencia);
    for (const i of indices) for (const [id, cent] of apuntes[i].partes) queda.set(id, (queda.get(id) ?? 0) - cent);
    const coste = indices.length + ([...queda.values()].some(Boolean) ? 1.5 : 0);
    if (!mejor || coste < mejor.coste) mejor = { indices, coste };
  }
  return mejor?.indices;
}

/** Las facturas que una misma rectificativa une van juntas: la gestoria pudo dejarla en cualquiera de ellas. */
export function gruposUnidos(facturas: string[], enlaces: string[][]): string[][] {
  const grupoDe = new Map(facturas.map((g) => [g, [g]]));
  for (const enlace of enlaces) {
    const [primero, ...otros] = [...new Set(enlace.map((g) => grupoDe.get(g)).filter((x): x is string[] => !!x))];
    for (const o of otros) for (const g of o) grupoDe.set(g, primero) && primero.push(g);
  }
  return [...new Set(grupoDe.values())];
}
