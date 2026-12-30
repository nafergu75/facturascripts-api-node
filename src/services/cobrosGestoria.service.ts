/**
 * Lo cobrado de las facturas de venta de la app que la gestoria trajo como
 * pendientes de cobro (partidas enlazadas a una factura): lo que ya estaba
 * cobrado fuera de la app al traer la contabilidad y lo cobrado despues en el
 * pendiente. Ninguno de los dos esta en los cobros de la factura (InvoicePayment
 * INGRESO): se suman a ellos, y asi pasan a su sustituta y a sus abonos.
 */
import { prisma, type TransaccionBD } from '../config/database';
import { aCentimos } from '../utils/money';
import { aperturaPorCarga } from './arranque/aperturaCarga';
import { explicarDiferencia, gruposUnidos, type Apunte } from './arranque/explicarDiferencia';
import { esSubcuentaGenerica } from './terceros/numeracion';
import { llevanzaExterna } from './periodos.service';
import { monedaDeCuenta } from './perfilEmpresa.service';
import { abonosPorVenta, repartoDeCobros, type VentaParaCobros } from './repartoCobrosVenta';

type Db = TransaccionBD | typeof prisma;
export interface PartidaDeVenta {
  id?: string;
  incomeInvoiceId: string;
  /** Centimos que quedaban a la apertura (negativo en un abono). */
  pendiente: number;
}

/**
 * Lo cobrado fuera de la app antes de la apertura, en centimos, por factura: lo
 * que valia con sus abonos, menos lo cobrado en la app y menos lo que la
 * gestoria dejo pendiente. En un abono, lo ya devuelto (negativo); si la factura que rectifica no
 * esta pendiente y aun debia algo, la gestoria la saldo con el abono: eso no se devolvio. En una
 * factura, en negativo lo cobrado en la app que la gestoria no conto o que se devolvio fuera. Solo con las
 * facturas y los cobros (`cobradoAntes`, en euros) anteriores a la apertura; `activos`, los de esos que
 * no se han anulado despues: uno que la gestoria no conto y ya esta anulado no se quita otra vez. Va a la factura que
 * contaba entonces (la sustituta, si ya la habia). Las demas facturas con pendiente y
 * las que sustituyen salen con 0.
 *
 * `cerradas`: las de los clientes cuyos pendientes estan todos en `partidas` (clientesCerrados). Lo
 * que la app tiene a su favor y la gestoria no trajo ya se le devolvio (menos lo que se devolvio
 * despues en la app): sale en negativo en la factura a la que le sobraba o, sin ella, en su abono.
 * Una factura que la app tiene sin cobrar no cambia. Lo que debian sus rectificativas que suben
 * tambien esta en su pendiente (vistoPorGestoria); en ellas, en negativo lo cobrado que la gestoria no conto. Puro.
 */
