/**
 * Que compra de la app es cada factura pendiente de pago que trae la gestoria.
 * De ella depende que lo pagado en la app cuente en la partida: sin enlace se
 * pagaria otra vez, y con la de otro proveedor bajaria una deuda que sigue viva.
 */
import { nifValido, nombreComparable, type SubcuentaTercero } from '../puestaEnMarcha/planAnterior';
import { normalizarNif } from '../../utils/nif';
import { aCentimos } from '../../utils/money';
import { clavePartida } from './definitiva';
import { numeroComparable } from './partidas.service';

interface PagoPendiente {
  tipo: string;
  subcuenta: string;
  documento: string;
  importeOriginal?: number | null;
  pendiente: number;
}

export interface CompraDeLaApp {
  id: string;
  supplierId: string;
  numeroFacturaProveedor: string | null;
  totalFactura: unknown;
  /** Lo pagado en la app hasta el cierre del año de origen, en euros. */
  pagadoAntes?: number;
}

/** Prefijo de NIF-IVA (el ES ya lo quita normalizarNif). */
const PAIS = /^(AT|BE|BG|CY|CZ|DE|DK|EE|EL|FI|FR|GB|GR|HR|HU|IE|IT|LT|LU|LV|MT|NL|PL|PT|RO|SE|SI|SK|XI)(?=.{5})/;
/** El mismo NIF, aunque solo uno de los dos lleve delante el pais. */
const mismoNif = (a: string, b: string): boolean => !!a && !!b && (a === b || a.replace(PAIS, '') === b || a === b.replace(PAIS, ''));

/** Por que se elige una compra, de mas a menos seguro. */
type Motivo = 1 | 2 | 3 | 4;

/**
 * `enlaces`: por clavePartida, el id de su compra. Entre las de su mismo numero (funcion pura):
 *  1. La del proveedor con el NIF que da la gestoria.
 *  2. La del proveedor que se llama igual que en su ficha o que en otra subcuenta suya.
 *  3. De las que quedan, la unica con ese importe (el total, o lo que quedaba de ella al cerrar el año).
 *  4. La que ya tenia (`previas`, al repetir la carga).
 * Una de otro proveedor, con un NIF bueno distinto del que da la gestoria, no vale nunca. La ficha que la app tiene
 * en esa subcuenta no dice nada: las dos numeran desde la 40000001. Dos proveedores no se llevan la misma compra.
 * `sinEnlazar`: las que se quedan sin compra habiendo en la app alguna con su numero que podria ser.
 */
