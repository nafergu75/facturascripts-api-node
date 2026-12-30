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
  /** El documento del que es. */
  doc: string;
  /** Pagado fuera de la app: todo lo que quedaba o, con los abonos ya descontados, el neto. */
  fuera?: 'todo' | 'neto';
  /** Un abono sin descontar. */
  abono?: boolean;
}

/** Hasta aqui se prueban todas las combinaciones; con mas apuntes, solo las de uno, dos o tres. */
const TODAS = 12;
/** Y con mas de estos, solo las de uno o dos. */
const DE_TRES = 40;
/** Entre dos programas puede bailar el redondeo del IVA: si nada cuadra justo, vale hasta esto, en centimos. */
const REDONDEO = 5;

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
 * Lo pagado fuera no se sabe: solo se supone. No vale con un abono que ya estaba descontado en ello, ni si en el mismo
 * documento basta con haber pagado fuera menos (a plazos iguales, lo que queda y un recibo sin contar suman lo mismo).
 */
function seContradice(apuntes: Apunte[]): boolean {
  return apuntes.some((f) => {
    if (!f.fuera) return false;
    const suyos = apuntes.filter((x) => x !== f && x.doc === f.doc);
    if (f.fuera === 'neto' && apuntes.some((x) => x.abono && x.partes.has(f.doc))) return true;
    return suyos.some((x) => x.fuera) || (suyos.length > 0 && Math.sign(suyos.reduce((s, x) => s + x.cent, f.cent)) === Math.sign(f.cent));
  });
}

/**
 * Los apuntes que suman justo la diferencia (por factura: lo que dejo la gestoria menos lo que sale de la app). Gana la
 * explicacion con menos apuntes; una que ademas casa en cada factura vale lo que una con uno menos, y lo pagado fuera, que
 * solo se supone, por tres. Si no casa, lo que falta en una y sobra en otra tiene que caber en las rectificativas de varias
 * (`varias`, con su signo y lo que toca a cada una): la gestoria pudo dejarlas enteras en cualquiera. A igualdad, el orden
 * en que vienen. Sin diferencia, ninguno. undefined: no hay manera de que cuadre.
 */
export function explicarDiferencia(apuntes: Apunte[], diferencia: Map<string, number>, varias: Array<Map<string, number>> = []): number[] | undefined {
  const total = [...diferencia.values()].reduce((s, x) => s + x, 0);
  if (Math.abs(total) <= REDONDEO) return [];
  /** Por factura, lo que puede faltarle y sobrarle segun donde esten enteras. */
  const cabe = new Map<string, [number, number]>();
  for (const partes of varias) {
    const entera = [...partes.values()].reduce((s, x) => s + x, 0);
    for (const [id, suya] of partes.size > 1 ? partes : []) {
      const [menos, mas] = cabe.get(id) ?? [0, 0];
      cabe.set(id, [menos + Math.min(-suya, entera - suya), mas + Math.max(-suya, entera - suya)]);
    }
  }
  return conMargen(apuntes, diferencia, cabe, total, 0) ?? conMargen(apuntes, diferencia, cabe, total, REDONDEO);
}

function conMargen(apuntes: Apunte[], diferencia: Map<string, number>, cabe: Map<string, [number, number]>, total: number, margen: number): number[] | undefined {
  const n = apuntes.length;
  const max = n <= TODAS ? n : n <= DE_TRES ? 3 : 2;
  let mejor: { indices: number[]; coste: number } | undefined;
  for (const indices of combinaciones(n, max)) {
    // Las que vienen tienen al menos estos apuntes: ya no pueden ganar.
    if (mejor && indices.length > mejor.coste) break;
    if (Math.abs(indices.reduce((s, i) => s + apuntes[i].cent, -total)) > margen || seContradice(indices.map((i) => apuntes[i]))) continue;
    const queda = new Map(diferencia);
    for (const i of indices) for (const [id, cent] of apuntes[i].partes) queda.set(id, (queda.get(id) ?? 0) - cent);
    if ([...queda].some(([id, x]) => x < (cabe.get(id)?.[0] ?? 0) - margen || x > (cabe.get(id)?.[1] ?? 0) + margen)) continue;
    const coste = indices.length + 2 * indices.filter((i) => apuntes[i].fuera).length + ([...queda.values()].some((x) => Math.abs(x) > margen) ? 1.5 : 0);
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