export function cobradoFuera(
  facturas: VentaParaCobros[],
  cobradoPorId: Map<string, number>,
  cobradoAntes: Map<string, number>,
  partidas: PartidaDeVenta[],
  cerradas: Set<string> = new Set(),
  activos: Map<string, number> = cobradoAntes,
  { incluidas, explicadas, anulado, sinDescontar, abonosSinDescontar }: VistoPorGestoria = vistoPorGestoria(facturas, cobradoPorId, cobradoAntes, partidas),
): Map<string, number> {
  const { vigente } = repartoDeCobros(facturas, cobradoPorId);
  const pendiente = new Map<string, number>();
  for (const p of partidas) {
    const id = vigente(p.incomeInvoiceId);
    pendiente.set(id, (pendiente.get(id) ?? 0) + p.pendiente);
  }
  const out = new Map(facturas.filter((f) => pendiente.has(vigente(f.id))).map((f) => [f.id, 0]));
  for (const rs of incluidas.values()) for (const r of rs) out.set(r.id, 0);
  const ventas = sinCobradasAMano(facturas, out);
  const reparto = repartoDeCobros(ventas, cobradoPorId);
  /** Lo que hay de las rectificativas en el pendiente de una factura, tambien lo cobrado que la gestoria no conto. */
  const deRectificativas = (id: string) => (incluidas.get(id) ?? []).reduce((s, r) => s + r.debia, 0);
  // Un abono con su propio pendiente no esta descontado de la factura.
  const conPartida = new Set(partidas.map((p) => p.incomeInvoiceId));
  const abonos = abonosPorVenta(ventas, reparto, cobradoAntes, conPartida);
  /** Lo que la app tiene a favor del cliente en cada factura y la gestoria no trajo. */
  const sobra = new Map<string, number>();
  for (const f of ventas) {
    const queda = pendiente.get(f.id);
    if (queda === undefined) continue;
    const total = aCentimos(f.totalFactura);
    const enLaApp = reparto.propio(f, cobradoAntes) + reparto.heredado(f.id, cobradoAntes);
    const fuera = total + (abonos.get(f.id) ?? 0) + deRectificativas(f.id) - enLaApp - queda;
    // Manda la gestoria: si deja pendiente mas que la app, lo cobrado en la app no lo conto (o, si no se le
    // debe nada, se devolvio fuera), y se quita como mucho eso.
    const sinAnular = reparto.propio(f, activos) + reparto.heredado(f.id, activos);
    if (explicadas.has(f.id)) {
      const suyo = sinDescontar.get(f.id) ?? 0;
      // Un abono sin descontar de lo ya cobrado se queda en la factura; lo que pasa de eso es a favor del cliente.
      const dentro = Math.min(suyo, Math.max(0, enLaApp + Math.min(0, fuera + suyo)));
      out.set(f.id, fuera + suyo - dentro + (enLaApp === sinAnular ? 0 : (anulado.get(f.id) ?? 0)));
      sobra.set(f.id, suyo - dentro);
      continue;
    }
    // Menos que lo anulado no es un cobro sin contar: es un abono que la gestoria no desconto de la factura, y sigue asi.
    const abonado = -fuera < enLaApp - sinAnular ? Math.min(Math.max(0, -fuera), -(abonos.get(f.id) ?? 0)) : 0;
    out.set(f.id, total > 0 ? Math.max(fuera, queda > 0 ? -sinAnular - abonado : -enLaApp) : Math.min(fuera, Math.max(0, -sinAnular)));
    // Un abono que la gestoria no desconto de la factura.
    if (total > 0) sobra.set(f.id, Math.min(-enLaApp - fuera, -(abonos.get(f.id) ?? 0)));
  }
  // Como en la factura: de lo cobrado en ellas que la gestoria no conto se quita lo que no se ha anulado.
  const sinContar = new Map<string, number>();
  for (const rs of incluidas.values()) for (const r of rs) if (r.sinContar) sinContar.set(r.id, (sinContar.get(r.id) ?? 0) + r.sinContar);
  for (const f of sinContar.size ? ventas : []) {
    if (!sinContar.has(f.id)) continue;
    const sinAnular = reparto.propio(f, activos);
    out.set(f.id, explicadas.has(f.id) ? (reparto.propio(f, cobradoAntes) === sinAnular ? 0 : (anulado.get(f.id) ?? 0)) - sinContar.get(f.id)! : -Math.min(sinContar.get(f.id)!, sinAnular));
  }
  const debia = new Map<string, number>();
  for (const f of ventas) {
    let devuelto = -(out.get(f.id) ?? 0);
    if (aCentimos(f.totalFactura) >= 0 || devuelto <= 0) continue;
    for (const p of f.partes ?? [{ originalId: f.facturaOriginalId ?? null, total: f.totalFactura }]) {
      const o = p.originalId ? ventas.find((x) => x.id === vigente(p.originalId!)) : undefined;
      if (!o || pendiente.has(o.id)) continue;
      const queda = debia.get(o.id) ?? aCentimos(o.totalFactura) + (abonos.get(o.id) ?? 0) - reparto.propio(o, cobradoAntes) - reparto.heredado(o.id, cobradoAntes);
      const aplicado = Math.max(0, Math.min(devuelto, -aCentimos(p.total), queda));
      debia.set(o.id, queda - aplicado);
      devuelto -= aplicado;
    }
    out.set(f.id, devuelto ? -devuelto : 0);
  }
  for (const f of ventas) {
    if (!cerradas.has(f.id) || pendiente.has(f.id) || reparto.sustituta.has(f.id) || aCentimos(f.totalFactura) <= 0) continue;
    sobra.set(f.id, reparto.propio(f, cobradoAntes) + reparto.heredado(f.id, cobradoAntes) - aCentimos(f.totalFactura) - (abonos.get(f.id) ?? 0));
  }
  for (const f of ventas) {
    const total = aCentimos(f.totalFactura);
    if (!cerradas.has(f.id) || total >= 0 || f.tipoRectificativa === 'S' || reparto.sustituta.has(f.id) || conPartida.has(f.id)) continue;
    // Lo devuelto en la app despues de la apertura es eso mismo: no se cuenta otra vez. Lo que solo repite una
    // devolucion de antes que se anulo, no.
    let despues = Math.max(0, aCentimos(cobradoAntes.get(f.id) ?? 0) - aCentimos(cobradoPorId.get(f.id) ?? 0));
    let suelto = 0;
    for (const p of f.partes ?? [{ originalId: f.facturaOriginalId ?? null, total: f.totalFactura }]) {
      const o = p.originalId && vigente(p.originalId);
      // De una factura, lo que le sobra a ella; de un periodo o de una de fuera de la app, entero.
      const suyo = Math.max(0, o ? (sobra.get(o) ?? 0) : Math.round((aCentimos(p.total) * (reparto.propio(f, cobradoAntes) - total)) / total));
      // En una explicada se sabe de que abono es: lo devuelto de otro no lo gasta.
      const quita = o && explicadas.has(o) && !abonosSinDescontar.has(f.id) ? 0 : Math.min(despues, suyo);
      despues -= quita;
      if (o) sobra.set(o, (sobra.get(o) ?? 0) - quita);
      else suelto += suyo - quita;
    }
    if (suelto > 0) out.set(f.id, -suelto);
  }
  for (const f of ventas) {
    const cent = sobra.get(f.id) ?? 0;
    if (cent <= 0 || !cerradas.has(f.id)) continue;
    // La cobrada a mano (PAID sin cobros) deja de contar como tal al salir aqui (sinCobradasAMano): entra lo cobrado.
    const aMano = pendiente.has(f.id) ? 0 : reparto.propio(f, cobradoAntes) - aCentimos(cobradoAntes.get(f.id) ?? 0);
    out.set(f.id, (out.get(f.id) ?? 0) + aMano - cent);
  }
  return out;
}

/** Una rectificativa que sube, dentro del pendiente de una factura, en centimos. */
interface RectificativaIncluida {
  id: string;
  /** Lo que se debia de ella en ese pendiente a la apertura. */
  debia: number;
  /** De eso, lo que ya se habia cobrado en la app y la gestoria no conto. */
  sinContar: number;
  /** De eso, lo cobrado desde la apertura (leer). */
  cobrado: number;
}

/** Como dejo la gestoria los pendientes de estas ventas a la apertura. */
interface VistoPorGestoria {
  incluidas: Map<string, RectificativaIncluida[]>;
  /** Las facturas, y sus rectificativas que suben, de las que se sabe por que su pendiente no es el de la app. */
  explicadas: Set<string>;
  /** De lo cobrado en ellas que la gestoria no conto, lo que se anulo despues. */
  anulado: Map<string, number>;
  /** Por factura, lo de sus abonos que la gestoria no le desconto; y que abonos. */
  sinDescontar: Map<string, number>;
  abonosSinDescontar: Set<string>;
}
/** Un cobro de antes de la apertura, en centimos. */
interface CobroDeAntes {
  cent: number;
  anulado: boolean;
}

/**
 * `incluidas`: por factura con pendiente (la que contaba entonces), sus rectificativas que suben y no tienen el suyo:
 * la gestoria las dejo en el de la factura. De varias facturas, a cada una su parte y, si no cabe en su pendiente,
 * a las otras: la gestoria pudo dejarla entera en una. Lo cobrado que la gestoria no conto sale de lo que explica la
 * diferencia entre los pendientes y la app (explicarDiferencia). `unoAUno`: los cobros de `cobradoAntes`; sin ellos no hay `explicadas`. Puro.
 */