export function enlazarCompras(
  partidas: PagoPendiente[],
  terceros: SubcuentaTercero[],
  proveedores: Array<{ id: string; nombreFiscal: string; nifCif: string | null }>,
  compras: CompraDeLaApp[],
  previas: Map<string, string> = new Map(),
): { enlaces: Map<string, string>; sinEnlazar: string[] } {
  const fichas = new Map(proveedores.map((p) => [p.id, { nif: normalizarNif(p.nifCif), nombres: new Set([nombreComparable(p.nombreFiscal)]) }]));
  const terceroDe = new Map(terceros.map((t) => [t.codigo, { nif: t.nif ?? '', nombre: nombreComparable(t.nombre), escrito: t.nombre }]));
  // Como llama la gestoria al proveedor en la subcuenta donde si da su NIF.
  const sinPais = new Map<string, Array<{ nif: string; nombres: Set<string> }>>();
  for (const f of fichas.values()) if (f.nif) sinPais.set(f.nif.replace(PAIS, ''), [...(sinPais.get(f.nif.replace(PAIS, '')) ?? []), f]);
  for (const t of terceroDe.values()) for (const f of sinPais.get(t.nif.replace(PAIS, '')) ?? []) if (mismoNif(f.nif, t.nif)) f.nombres.add(t.nombre);
  const porNumero = new Map<string, CompraDeLaApp[]>();
  for (const c of compras) {
    const numero = numeroComparable(c.numeroFacturaProveedor);
    if (numero) porNumero.set(numero, [...(porNumero.get(numero) ?? []), c]);
  }

  interface Elegida {
    partida: PagoPendiente;
    nif: string;
    nombre: string;
    compra: CompraDeLaApp;
    motivo: Motivo;
  }
  const elegidas: Elegida[] = [];
  const posiblesDe = new Map<string, number>();
  /** Se elige por el NIF o el nombre y, las que quedan, por el importe o el enlace de antes entre las compras que no son de otro. */
  const elegir = (p: PagoPendiente, tomadas?: Set<string>): boolean => {
    const { nif, nombre } = terceroDe.get(p.subcuenta) ?? { nif: '', nombre: '' };
    const mismas = porNumero.get(numeroComparable(p.documento)) ?? [];
    const cuadra = (c: CompraDeLaApp) => {
      const total = aCentimos(Number(c.totalFactura));
      const pendiente = aCentimos(p.pendiente);
      return total === pendiente || total - aCentimos(c.pagadoAntes ?? 0) === pendiente || (p.importeOriginal !== null && p.importeOriginal !== undefined && total === aCentimos(p.importeOriginal));
    };
    /** Si hay varias, la del importe. */
    const unica = (cs: CompraDeLaApp[]) => {
      const buenas = cs.length > 1 ? cs.filter(cuadra) : cs;
      return buenas.length === 1 ? buenas[0] : undefined;
    };
    const suyas = nif ? mismas.filter((c) => mismoNif(fichas.get(c.supplierId)?.nif ?? '', nif)) : [];
    const posibles = suyas.length ? suyas : mismas.filter((c) => !nif || !nifValido(fichas.get(c.supplierId)?.nif));
    posiblesDe.set(clavePartida(p), posibles.length);
    const opciones: Array<[Motivo, CompraDeLaApp | undefined]> = [];
    if (!tomadas) opciones.push([1, unica(suyas)], [2, unica(posibles.filter((c) => !!nombre && fichas.get(c.supplierId)?.nombres.has(nombre)))]);
    else {
      const libres = posibles.filter((c) => !tomadas.has(c.id));
      const delImporte = libres.filter(cuadra);
      opciones.push([3, delImporte.length === 1 ? delImporte[0] : undefined], [4, libres.find((c) => c.id === previas.get(clavePartida(p)))]);
    }
    const elegida = opciones.find(([, c]) => c);
    if (elegida) elegidas.push({ partida: p, nif, nombre, compra: elegida[1]!, motivo: elegida[0] });
    return !!elegida;
  };
  const faltan = partidas.filter((p) => !elegir(p));
  const tomadas = new Set(elegidas.map((e) => e.compra.id));
  for (const p of faltan) elegir(p, tomadas);

  const mismoProveedor = (a: Elegida, b: Elegida) =>
    a.partida.subcuenta === b.partida.subcuenta || (a.motivo === 1 && b.motivo === 1) || (a.nif && b.nif ? mismoNif(a.nif, b.nif) : !!a.nombre && a.nombre === b.nombre);
  const enlaces = new Map<string, string>();
  for (const compra of new Set(elegidas.map((e) => e.compra))) {
    const suyas = elegidas.filter((e) => e.compra === compra).sort((a, b) => a.motivo - b.motivo);
    const [mejor] = suyas;
    // El mismo proveedor en dos subcuentas (400 y 410) si comparte su compra.
    if (suyas.some((e) => e.motivo === mejor.motivo && !mismoProveedor(e, mejor))) continue;
    let suma = 0;
    for (const e of suyas) {
      if (!mismoProveedor(e, mejor)) continue;
      suma += Math.abs(aCentimos(e.partida.pendiente));
      // Con el NIF en una sola puede ser otro que se llama igual: entre todas no pueden pasar de lo que vale la compra.
      if (!!e.nif !== !!mejor.nif && suma > Math.abs(aCentimos(Number(compra.totalFactura)))) continue;
      enlaces.set(clavePartida(e.partida), compra.id);
    }
  }
  const sinEnlazar = partidas
    .filter((p) => !enlaces.has(clavePartida(p)) && posiblesDe.get(clavePartida(p)))
    .map((p) => `${p.documento} · ${terceroDe.get(p.subcuenta)?.escrito || p.subcuenta}`);
  return { enlaces, sinEnlazar };
}
