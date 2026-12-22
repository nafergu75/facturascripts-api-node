/**
 * Verificacion periodica de VERI*FACTU (spec verifactu, 6.7; auditoria F5-03 y
 * F5-08). TiDB no tiene triggers: la inmutabilidad la pone la app, y esto es lo
 * que detecta un cambio hecho por fuera (SQL a mano, restauraciones...).
 *
 * Por cada cadena (empresa y entorno):
 *  - comprobarCadena: numeros 1..n sin huecos, enlaces y huellas recalculadas;
 *  - la cabeza (VerifactuCadena) apunta al ultimo registro, con su huella;
 *  - QR del PDF: el PDF toma la URL de cotejo del primer alta de la factura
 *    (facturaPdf.service, verifactuDelPdf). Se comprueba que esa URL se puede
 *    montar, que el numero y la fecha del registro son los de la factura y que
 *    todas las altas de la factura (subsanaciones) llevan el mismo NIF, numero,
 *    fecha e importe, asi que el QR impreso es coherente con el registro.
 * Ademas, por empresa: facturas emitidas que dicen tener registro
 * (verifactuEstado) y no tienen ninguno.
 *
 * Cualquier problema deja CADENA_ROTA en la bitacora (con los primeros
 * problemas, sin datos de clientes) y un error en el log. No arregla nada:
 * requiere revision a mano. Solo lee; la unica escritura es la bitacora.
 */
import type { Prisma } from '@prisma/client';
import { prisma } from '../../config/database';
import { logger } from '../../config/logger';
import { comprobarCadena, type RegistroCadena } from './cadena';
import { esFechaIso, fechaAeat } from './formato';
import { urlCotejo } from './qr';

/** Tipo de la bitacora para una cadena con problemas. */
export const BITACORA_CADENA_ROTA = 'CADENA_ROTA';
/** Cuantos problemas se guardan como mucho en la bitacora por cadena. */
export const MAX_PROBLEMAS_BITACORA = 50;

export interface ResultadoCadena {
  companyId: string;
  entorno: string;
  registros: number;
  problemas: string[];
}

interface FacturaVerificada {
  id: string;
  numeroCompleto: string | null;
  fechaEmision: string;
}

interface RegistroVerificado extends RegistroCadena {
  incomeInvoiceId: string;
  subsanacion: boolean;
  entorno: string;
}

/** Fecha de la factura como la escribe el registro (dd-mm-aaaa). */
const fechaRegistro = (f: string): string => (esFechaIso(f) ? fechaAeat(f) : f);

/**
 * Coherencia entre las altas de cada factura, la factura y el QR del PDF (puro).
 * `facturas`: las de los registros, por id.
 */
export function comprobarQrFacturas(registros: RegistroVerificado[], facturas: Map<string, FacturaVerificada>): string[] {
  const problemas: string[] = [];
  const altasPorFactura = new Map<string, RegistroVerificado[]>();
  for (const r of registros) {
    if (r.tipo !== 'ALTA') continue;
    const l = altasPorFactura.get(r.incomeInvoiceId) ?? [];
    l.push(r);
    altasPorFactura.set(r.incomeInvoiceId, l);
  }
  for (const [facturaId, altas] of altasPorFactura) {
    const orden = [...altas].sort((a, b) => a.numeroEnCadena - b.numeroEnCadena);
    const qr = orden.find((a) => !a.subsanacion) ?? orden[0];
    const n = qr.numeroEnCadena;
    const f = facturas.get(facturaId);
    if (!f) {
      problemas.push(`El registro ${n} es de una factura que no está en la base de datos.`);
      continue;
    }
    try {
      urlCotejo({ entorno: qr.entorno, idEmisor: qr.idEmisor, numSerie: qr.numSerie, fechaExpedicion: qr.fechaExpedicion, importeTotal: qr.importeTotal ?? '' });
    } catch {
      problemas.push(`El registro ${n} no da una URL de cotejo válida: el PDF de su factura sale sin QR.`);
    }
    if (f.numeroCompleto !== qr.numSerie) problemas.push(`El número de factura del registro ${n} no es el de la factura.`);
    if (fechaRegistro(f.fechaEmision) !== qr.fechaExpedicion) problemas.push(`La fecha de expedición del registro ${n} no es la de la factura.`);
    for (const a of orden) {
      if (a === qr) continue;
      if (a.idEmisor !== qr.idEmisor || a.numSerie !== qr.numSerie || a.fechaExpedicion !== qr.fechaExpedicion || a.importeTotal !== qr.importeTotal) {
        problemas.push(`El registro ${a.numeroEnCadena} es de la misma factura que el ${n} pero no casa con él (NIF, número, fecha o importe): el QR del PDF no es coherente.`);
      }
    }
  }
  return problemas;
}

/** Comprueba que la cabeza de la cadena apunta al ultimo registro (puro). */
export function comprobarCabeza(
  cabeza: { numRegistros: number; ultimoRegistroId: string | null; ultimaHuella: string | null },
  registros: Array<{ id: string; numeroEnCadena: number; huella: string }>,
): string[] {
  const ultimo = registros.reduce<(typeof registros)[number] | null>((m, r) => (!m || r.numeroEnCadena > m.numeroEnCadena ? r : m), null);
  const problemas: string[] = [];
  if (cabeza.numRegistros !== registros.length) problemas.push(`La cabeza de la cadena cuenta ${cabeza.numRegistros} registros y hay ${registros.length}.`);
  if ((cabeza.ultimoRegistroId ?? null) !== (ultimo?.id ?? null)) problemas.push('La cabeza de la cadena no apunta al último registro.');
  if ((cabeza.ultimaHuella ?? null) !== (ultimo?.huella ?? null)) problemas.push('La huella de la cabeza de la cadena no es la del último registro.');
  return problemas;
}