export function vistoPorGestoria(facturas: VentaParaCobros[], cobradoPorId: Map<string, number>, cobradoAntes: Map<string, number>, partidas: PartidaDeVenta[], unoAUno?: Map<string, CobroDeAntes[]>): VistoPorGestoria {
  const { vigente, sustituta } = repartoDeCobros(facturas, cobradoPorId);
  const conPartida = new Set(partidas.map((p) => p.incomeInvoiceId));
  const existe = new Set(facturas.map((f) => f.id));
  const pendiente = new Map<string, number>();
  for (const p of partidas) if (existe.has(p.incomeInvoiceId)) pendiente.set(vigente(p.incomeInvoiceId), (pendiente.get(vigente(p.incomeInvoiceId)) ?? 0) + p.pendiente);
  /** Por rectificativa, la parte de cada factura con pendiente; la de las demas, a la primera. */
  const partesDe = new Map<string, Map<string, number>>();
  for (const f of facturas) {
    const total = aCentimos(f.totalFactura);
    if (total <= 0 || f.tipoRectificativa === 'S' || sustituta.has(f.id) || conPartida.has(f.id)) continue;
    const partes = new Map<string, number>();
    let resto = total;
    for (const p of f.partes ?? [{ originalId: f.facturaOriginalId ?? null, total: f.totalFactura }]) {
      const o = p.originalId && vigente(p.originalId);
      if (!o || !pendiente.has(o)) continue;
      partes.set(o, (partes.get(o) ?? 0) + aCentimos(p.total));
      resto -= aCentimos(p.total);
    }
    const [primera] = partes.keys();
    if (!primera) continue;
    partes.set(primera, partes.get(primera)! + resto);
    partesDe.set(f.id, partes);
  }
  const out = new Map<string, RectificativaIncluida[]>();
  const visto: VistoPorGestoria = { incluidas: out, explicadas: new Set(), anulado: new Map(), sinDescontar: new Map(), abonosSinDescontar: new Set() };
  if (!partesDe.size && !unoAUno) return visto;

  const manda = new Map<string, number>([...facturas.filter((f) => pendiente.has(vigente(f.id))).map((f) => f.id), ...partesDe.keys()].map((id) => [id, 0]));
  const ventas = sinCobradasAMano(facturas, manda);
  const porId = new Map(ventas.map((f) => [f.id, f]));
  const reparto = repartoDeCobros(ventas, cobradoPorId);
  const abonos = abonosPorVenta(ventas, reparto, cobradoAntes, conPartida);
  const enLaApp = (id: string) => reparto.propio(porId.get(id)!, cobradoAntes) + reparto.heredado(id, cobradoAntes);
  /** Lo que cabe en cada pendiente ademas de lo que se debia de su factura. */
  const cabe = new Map([...pendiente].map(([id, queda]) => [id, queda - (aCentimos(porId.get(id)!.totalFactura) + (abonos.get(id) ?? 0) - enLaApp(id))]));
  const cobradoEn = (id: string) => reparto.propio(porId.get(id)!, cobradoAntes);
  const debiaDe = (id: string) => Math.max(0, aCentimos(porId.get(id)!.totalFactura) - cobradoEn(id));
  /** Un importe de una rectificativa, segun lo que toca a cada factura. */
  const repartir = (id: string, cent: number) => {
    const partes = [...partesDe.get(id)!];
    const total = aCentimos(porId.get(id)!.totalFactura);
    let resta = cent;
    return new Map(partes.map(([factura, parte], i) => {
      const toca = i === partes.length - 1 ? resta : Math.min(resta, Math.round((parte * cent) / total));
      resta -= toca;
      return [factura, toca] as const;
    }));
  };

  // Lo que la gestoria pudo ver de otra manera: no conto un cobro, no desconto un abono o sabia de un cobro de fuera de la app.
  const deAbonos = ventas.filter((f) => aCentimos(f.totalFactura) < 0).flatMap((f) => {
    const partes = new Map([...abonosPorVenta([f], reparto, cobradoAntes, conPartida)].filter(([id]) => cabe.has(id)).map(([id, cent]) => [id, -cent]));
    return partes.size ? [{ doc: f.id, partes }] : [];
  });
  const cobrosDe = new Map<string, CobroDeAntes[]>();
  for (const [id, suyos] of unoAUno ?? []) cobrosDe.set(vigente(id), [...(cobrosDe.get(vigente(id)) ?? []), ...suyos]);
  /** Los cobros de una factura uno a uno, si suman lo cobrado en ella. */
  const cobros = (id: string, cobrado: number) => (cobrosDe.get(id)?.reduce((x, y) => x + y.cent, 0) === cobrado ? cobrosDe.get(id)! : [{ cent: cobrado, anulado: false }]);
  const uno = (id: string, cent: number) => ({ doc: id, cent, partes: new Map([[id, cent]]) });
  /** Por rectificativa, lo cobrado en ella que la gestoria no conto. */
  const sinContar = new Map<string, number>();
  const sinExplicar = new Set<string>();
  const grupos = gruposUnidos([...cabe.keys()], [...partesDe.values(), ...deAbonos.map((a) => a.partes)].map((partes) => [...partes.keys()]));
  const grupoDe = new Map(grupos.flatMap((g) => g.map((id) => [id, g] as const)));
  const subenDe = new Map<string[], string[]>();
  for (const [id, partes] of partesDe) {
    const g = grupoDe.get([...partes.keys()][0])!;
    subenDe.set(g, [...(subenDe.get(g) ?? []), id]);
  }
  const abonosDe = new Map<string[], typeof deAbonos>();
  for (const a of deAbonos) {
    const g = grupoDe.get([...a.partes.keys()][0])!;
    abonosDe.set(g, [...(abonosDe.get(g) ?? []), a]);
  }
  for (const grupo of grupos) {
    const suben = subenDe.get(grupo) ?? [];
    const diferencia = new Map(grupo.map((id) => [id, cabe.get(id)!]));
    for (const id of suben) for (const [factura, cent] of repartir(id, debiaDe(id))) diferencia.set(factura, diferencia.get(factura)! - cent);
    const apuntes: Array<Apunte & { cobro?: CobroDeAntes }> = [];
    const apuntar = (a: (typeof apuntes)[number]) => a.cent && apuntes.push(a);
    // Primero los cobros: si un abono vale lo mismo, no se arriesga a cobrar dos veces.
    for (const id of grupo) for (const c of cobros(id, enLaApp(id))) apuntar({ ...uno(id, c.cent), cobro: c });
    for (const id of suben) for (const c of cobros(id, cobradoEn(id))) apuntar({ doc: id, cent: c.cent, partes: repartir(id, c.cent), cobro: c });
    apuntes.sort((x, y) => Number(y.cobro!.anulado) - Number(x.cobro!.anulado));
    for (const { doc, partes } of abonosDe.get(grupo) ?? []) apuntar({ doc, cent: [...partes.values()].reduce((x, y) => x + y, 0), partes, abono: true });
    // Fuera se pudo cobrar entera o ya con sus abonos descontados.
    for (const id of grupo) {
      const total = aCentimos(porId.get(id)!.totalFactura);
      const [todo, neto] = [total - enLaApp(id), total + (abonos.get(id) ?? 0) - enLaApp(id)];
      if (neto !== todo && Math.sign(neto) === Math.sign(total)) apuntar({ ...uno(id, -neto), fuera: 'neto' });
      if (Math.sign(todo) === Math.sign(total)) apuntar({ ...uno(id, -todo), fuera: 'todo' });
    }
    for (const id of suben) apuntar({ doc: id, cent: -debiaDe(id), partes: repartir(id, -debiaDe(id)), fuera: 'todo' });
    const varias = [...suben.map((id) => partesDe.get(id)!), ...(abonosDe.get(grupo) ?? []).map((a) => new Map([...a.partes].map(([id, cent]) => [id, -cent])))];
    const vistos = explicarDiferencia(apuntes, diferencia, varias);
    if (!vistos) for (const id of suben) sinExplicar.add(id);
    else if (unoAUno) for (const id of [...grupo, ...suben]) visto.explicadas.add(id);
    for (const { doc, cent, partes, cobro, abono } of (vistos ?? []).map((i) => apuntes[i])) {
      if (cobro?.anulado) visto.anulado.set(doc, (visto.anulado.get(doc) ?? 0) + cent);
      if (abono) visto.abonosSinDescontar.add(doc);
      if (abono) for (const [factura, suyo] of partes) visto.sinDescontar.set(factura, (visto.sinDescontar.get(factura) ?? 0) + suyo);
      if (cobro && partesDe.has(doc)) sinContar.set(doc, (sinContar.get(doc) ?? 0) + cent);
      else for (const [factura, suyo] of partes) cabe.set(factura, cabe.get(factura)! - suyo);
    }
  }

  const filas = [...partesDe.keys()].map((id) => {
    const resta = debiaDe(id) + (sinContar.get(id) ?? 0);
    return { id, suyas: [...repartir(id, resta)].map(([factura, toca]) => ({ factura, toca, r: { id, debia: 0, sinContar: 0, cobrado: 0 } })), resta };
  });
  const poner = (limite: (x: { factura: string; toca: number; r: RectificativaIncluida }, resta: number, suyas: number) => number) => {
    for (const f of filas) {
      for (const x of f.suyas) {
        const cent = Math.max(0, Math.min(f.resta, limite(x, f.resta, f.suyas.length)));
        x.r.debia += cent;
        f.resta -= cent;
        cabe.set(x.factura, (cabe.get(x.factura) ?? 0) - cent);
      }
    }
  };
  // Antes las que solo pueden estar en un pendiente: las de varias van donde quede sitio.
  poner((x, resta, suyas) => (suyas === 1 ? (cabe.get(x.factura) ?? 0) : 0));
  // Si en el de una falta justo lo que se debia de ella, la dejo entera ahi.
  poner((x, resta) => (cabe.get(x.factura) === resta ? Infinity : 0));
  poner((x) => Math.min(x.toca, cabe.get(x.factura) ?? 0));
  poner((x) => cabe.get(x.factura) ?? 0);
  poner((x) => x.toca - x.r.debia);
  poner(() => Infinity);
  /** Lo que un pendiente tiene de mas sin que lo expliquen un cobro o un abono de la factura. */
  const deMas = (factura: string) => (pendiente.get(factura)! > 0 ? Math.max(0, cabe.get(factura)! - enLaApp(factura) + (abonos.get(factura) ?? 0)) : 0);
  // Sin explicacion, antes aquella cuyo cobro es justo lo que tienen de mas todos sus pendientes, y la de mas facturas.
  const antes = new Map(filas.map((f) => [f, sinExplicar.has(f.id) && cobradoEn(f.id) > 0 && f.suyas.reduce((s, x) => s + deMas(x.factura), 0) === cobradoEn(f.id) ? f.suyas.length : 0]));
  for (const { id, suyas } of [...filas].sort((a, b) => antes.get(b)! - antes.get(a)!)) {
    let resta = sinExplicar.has(id) ? cobradoEn(id) : (sinContar.get(id) ?? 0);
    for (const { factura, r } of suyas) {
      // Y antes que ella explican lo que falta un cobro o un abono de la factura, salvo que sea justo lo cobrado en ella.
      const justo = pendiente.get(factura)! > 0 && cabe.get(factura) === resta && resta !== enLaApp(factura) && !abonos.get(factura);
      r.sinContar = Math.min(resta, !sinExplicar.has(id) ? r.debia : justo ? resta : deMas(factura));
      resta -= r.sinContar;
      if (sinExplicar.has(id)) {
        r.debia += r.sinContar;
        cabe.set(factura, cabe.get(factura)! - r.sinContar);
      }
      out.set(factura, [...(out.get(factura) ?? []), r]);
    }
  }
  return visto;
}

