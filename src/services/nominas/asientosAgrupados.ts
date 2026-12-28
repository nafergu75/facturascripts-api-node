/**
 * D22: el listado y el detalle de asientos (Motor contable) para quien tiene
 * Contabilidad en lectura y NO Nóminas. Aquí se lee la base y se da a los
 * asientos agrupados la misma forma que a los de verdad; las reglas de qué es de
 * nómina y cómo se agrupa están en lecturaAgrupada.
 */
import type { Prisma } from '@prisma/client';
import { prisma } from '../../config/database';
import { ESTADO_SUSTITUIDO } from '../../domain/asientosCierre';
import { cuadraEnCentimos } from '../../utils/money';
import { aAsientoInforme, type AsientoPrisma, type LineaInforme } from '../informesContables.calculo';
import { agruparNominasParaLector, leerIdAgrupado, mesesCompletos, whereAsientoDeNomina, type AsientoConEstado } from './lecturaAgrupada';

const DIA = 86_400_000;
const iso = (d: Date) => d.toISOString().slice(0, 10);
const inicioDe = (dia: string) => new Date(`${dia}T00:00:00.000Z`);

/** Línea con la forma de JournalEntryLine, sin nada del trabajador. */
const lineaDe = (l: LineaInforme, asiento: { id: string; companyId: string; createdAt: Date }) => ({
  id: `${asiento.id}:${l.cuenta}`,
  entryId: asiento.id,
  accountCode: l.cuenta,
  accountName: l.nombre,
  debe: l.debe,
  haber: l.haber,
  referencia: null,
  companyId: asiento.companyId,
  createdAt: asiento.createdAt,
});

/** Asiento agrupado con la forma de JournalEntry. La fecha de alta de los reales no se da: se pone la suya. */
function comoAsiento(companyId: string, a: AsientoConEstado) {
  const fecha = inicioDe(a.fecha);
  const base = { id: a.id, companyId, createdAt: fecha };
  return {
    ...base,
    fecha,
    numeroAsiento: a.numero,
    descripcion: a.concepto,
    origen: a.origen ?? '',
    estado: a.estado ?? '',
    invoiceId: null,
    invoiceType: a.invoiceType,
    updatedAt: fecha,
    lineas: a.lineas.map((l) => lineaDe(l, base)),
    // El Nº del diario es de cada asiento de verdad.
    numeroOrden: null,
  };
}
export type AsientoAgrupado = ReturnType<typeof comoAsiento>;

export interface FiltrosAgrupados {
  desde?: Date;
  /** El día siguiente al último del periodo (se filtra con lt). */
  hastaExcl?: Date;
  estados?: string[];
  origen?: string;
}

/**
 * Los asientos de nómina del periodo, uno por mes, tipo y estado, en el orden del
 * listado (estado y, dentro, del más nuevo al más antiguo). El filtro de origen
 * se aplica al asiento agrupado, no a los reales: si no, serviría para sacar una
 * transferencia suelta del total de su mes.
 */
export async function asientosDeNominaAgrupados(companyId: string, f: FiltrosAgrupados = {}): Promise<AsientoAgrupado[]> {
  const hasta = f.hastaExcl ? iso(new Date(f.hastaExcl.getTime() - 1)) : '9999-12-31';
  const rango = mesesCompletos(f.desde ? iso(f.desde) : '1900-01-01', hasta);
  if (!rango) return [];
  const estado: Prisma.JournalEntryWhereInput = f.estados?.length ? { estado: { in: f.estados } } : {};
  const filas = await prisma.journalEntry.findMany({
    where: {
      AND: [
        { companyId, fecha: { ...(f.desde ? { gte: inicioDe(rango.desde) } : {}), ...(f.hastaExcl ? { lt: new Date(inicioDe(rango.hasta).getTime() + DIA) } : {}) } },
        {
          OR: [
            { AND: [whereAsientoDeNomina(), estado] },
            // Las aperturas, como ultimaAperturaHasta: parten el mes igual que en los informes, y así los ids son los mismos.
            { estado: 'POSTED', OR: [{ origen: { in: ['APERTURA', 'APERTURA_AJUSTE', 'HISTORICO_APERTURA'] } }, { descripcion: { contains: 'pertura' } }] },
          ],
        },
      ],
    },
    include: { lineas: true },
  });
  return agruparNominasParaLector(filas.map((a) => ({ ...aAsientoInforme(a), estado: a.estado })), { hasta: rango.hasta })
    .filter((a) => leerIdAgrupado(a.id) && (!f.origen || a.origen === f.origen))
    .map((a) => comoAsiento(companyId, a))
    .sort((a, b) => a.estado.localeCompare(b.estado) || b.fecha.getTime() - a.fecha.getTime() || b.id.localeCompare(a.id));
}

/**
 * Las líneas de un asiento que NO es de nómina (apertura, cierre...) con las 465
 * y 460 de cada trabajador fundidas en una; las demás, tal cual salen de la base.
 */
export function lineasSinTrabajador<A extends AsientoPrisma & { companyId: string; createdAt: Date }>(asiento: A) {
  const informe = aAsientoInforme(asiento);
  const reales = new Map(informe.lineas.map((l, i) => [l, asiento.lineas[i]]));
  const [visto] = agruparNominasParaLector([informe], { hasta: informe.fecha });
  const lineas = visto.lineas.map((l) => reales.get(l) ?? lineaDe(l, asiento));
  return { lineas: lineas as A['lineas'], fundidas: visto.lineas.some((l) => !reales.has(l)) };
}

/** El detalle de un asiento agrupado, con la forma del de un asiento; null si no hay nada con ese id. */
export async function detalleAgrupado(companyId: string, id: string) {
  const pedido = leerIdAgrupado(id);
  if (!pedido?.estado) return null;
  const [anio, mes] = pedido.mes.split('-').map(Number);
  const delMes = await asientosDeNominaAgrupados(companyId, {
    desde: new Date(Date.UTC(anio, mes - 1, 1)),
    hastaExcl: new Date(Date.UTC(anio, mes, 1)),
    estados: [pedido.estado],
  });
  const asiento = delMes.find((a) => a.id === id);
  if (!asiento) return null;
  const total = (lado: 'debe' | 'haber') => asiento.lineas.reduce((s, l) => s + l[lado], 0);
  const cuadrado = cuadraEnCentimos(total('debe'), total('haber'));
  return {
    asiento,
    lineas: asiento.lineas,
    factura: null,
    validaciones: { cuadrado, errores: cuadrado ? [] : [`Asiento desequilibrado: debe ${total('debe')} ≠ haber ${total('haber')}`], advertencias: [] },
    esManual: false,
    permitidoEditar: false,
    permitidoAnular: false,
    permitidoAprobar: false,
    permitidoAjustar: false,
    ...(asiento.estado === 'SUSTITUIDO' ? { estadoTexto: ESTADO_SUSTITUIDO } : {}),
  };
}
