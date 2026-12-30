/**
 * Que compra de la app es cada factura pendiente de pago que trae la gestoria.
 * De ella depende que lo pagado en la app cuente en la partida: sin enlace se
 * pagaria otra vez, y con la de otro proveedor bajaria una deuda que sigue viva.
 */
import { nifValido, type SubcuentaTercero } from '../puestaEnMarcha/planAnterior';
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
}

/**
 * Por clavePartida, el id de su compra (funcion pura). Dos proveedores pueden tener el mismo numero:
 *  - Si se sabe de quien es la subcuenta (el NIF del plan de la gestoria o, sin el, su ficha), la suya con
 *    ese numero. La ficha que la app tiene en esa subcuenta no vale si es de otro NIF.
 *  - Si no, la que tenga ese numero y ese importe, si solo hay una, no es de otra partida y su proveedor
 *    no tiene otro NIF.
 */
export function enlazarCompras(
  partidas: PagoPendiente[],
  terceros: SubcuentaTercero[],
  proveedores: Array<{ id: string; nifCif: string | null }>,
  compras: CompraDeLaApp[],
): Map<string, string> {
  const nifDe = new Map(proveedores.map((p) => [p.id, normalizarNif(p.nifCif)]));
  const porNif = new Map(proveedores.map((p) => [normalizarNif(p.nifCif), p.id]));
  const terceroDe = new Map(terceros.map((t) => [t.codigo, t]));
  const porNumero = new Map<string, CompraDeLaApp[]>();
  for (const c of compras) {
    const numero = numeroComparable(c.numeroFacturaProveedor);
    if (numero) porNumero.set(numero, [...(porNumero.get(numero) ?? []), c]);
  }
  const conocido = (t: SubcuentaTercero | undefined): string | undefined => {
    if (!t?.nif) return t?.ficha?.id ?? undefined;
    const suya = t.ficha?.id && !nifValido(nifDe.get(t.ficha.id)) ? t.ficha.id : undefined;
    return porNif.get(t.nif) ?? suya;
  };
  const out = new Map<string, string>();
  const sinSaber: PagoPendiente[] = [];
  for (const p of partidas) {
    const proveedor = conocido(terceroDe.get(p.subcuenta));
    if (!proveedor) {
      sinSaber.push(p);
      continue;
    }
    const suyas = (porNumero.get(numeroComparable(p.documento)) ?? []).filter((c) => c.supplierId === proveedor);
    if (suyas.length === 1) out.set(clavePartida(p), suyas[0].id);
  }
  const tomadas = new Set(out.values());
  for (const p of sinSaber) {
    const nif = terceroDe.get(p.subcuenta)?.nif;
    const importes = [p.importeOriginal, p.pendiente].filter((x): x is number => x !== null && x !== undefined).map(aCentimos);
    const posibles = (porNumero.get(numeroComparable(p.documento)) ?? []).filter(
      (c) => !tomadas.has(c.id) && importes.includes(aCentimos(Number(c.totalFactura))) && !(nif && nifValido(nifDe.get(c.supplierId))),
    );
    if (posibles.length === 1) out.set(clavePartida(p), posibles[0].id);
  }
  return out;
}