/**
 * Una factura marcada como cobrada a mano (PAID sin cobros) que la gestoria trajo como pendiente
 * no esta cobrada entera: manda lo que dice la gestoria (`segunGestoria`, de cobradoSegunGestoria).
 * Lo mismo la que la sustituye, que pudo nacer PAID por los cobros de su original en la app.
 */
export function sinCobradasAMano<T extends Pick<VentaParaCobros, 'id' | 'estado' | 'facturaOriginalId' | 'tipoRectificativa'>>(facturas: T[], segunGestoria: Map<string, number>): T[] {
  const manda = (f: T) => segunGestoria.has(f.id) || (f.tipoRectificativa === 'S' && !!f.facturaOriginalId && segunGestoria.has(f.facturaOriginalId));
  return facturas.map((f) => (f.estado === 'PAID' && manda(f) ? { ...f, estado: 'PENDING' } : f));
}

interface Opciones {
  hasta?: string;
  facturaId?: string;
}

/** Con lo que se calcula lo cobrado fuera de la app antes de una apertura (cobradoFuera). */
interface Apertura {
  dia: string;
  facturas: VentaParaCobros[];
  /** Cobros de la app de antes, en euros. */
  cobradoAntes: Map<string, number>;
  /** Los de esos que no se han anulado despues. */
  activos: Map<string, number>;
  partidas: PartidaDeVenta[];
  incluidas: VistoPorGestoria['incluidas'];
  /** Por factura, lo cobrado de antes que la gestoria no conto y que se anulo despues (anuladoSinContar). */
  sinContar: Map<string, number>;
}