/** Verifica una cadena (empresa y entorno) leyendo la base de datos. */
export async function verificarCadena(companyId: string, entorno: string): Promise<ResultadoCadena> {
  const cabeza = await prisma.verifactuCadena.findUnique({
    where: { companyId_entorno: { companyId, entorno } },
    select: { numRegistros: true, ultimoRegistroId: true, ultimaHuella: true },
  });
  const registros: RegistroVerificado[] = await prisma.verifactuRegistro.findMany({
    where: { companyId, entorno },
    orderBy: { numeroEnCadena: 'asc' },
    select: {
      id: true,
      numeroEnCadena: true,
      registroAnteriorId: true,
      tipo: true,
      idEmisor: true,
      numSerie: true,
      fechaExpedicion: true,
      tipoFactura: true,
      cuotaTotal: true,
      importeTotal: true,
      fechaHoraHuso: true,
      huellaAnterior: true,
      huella: true,
      incomeInvoiceId: true,
      subsanacion: true,
      entorno: true,
    },
  });
  const problemas = [...comprobarCadena(registros)];
  if (cabeza) problemas.push(...comprobarCabeza(cabeza, registros));
  else if (registros.length) problemas.push('Hay registros y no existe la cabeza de la cadena.');
  const ids = [...new Set(registros.filter((r) => r.tipo === 'ALTA').map((r) => r.incomeInvoiceId))];
  const facturas = ids.length
    ? await prisma.incomeInvoice.findMany({ where: { id: { in: ids }, companyId }, select: { id: true, numeroCompleto: true, fechaEmision: true } })
    : [];
  problemas.push(...comprobarQrFacturas(registros, new Map(facturas.map((f) => [f.id, f]))));
  return { companyId, entorno, registros: registros.length, problemas };
}

/** Facturas emitidas de la empresa que dicen tener registro y no tienen ninguno. */
async function facturasSinRegistro(companyId: string): Promise<number> {
  return prisma.incomeInvoice.count({ where: { companyId, estadoDocumento: 'FINAL', verifactuEstado: { not: null }, verifactuRegistros: { none: {} } } });
}

export interface ResumenVerificacion {
  cadenas: number;
  registros: number;
  /** Cadenas (o empresas) con algun problema. */
  conProblemas: number;
  problemas: number;
}

async function anotar(companyId: string, detalle: Record<string, unknown>): Promise<void> {
  try {
    await prisma.verifactuBitacora.create({ data: { companyId, tipo: BITACORA_CADENA_ROTA, detalle: detalle as Prisma.InputJsonValue } });
  } catch (e) {
    logger.error(`[verifactu] verificación: no se ha podido anotar CADENA_ROTA en la bitácora (empresa ${companyId})`, { detalle: String((e as Error)?.message ?? e) });
  }
}

/**
 * Verifica todas las cadenas (o las de una empresa). Lo llama el cron
 * /cron/verifactu-verificacion. Devuelve solo cuentas, sin ids de empresa.
 */
export async function verificarCadenas(o: { companyId?: string } = {}): Promise<ResumenVerificacion> {
  const cadenas = await prisma.verifactuCadena.findMany({
    where: o.companyId ? { companyId: o.companyId } : {},
    select: { companyId: true, entorno: true },
    orderBy: [{ companyId: 'asc' }, { entorno: 'asc' }],
  });
  const resumen: ResumenVerificacion = { cadenas: cadenas.length, registros: 0, conProblemas: 0, problemas: 0 };
  for (const c of cadenas) {
    let r: ResultadoCadena;
    try {
      r = await verificarCadena(c.companyId, c.entorno);
    } catch (e) {
      r = { companyId: c.companyId, entorno: c.entorno, registros: 0, problemas: [`No se ha podido verificar la cadena: ${String((e as Error)?.message ?? e).slice(0, 200)}`] };
    }
    resumen.registros += r.registros;
    if (!r.problemas.length) continue;
    resumen.conProblemas += 1;
    resumen.problemas += r.problemas.length;
    logger.error(`[verifactu] verificación: la cadena de la empresa ${c.companyId} (${c.entorno}) tiene ${r.problemas.length} problema(s).`);
    await anotar(c.companyId, { entorno: c.entorno, registros: r.registros, total: r.problemas.length, problemas: r.problemas.slice(0, MAX_PROBLEMAS_BITACORA) });
  }
  const empresas = [...new Set(cadenas.map((c) => c.companyId))];
  for (const companyId of empresas) {
    const n = await facturasSinRegistro(companyId);
    if (!n) continue;
    resumen.conProblemas += 1;
    resumen.problemas += 1;
    logger.error(`[verifactu] verificación: la empresa ${companyId} tiene ${n} factura(s) emitida(s) que dicen tener registro y no lo tienen.`);
    await anotar(companyId, { facturasSinRegistro: n, problemas: [`Hay ${n} factura(s) emitida(s) marcadas con registro de VERI*FACTU que no tienen ningún registro.`] });
  }
  return resumen;
}
