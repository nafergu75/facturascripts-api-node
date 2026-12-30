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
 *  2. La del proveedor que se llama igual.
 *  3. La unica con ese importe (el total, o lo que quedaba de ella al cerrar el año).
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
  const fichas = new Map(proveedores.map((p) => [p.id, { nif: normalizarNif(p.nifCif), nombre: nombreComparable(p.nombreFiscal) }]));
  const terceroDe = new Map(terceros.map((t) => [t.codigo, t]));
  const porNumero = new Map<string, CompraDeLaApp[]>();
  for (const c of compras) {
    const numero = numeroComparable(c.numeroFacturaProveedor);
    if (numero) porNumero.set(numero, [...(porNumero.get(numero) ?? []), c]);
  }

  const elegidas: Array<{ clave: string; quien: string; compraId: string; motivo: Motivo }> = [];
  const posiblesDe = new Map<string, number>();
  for (const p of partidas) {
    const t = terceroDe.get(p.subcuenta);
    const nif = t?.nif ?? '';
    const nombre = nombreComparable(t?.nombre);
    const mismas = porNumero.get(numeroComparable(p.documento)) ?? [];
    const cuadra = (c: CompraDeLaApp) => {
      const total = aCentimos(Number(c.totalFactura));
      const pendiente = aCentimos(p.pendiente);
      return total === pendiente || total - aCentimos(c.pagadoAntes ?? 0) === pendiente || (p.importeOriginal !== null && p.importeOriginal !== undefined && total === aCentimos(p.importeOriginal));
    };
    /** Si hay varias, la del importe. */
    const unica = (cs: CompraDeLaApp[]) => {
      const buenas = cs.length > 1 ? cs.filter(cuadra) : cs;
      return buenas.length === 1 ? buenas[0].id : undefined;
    };
    const suyas = nif ? mismas.filter((c) => mismoNif(fichas.get(c.supplierId)?.nif ?? '', nif)) : [];
    const posibles = suyas.length ? suyas : mismas.filter((c) => !nif || !nifValido(fichas.get(c.supplierId)?.nif));
    const previa = previas.get(clavePartida(p));
    const opciones: Array<[Motivo, string | undefined]> = [
      [1, unica(suyas)],
      [2, unica(posibles.filter((c) => !!nombre && fichas.get(c.supplierId)?.nombre === nombre))],
      [3, posibles.filter(cuadra).length === 1 ? posibles.find(cuadra)!.id : undefined],
      [4, posibles.find((c) => c.id === previa)?.id],
    ];
    posiblesDe.set(clavePartida(p), posibles.length);
    const elegida = opciones.find(([, id]) => id);
    if (elegida) elegidas.push({ clave: clavePartida(p), quien: nif || nombre || p.subcuenta, compraId: elegida[1]!, motivo: elegida[0] });
  }

  const enlaces = new Map<string, string>();
  for (const compraId of new Set(elegidas.map((e) => e.compraId))) {
    const suyas = elegidas.filter((e) => e.compraId === compraId);
    const mejor = Math.min(...suyas.map((e) => e.motivo));
    const ganan = suyas.filter((e) => e.motivo === mejor);
    // El mismo proveedor en dos subcuentas (400 y 410) si comparte su compra.
    if (new Set(ganan.map((e) => e.quien)).size > 1) continue;
    for (const e of suyas) if (e.quien === ganan[0].quien) enlaces.set(e.clave, compraId);
  }
  const sinEnlazar = partidas
    .filter((p) => !enlaces.has(clavePartida(p)) && posiblesDe.get(clavePartida(p)))
    .map((p) => `${p.documento} · ${terceroDe.get(p.subcuenta)?.nombre || p.subcuenta}`);
  return { enlaces, sinEnlazar };
}