/**
 * La ultima carga confirmada de un año que llevo la gestoria: con ella vinieron los saldos de todos
 * sus clientes a 31-12. Con unos saldos de antes (carga provisional) o sin ellos no se sabe lo que paso despues: null.
 */
async function cargaCerrada(db: Db, companyId: string): Promise<{ id: string; ejercicio: number; dia: string } | null> {
  const carga = await db.cargaArranque.findFirst({ where: { companyId, estado: 'CONFIRMADA' }, orderBy: { ejercicio: 'desc' }, select: { id: true, ejercicio: true } });
  if (!carga || !(await llevanzaExterna(companyId, carga.ejercicio - 1, db))) return null;
  // El resumen puede ser muy grande: solo este dato.
  const [r] = await db.$queryRaw<Array<{ corte: string | null }>>`SELECT JSON_UNQUOTE(JSON_EXTRACT(resumen, '$.confirmacion.corte')) AS corte FROM CargaArranque WHERE id = ${carga.id}`;
  if (r?.corte !== `${carga.ejercicio - 1}-12-31`) return null;
  return { ...carga, dia: `${carga.ejercicio}-01-01` };
}

/**
 * De estos clientes, los que llevaba la gestoria y de los que se sabe que no queda nada mas que
 * sus pendientes enlazados a facturas de la app: lo que no este en ellos esta saldado. Consta que los
 * llevaba si trajo algun pendiente suyo, si salen en su diario o si la carga enlazo su ficha. No
 * se sabe si trajo un saldo sin detalle, uno a favor sin enlazar (puede ser cualquier abono) o uno en otra moneda:
 * en una subcuenta suya, en la de un pendiente enlazado suyo o en la generica (430), donde puede ser de cualquiera.
 */
async function clientesCerrados(db: Db, companyId: string, carga: { id: string; ejercicio: number }, clientes: string[], moneda: string): Promise<Set<string>> {
  const fichas = await db.customer.findMany({ where: { companyId, id: { in: clientes }, subcuenta430: { not: null } }, select: { id: true, subcuenta430: true } });
  if (!fichas.length) return new Set();
  const deSubcuenta = new Map(fichas.map((c) => [c.subcuenta430!, c.id]));
  const subcuentas = [...deSubcuenta.keys()];
  const [suyas, facturas] = await Promise.all([
    db.partidaPendiente.findMany({
      where: { companyId, tipo: 'COBRO', estado: { not: 'ANULADA' }, OR: [{ customerId: { in: clientes } }, { subcuenta: { in: subcuentas } }, { incomeInvoiceId: { not: null } }, { sinDetalle: true }, { importePendiente: { lt: 0 } }, { moneda: { not: moneda } }] },
      select: { cargaId: true, customerId: true, subcuenta: true, incomeInvoiceId: true, importePendiente: true, moneda: true, sinDetalle: true },
    }),
    db.incomeInvoice.findMany({ where: { companyId, customerId: { in: clientes }, estadoDocumento: 'FINAL' }, select: { id: true, customerId: true } }),
  ]);
  const deFactura = new Map(facturas.map((f) => [f.id, f.customerId]));
  const conocidos = new Set<string>();
  const dudosos = new Set<string>();
  const usa = fichas.map((c) => ({ cliente: c.id, subcuenta: c.subcuenta430! }));
  const conDudas = new Set<string>();
  for (const p of suyas) {
    const enlazada = p.incomeInvoiceId ? deFactura.get(p.incomeInvoiceId) : undefined;
    const c = enlazada ?? p.customerId ?? deSubcuenta.get(p.subcuenta);
    if (c) conocidos.add(c);
    if (enlazada) usa.push({ cliente: enlazada, subcuenta: p.subcuenta });
    const dudoso = p.cargaId !== carga.id || p.sinDetalle || p.moneda !== moneda || (!p.incomeInvoiceId && Number(p.importePendiente) < 0);
    if (dudoso && c) dudosos.add(c);
    if (dudoso && !p.incomeInvoiceId) conDudas.add(p.subcuenta);
  }
  if ([...conDudas].some(esSubcuentaGenerica)) return new Set();
  for (const u of usa) if (conDudas.has(u.subcuenta)) dudosos.add(u.cliente);
  let faltan = fichas.filter((c) => !conocidos.has(c.id));
  if (faltan.length) {
    const anio = carga.ejercicio - 1;
    const enDiario = await db.journalEntryLine.findMany({
      where: { companyId, accountCode: { in: faltan.map((c) => c.subcuenta430!) }, entry: { estado: 'POSTED', origen: { startsWith: 'HISTORICO' }, fecha: { gte: new Date(`${anio}-01-01T00:00:00Z`), lt: new Date(`${anio + 1}-01-01T00:00:00Z`) } } },
      distinct: ['accountCode'],
      select: { accountCode: true },
    });
    for (const l of enDiario) conocidos.add(deSubcuenta.get(l.accountCode)!);
    faltan = faltan.filter((c) => !conocidos.has(c.id));
  }
  if (faltan.length) {
    // La que enlazo la ficha pudo ser una carga anterior del mismo año, ya sustituida.
    const cargas = await db.cargaArranque.findMany({ where: { companyId, ejercicio: carga.ejercicio, estado: { in: ['CONFIRMADA', 'SUSTITUIDA'] } }, select: { creado: true } });
    const enlazadas = new Set(
      cargas.flatMap((c) => (c.creado as { plan?: { enlaces?: Array<{ tipo: string; fichaId: string }> } } | null)?.plan?.enlaces ?? []).filter((e) => e.tipo === 'cliente').map((e) => e.fichaId),
    );
    for (const c of faltan) if (enlazadas.has(c.id)) conocidos.add(c.id);
  }
  return new Set([...conocidos].filter((c) => !dudosos.has(c)));
}

