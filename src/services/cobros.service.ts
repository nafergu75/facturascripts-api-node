import { prisma } from '../config/database';
import { Cobro, EstadoCobro, EstadoCobroFactura } from '../domain/cobros.model';
import { hoyEspana } from '../utils/fechas';

/**
 * Estado de cobro de las facturas a partir de los cobros guardados en Prisma
 * (tabla Cobro). Fallback en memoria si la BD no esta disponible (tests con
 * prisma mockeado). Los cobros se registran con cobrosPagos.registrarCobroFactura
 * (SOB-03: se retiraron registrarCobro y registrarCobroVencimiento, que leian
 * la factura de FacturaScripts).
 */
const memoria: Cobro[] = [];
const round2 = (n: number): number => Math.round((n + Number.EPSILON) * 100) / 100;
const dbOk = (): boolean => typeof (prisma as { cobro?: { findMany?: unknown } }).cobro?.findMany === 'function';

async function cobrosDeFactura(companyId: string, facturaId: string): Promise<Cobro[]> {
  if (dbOk()) {
    const rows = await prisma.cobro.findMany({ where: { companyId, facturaId }, orderBy: { fecha: 'asc' } });
    return rows.map((r) => ({ id: r.id, companyId: r.companyId, facturaId: r.facturaId, importe: r.importe, fecha: r.fecha }));
  }
  return memoria.filter((c) => c.companyId === companyId && c.facturaId === facturaId).sort((a, b) => (a.fecha < b.fecha ? -1 : 1));
}

/** Todos los cobros de la empresa agrupados por factura (para listados, 1 query). */
async function cobrosPorFactura(companyId: string): Promise<Map<string, Cobro[]>> {
  let lista: Cobro[];
  if (dbOk()) {
    const rows = await prisma.cobro.findMany({ where: { companyId }, orderBy: { fecha: 'asc' } });
    lista = rows.map((r) => ({ id: r.id, companyId: r.companyId, facturaId: r.facturaId, importe: r.importe, fecha: r.fecha }));
  } else {
    lista = memoria.filter((c) => c.companyId === companyId).sort((a, b) => (a.fecha < b.fecha ? -1 : 1));
  }
  const mapa = new Map<string, Cobro[]>();
  for (const c of lista) {
    const arr = mapa.get(c.facturaId) ?? [];
    arr.push(c);
    mapa.set(c.facturaId, arr);
  }
  return mapa;
}

/**
 * Calculo PURO del estado de cobro a partir de la factura y sus cobros.
 * Reglas: pendiente (sin cobros) / parcial / cobrada (pendiente ~0 o FS pagada)
 * / vencida (hoy > vencimiento y pendiente > 0; prevalece sobre parcial).
 */
export function calcularEstadoCobroConCobros(
  factura: Record<string, unknown>,
  cobros: Cobro[],
  hoy: string = hoyEspana(),
): EstadoCobroFactura {
  const total = round2(Number(factura.total ?? 0));
  let importeCobrado = round2(cobros.reduce((a, c) => a + c.importe, 0));
  if (importeCobrado === 0 && (factura.pagada === true || factura.pagada === 1)) importeCobrado = total;

  const importePendiente = round2(total - importeCobrado);
  const vencimiento = typeof factura.vencimiento === 'string' ? (factura.vencimiento as string).slice(0, 10) : undefined;

  let estadoCobro: EstadoCobro;
  if (importePendiente <= 0.005) estadoCobro = 'cobrada';
  else if (importeCobrado > 0) estadoCobro = 'parcial';
  else estadoCobro = 'pendiente';
  if (estadoCobro !== 'cobrada' && vencimiento && vencimiento < hoy) estadoCobro = 'vencida';

  return {
    estadoCobro,
    importeCobrado,
    importePendiente,
    fechaUltimoCobro: cobros.length ? cobros[cobros.length - 1].fecha : undefined,
  };
}

/** Estado de cobro de una factura ya leida (consulta sus cobros). */
export async function calcularEstadoCobro(
  companyId: string,
  factura: Record<string, unknown>,
  hoy?: string,
): Promise<EstadoCobroFactura> {
  const facturaId = String(factura.idfactura ?? factura.codigo ?? '');
  return calcularEstadoCobroConCobros(factura, await cobrosDeFactura(companyId, facturaId), hoy);
}

/** Anexa estadoCobro a un lote de facturas con UNA sola consulta de cobros. */
export async function enriquecerFacturasConEstadoCobro<T extends Record<string, unknown>>(
  companyId: string,
  facturas: T[],
): Promise<Array<T & EstadoCobroFactura>> {
  const mapa = await cobrosPorFactura(companyId);
  return facturas.map((f) => {
    const id = String(f.idfactura ?? f.codigo ?? '');
    return { ...f, ...calcularEstadoCobroConCobros(f, mapa.get(id) ?? []) };
  });
}