/** Las ventas con pendientes de la gestoria (con las demas de esos clientes), sus cobros en la app y lo cobrado segun la gestoria. Solo lee. */
async function leer(db: Db, companyId: string, q: Opciones): Promise<{ facturas: VentaParaCobros[]; cobrado: Map<string, number>; segunGestoria: Map<string, number>; aperturas: Apertura[] } | null> {
  // Con una BD simulada sin la tabla: como si no hubiera pendientes.
  if (typeof (db as unknown as { partidaPendiente?: { findMany?: unknown } }).partidaPendiente?.findMany !== 'function') return null;
  const cliente = q.facturaId ? await db.incomeInvoice.findFirst({ where: { id: q.facturaId, companyId }, select: { customerId: true } }) : null;
  const delCliente = cliente ? await db.incomeInvoice.findMany({ where: { companyId, customerId: cliente.customerId, estadoDocumento: 'FINAL' }, select: { id: true } }) : null;
  const todas = await db.partidaPendiente.findMany({
    where: { companyId, tipo: 'COBRO', estado: { not: 'ANULADA' }, incomeInvoiceId: delCliente ? { in: delCliente.map((f) => f.id) } : { not: null } },
    select: { id: true, incomeInvoiceId: true, importePendiente: true, moneda: true, cargaId: true },
  });
  const cerrada = await cargaCerrada(db, companyId);
  // Lo que pudo dejar algo a favor de un cliente antes de la apertura: un abono o una sustituta.
  const conAFavor = cerrada
    ? await db.incomeInvoice.findMany({
        where: {
          companyId, estadoDocumento: 'FINAL', fechaEmision: { lt: cerrada.dia }, OR: [{ totalFactura: { lt: 0 } }, { tipoRectificativa: 'S' }],
          ...(q.facturaId ? { customerId: cliente?.customerId ?? '' } : {}),
        },
        select: { customerId: true },
        distinct: ['customerId'],
      })
    : [];
  if (!todas?.length && !conAFavor.length) return null;
  const moneda = await monedaDeCuenta(companyId, db);
  const partidas = todas.filter((p) => p.moneda === moneda);
  const cerrados = conAFavor.length ? await clientesCerrados(db, companyId, cerrada!, conAFavor.map((f) => f.customerId), moneda) : new Set<string>();
  if (!partidas.length && !cerrados.size) return null;
  const ids = [...new Set(partidas.map((p) => p.incomeInvoiceId!))];
  const clientes = ids.length ? await db.incomeInvoice.findMany({ where: { companyId, id: { in: ids } }, select: { customerId: true } }) : [];
  const [filas, pagos, apertura] = await Promise.all([
    db.incomeInvoice.findMany({
      where: { companyId, customerId: { in: [...new Set([...clientes.map((f) => f.customerId), ...cerrados])] }, estadoDocumento: 'FINAL', estado: { not: 'DRAFT' } },
      select: {
        id: true, customerId: true, fechaEmision: true, totalFactura: true, estado: true, facturaOriginalId: true, tipoRectificativa: true,
        enlacesRectifica: { select: { originalId: true, baseRectificada: true, cuotaRectificada: true, retencionRectificada: true } },
      },
    }),
    db.invoicePayment.groupBy({
      by: ['invoiceId'],
      where: { companyId, invoiceType: 'PARTIDA', estado: 'ACTIVO', invoiceId: { in: partidas.map((p) => p.id) }, ...(q.hasta ? { fecha: { lte: q.hasta } } : {}) },
      _sum: { importe: true },
    }),
    aperturaPorCarga(db, companyId, partidas.map((p) => p.cargaId)),
  ]);
  const facturas: VentaParaCobros[] = filas.map(({ enlacesRectifica, customerId: _c, ...f }) => ({ ...f, totalFactura: Number(f.totalFactura), partes: partesDeVenta(enlacesRectifica) }));
  const cobros = await db.invoicePayment.findMany({
    where: { companyId, invoiceType: 'INGRESO', OR: [{ estado: 'ACTIVO' }, { anulacionEntryId: { not: null } }], invoiceId: { in: facturas.map((f) => f.id) } },
    select: { invoiceId: true, importe: true, fecha: true, estado: true, anulacionEntryId: true },
    orderBy: [{ fecha: 'asc' }, { id: 'asc' }],
  });
  // Un cobro de antes de la apertura anulado despues (recibo devuelto) si lo conto la gestoria:
  // cuenta hasta el dia de su contraasiento.
  const contras = cobros.filter((c) => c.estado !== 'ACTIVO').map((c) => c.anulacionEntryId!);
  const asientos = contras.length ? await db.journalEntry.findMany({ where: { companyId, id: { in: contras } }, select: { id: true, fecha: true } }) : [];
  const anulado = new Map(asientos.map((a) => [a.id, a.fecha.toISOString().slice(0, 10)]));
  const queCuentan = (antesDe?: string, soloActivos = false) =>
    cobros.filter((c) => (c.estado === 'ACTIVO' ? !antesDe || c.fecha < antesDe : !soloActivos && !!antesDe && c.fecha < antesDe && (anulado.get(c.anulacionEntryId!) ?? '') >= antesDe));
  const sumarCobros = (antesDe?: string, soloActivos = false) => {
    const m = new Map<string, number>();
    for (const c of queCuentan(antesDe, soloActivos)) m.set(c.invoiceId, (m.get(c.invoiceId) ?? 0) + Number(c.importe));
    return m;
  };
  const unoAUno = (antesDe: string) => {
    const m = new Map<string, CobroDeAntes[]>();
    for (const c of queCuentan(antesDe)) m.set(c.invoiceId, [...(m.get(c.invoiceId) ?? []), { cent: aCentimos(Number(c.importe)), anulado: c.estado !== 'ACTIVO' }]);
    return m;
  };
  const cobrado = sumarCobros();
  const segunGestoria = new Map(ids.map((id) => [id, 0]));
  const sumar = (id: string, cent: number) => segunGestoria.set(id, (segunGestoria.get(id) ?? 0) + cent);
  const cerradas = new Set(filas.filter((f) => cerrados.has(f.customerId)).map((f) => f.id));
  const aperturas: Apertura[] = [];
  for (const dia of new Set([...apertura.values(), ...(cerradas.size ? [cerrada!.dia] : [])])) {
    const suyas = partidas.filter((p) => apertura.get(p.cargaId) === dia).map((p) => ({ id: p.id, incomeInvoiceId: p.incomeInvoiceId!, pendiente: aCentimos(Number(p.importePendiente)) }));
    const deEntonces = facturas.filter((f) => f.fechaEmision < dia);
    const [cobradoAntes, activos] = [sumarCobros(dia), sumarCobros(dia, true)];
    const visto = vistoPorGestoria(deEntonces, cobrado, cobradoAntes, suyas, unoAUno(dia));
    const a: Apertura = { dia, facturas: deEntonces, cobradoAntes, activos, partidas: suyas, incluidas: visto.incluidas, sinContar: new Map() };
    aperturas.push(a);
    if ([...cobradoAntes].some(([id, euros]) => euros !== activos.get(id))) {
      const conTodos = cobradoFuera(deEntonces, cobrado, cobradoAntes, suyas, undefined, undefined, visto);
      for (const [id, cent] of cobradoFuera(deEntonces, cobrado, cobradoAntes, suyas, undefined, activos, visto)) if (cent !== (conTodos.get(id) ?? 0)) a.sinContar.set(id, cent - (conTodos.get(id) ?? 0));
    }
    for (const [id, cent] of cobradoFuera(a.facturas, cobrado, a.cobradoAntes, suyas, dia === cerrada?.dia ? cerradas : undefined, a.activos, visto)) sumar(id, cent);
  }
  const deQuien = new Map(partidas.map((p) => [p.id, p.incomeInvoiceId!]));
  for (const p of pagos) sumar(deQuien.get(p.invoiceId)!, aCentimos(Number(p._sum.importe ?? 0)));
  // De lo cobrado en los pendientes, lo que no era de la factura es de las rectificativas que estan en ellos.
  for (const a of aperturas) {
    if (!a.incluidas.size) continue;
    const incluidas = [...a.incluidas.values()].flat();
    for (const r of incluidas) sumar(r.id, 0);
    /** Lo que se cobro en ellas desde la apertura, sin lo que solo repite un recibo devuelto, ya baja el pendiente (cobradoEnVentas). */
    const directo = new Map(incluidas.map((r) => [r.id, Math.max(0, -repuestoDe(a, cobrado, [r.id]))]));
    for (const r of incluidas) {
      r.cobrado = Math.min(directo.get(r.id)!, r.debia);
      directo.set(r.id, directo.get(r.id)! - r.cobrado);
    }
    const ventas = sinCobradasAMano(facturas, segunGestoria);
    const total = new Map(cobrado);
    for (const [id, cent] of segunGestoria) total.set(id, (total.get(id) ?? 0) + cent / 100);
    const reparto = repartoDeCobros(ventas, total);
    const abonos = abonosPorVenta(ventas, reparto, total, new Set(partidas.map((p) => p.incomeInvoiceId!)), true);
    const porId = new Map(ventas.map((x) => [x.id, x]));
    const familias = new Map<string, string[]>();
    for (const x of ventas) {
      const suya = familias.get(reparto.vigente(x.id));
      if (suya) suya.push(x.id);
      else familias.set(reparto.vigente(x.id), [x.id]);
    }
    for (const [id, rs] of a.incluidas) {
      const f = porId.get(reparto.vigente(id))!;
      // Un recibo suyo de antes que devolvio el banco se debe aparte: no lo cubre lo cobrado en el pendiente.
      let sobra = Math.max(0, repuestoDe(a, cobrado, familias.get(f.id)!)) - (aCentimos(f.totalFactura) + (abonos.get(f.id) ?? 0) - reparto.propio(f, total) - reparto.heredado(f.id, total));
      for (const r of rs) {
        const pasa = Math.min(Math.max(0, sobra), r.debia - r.cobrado);
        if (!pasa) continue;
        sumar(id, -pasa);
        sumar(r.id, pasa);
        r.cobrado += pasa;
        sobra -= pasa;
      }
    }
  }
  return { facturas, cobrado, segunGestoria, aperturas };
}

/**
 * De estas ventas, en centimos, lo cobrado antes de la apertura que conto la gestoria, se anulo despues y no se ha
 * vuelto a cobrar. En negativo, lo cobrado desde la apertura. Puro.
 */
function repuestoDe(a: Apertura, cobrado: Map<string, number>, ids: string[]): number {
  return ids.reduce((s, id) => s + aCentimos(a.cobradoAntes.get(id) ?? 0) - aCentimos(cobrado.get(id) ?? 0) - (a.sinContar.get(id) ?? 0), 0);
}

/** Por rectificativa que sube y no tiene su propio pendiente, en que facturas la dejo la gestoria y cuanto se debia de ella en cada una, en centimos. Solo lee. */
export async function rectificativasEnPendientes(db: Db, companyId: string): Promise<Map<string, Array<{ facturaId: string; debia: number }>>> {
  const out = new Map<string, Array<{ facturaId: string; debia: number }>>();
  for (const a of (await leer(db, companyId, {}))?.aperturas ?? []) for (const [facturaId, rs] of a.incluidas) for (const r of rs) out.set(r.id, [...(out.get(r.id) ?? []), { facturaId, debia: r.debia }]);
  return out;
}

/**
 * Por factura, en centimos de la moneda de cuenta: lo cobrado fuera de la app
 * mas lo cobrado en su pendiente (hasta `hasta`, si se indica). `facturaId`:
 * solo hacen falta las de su cliente. Un pendiente en otra moneda no se compara
 * con un total en la de cuenta: no cuenta. Todas las que la gestoria trajo como pendientes (y sus
 * sustituidas de entonces) salen, aunque sea con 0; de las demas, solo lo que habia a favor del
 * cliente y ella dio por saldado. Solo lee.
 */
export async function cobradoSegunGestoria(db: Db, companyId: string, q: Opciones = {}): Promise<Map<string, number>> {
  return (await leer(db, companyId, q))?.segunGestoria ?? new Map();
}

/**
 * De una venta cuya deuda trajo la gestoria como pendiente (o, si es una sustituta, la de su
 * original): lo cobrado segun la gestoria a ella y a su original, y lo que se debe de ella con todos
 * sus cobros y abonos (negativo si se cobro de mas), en centimos. Un abono con su propio pendiente se
 * devuelve o se compensa en el: de la factura no se descuenta. `repuesto`: lo cobrado (a ella y a su
 * original) antes de la apertura que se anulo despues y no se ha vuelto a cobrar; sin limite (Infinity) en
 * una sustituta de despues, que tambien se cobra en lo que sube. `rectificativas`: lo que se debe de las que
 * suben y estan en el mismo pendiente, sin sus recibos devueltos. `grupo`: las partidas de las facturas que une una misma
 * rectificativa, lo que se debe entre todas, sin esos recibos, y lo que se devolvio desde la apertura de sus abonos de
 * antes: hasta eso, lo que pase de lo que queda en ellas no esta en ningun pendiente. Solo lee.
 */
export async function ventaSegunGestoria(db: Db, companyId: string, id: string, originalId: string | null = null): Promise<{ cobrado: number; debe: number; repuesto: number; rectificativas: number; grupo: GrupoDeVenta }> {
  const d = await leer(db, companyId, { facturaId: id });
  const f = d?.facturas.find((x) => x.id === id);
  if (!d || !f) return { cobrado: 0, debe: 0, repuesto: 0, rectificativas: 0, grupo: { debe: 0, devuelto: 0, partidas: [] } };
  const cobrado = new Map(d.cobrado);
  for (const [x, cent] of d.segunGestoria) cobrado.set(x, (cobrado.get(x) ?? 0) + cent / 100);
  const ventas = sinCobradasAMano(d.facturas, d.segunGestoria);
  const reparto = repartoDeCobros(ventas, cobrado);
  // Con su pendiente, o ya emitida cuando la gestoria trajo el de su original.
  const suya = d.aperturas.find((a) => a.facturas.some((x) => x.id === id) && (a.partidas.some((p) => p.incomeInvoiceId === id || p.incomeInvoiceId === originalId) || [...a.incluidas.values()].some((rs) => rs.some((r) => r.id === id))));
  const conPartida = new Set(d.aperturas.flatMap((a) => a.partidas.map((p) => p.incomeInvoiceId)));
  const abonos = abonosPorVenta(ventas, reparto, cobrado, conPartida);
  const porId = new Map(ventas.map((x) => [x.id, x]));
  const debe = (x: string) => aCentimos(porId.get(x)!.totalFactura) + (abonos.get(x) ?? 0) - reparto.propio(porId.get(x)!, cobrado) - reparto.heredado(x, cobrado);
  return {
    cobrado: (d.segunGestoria.get(id) ?? 0) + (originalId ? (d.segunGestoria.get(originalId) ?? 0) : 0),
    debe: debe(id),
    repuesto: suya ? Math.max(0, repuestoDe(suya, d.cobrado, originalId ? [id, originalId] : [id])) : originalId ? Infinity : 0,
    rectificativas: [id, originalId].flatMap((x) => (x && suya?.incluidas.get(x)) || []).reduce((s, r) => s + r.debia - r.cobrado, 0),
    grupo: suya ? grupoDeVenta(suya, d.cobrado, conPartida, [id, originalId], reparto.vigente, debe) : { debe: 0, devuelto: 0, partidas: [] },
  };
}

interface GrupoDeVenta {
  debe: number;
  devuelto: number;
  partidas: string[];
}

/** El grupo de una venta (ventaSegunGestoria): las facturas con pendiente que une una misma rectificativa sin el suyo. Puro. */
function grupoDeVenta(a: Apertura, cobrado: Map<string, number>, conPartida: Set<string>, ids: Array<string | null>, vigente: (id: string) => string, debe: (id: string) => number): GrupoDeVenta {
  const { vigente: entonces } = repartoDeCobros(a.facturas, cobrado);
  const existe = new Set(a.facturas.map((f) => f.id));
  const suben = new Map<string, string[]>();
  for (const [factura, rs] of a.incluidas) for (const r of rs) suben.set(r.id, [...(suben.get(r.id) ?? []), factura]);
  const bajan = a.facturas.filter((f) => aCentimos(f.totalFactura) < 0 && f.tipoRectificativa !== 'S' && !conPartida.has(f.id));
  const deAbono = new Map(bajan.map((f) => [f.id, (f.partes ?? [{ originalId: f.facturaOriginalId ?? null }]).flatMap((p) => (p.originalId ? [entonces(p.originalId)] : []))]));
  const enlaces = [...suben.values(), ...deAbono.values()];
  const suyas = new Set(ids.flatMap((x) => (x ? [entonces(x), ...(suben.get(x) ?? [])] : [])));
  const grupo = new Set(gruposUnidos([...new Set(a.partidas.map((p) => entonces(p.incomeInvoiceId)))].filter((x) => existe.has(x)), enlaces).find((g) => g.some((x) => suyas.has(x))) ?? []);
  const rectificativas = [...suben].filter(([, facturas]) => facturas.some((x) => grupo.has(x))).map(([id]) => id);
  const docs = [...new Set([...grupo].map(vigente)), ...rectificativas];
  const deEllas = a.facturas.filter((f) => grupo.has(entonces(f.id))).map((f) => f.id);
  return {
    debe: docs.reduce((s, x) => s + debe(x), 0) - Math.max(0, repuestoDe(a, cobrado, deEllas)) - rectificativas.reduce((s, x) => s + Math.max(0, repuestoDe(a, cobrado, [x])), 0),
    devuelto: [...deAbono].filter(([, facturas]) => facturas.some((x) => grupo.has(x))).reduce((s, [x]) => s + Math.max(0, repuestoDe(a, cobrado, [x])), 0),
    partidas: a.partidas.flatMap((p) => (p.id && grupo.has(entonces(p.incomeInvoiceId)) ? [p.id] : [])),
  };
}

/**
 * Por factura, en centimos: lo cobrado (en negativo, lo devuelto en un abono) en la app antes de la
 * apertura que la gestoria no conto y que se anulo despues. Su contraasiento sube el saldo, pero no se debe otra vez. Solo lee.
 */
export async function anuladoSinContar(db: Db, companyId: string): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  for (const a of (await leer(db, companyId, {}))?.aperturas ?? []) for (const [id, cent] of a.sinContar) out.set(id, (out.get(id) ?? 0) + cent);
  return out;
}

/** Lo que toca a cada original de una rectificativa, a partir de sus filas (undefined si no tiene). */
export function partesDeVenta(
  enlaces: Array<{ originalId: string | null; baseRectificada: unknown; cuotaRectificada: unknown; retencionRectificada: unknown }>,
): VentaParaCobros['partes'] {
  if (!enlaces.length) return undefined;
  return enlaces.map((e) => ({
    originalId: e.originalId,
    total: (aCentimos(Number(e.baseRectificada ?? 0)) + aCentimos(Number(e.cuotaRectificada ?? 0)) - aCentimos(Number(e.retencionRectificada ?? 0))) / 100,
  }));
}
