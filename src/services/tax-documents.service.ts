/**
 * TAX DOCUMENTS SERVICE - Documentos y Libros de Hacienda
 *
 * Responsabilidades:
 * - Libros de IVA (facturas emitidas/recibidas)
 * - Resúmenes para Hacienda (modelo 303, 190, etc.)
 * - Agregaciones fiscales
 * - Exportación de datos
 */

import { badRequest } from '../utils/http-errors';
import { prisma } from '../config/database';
import { esTipoOperacion, REGLA_OPERACION } from '../domain/tipo-operacion.model';
import { notaLibroRecibidas, repartoDeduccionParcial } from '../domain/iva-deducible.model';

/** Casillas de informacion adicional del 303 que salen del libro de emitidas. */
export interface InformativasLibro303 {
  /** [59] entregas intracomunitarias de bienes y servicios */
  '59': number;
  /** [60] exportaciones y asimiladas */
  '60': number;
  /** [120] no sujetas por reglas de localizacion */
  '120': number;
  /** [122] inversion del sujeto pasivo */
  '122': number;
}

const round2 = (n: number): number => Math.round((n + Number.EPSILON) * 100) / 100;

/**
 * Reparto de los apuntes del libro de emitidas para el 303: la base que
 * devenga IVA (las filas sin tipo, anteriores a esta funcion, como siempre, y
 * las NACIONAL) y las bases de las casillas [59], [60], [120] y [122] segun el
 * tipo de operacion guardado en el libro. Puro.
 */
export function repartoLibroEmitidas(
  filas: Array<{ baseImponible: number; tipoOperacion?: string | null; causaExencion?: string | null; nifTercero: string }>,
): { baseDevengada: number; informativas: InformativasLibro303 } {
  let baseDevengada = 0;
  const informativas: InformativasLibro303 = { '59': 0, '60': 0, '120': 0, '122': 0 };
  for (const f of filas) {
    const tipo = esTipoOperacion(f.tipoOperacion) ? f.tipoOperacion : null;
    if (!tipo || tipo === 'NACIONAL') {
      baseDevengada += f.baseImponible || 0;
      continue;
    }
    // El libro no guarda el pais: sale del prefijo del NIF-IVA (FR..., DE...).
    const c = REGLA_OPERACION[tipo].casilla303({ cliente: { pais: null, nifCif: f.nifTercero }, causaExencion: f.causaExencion });
    if (c === '59' || c === '60' || c === '120' || c === '122') informativas[c] = round2(informativas[c] + (f.baseImponible || 0));
  }
  return { baseDevengada, informativas };
}

export class TaxDocumentsService {
  /**
   * Obtener Libro de IVA - Facturas Emitidas
   *
   * Agrupa VATBook con tipoLibro=EMITIDAS por período
   */
  async obtenerLibroIVAEmitidas(
    companyId: string,
    period: string
  ): Promise<{
    periodo: string;
    facturas: any[];
    totalBases: number;
    totalCuotas: number;
    /** Base de las filas que devengan IVA (sin tipo, como siempre, o NACIONAL). */
    baseDevengada: number;
    /** Bases de [59], [60], [120] y [122] por el tipo de operacion de cada fila. */
    informativas: InformativasLibro303;
  }> {
    // Parse period: Q1-2026, Q2-2026, etc.
    const match = period.match(/^Q(\d)-(\d{4})$/);
    if (!match) {
      throw badRequest(
        'Format: Q1-2026, Q2-2026, Q3-2026, Q4-2026'
      );
    }

    const numTrimestre = parseInt(match[1]);
    const ano = parseInt(match[2]);

    if (numTrimestre < 1 || numTrimestre > 4) {
      throw badRequest('Trimestre debe ser 1-4');
    }

    const startDate = new Date(ano, (numTrimestre - 1) * 3, 1);
    const endDate = new Date(ano, numTrimestre * 3, 0);

    const facturas = await prisma.vATBook.findMany({
      where: {
        companyId,
        tipoLibro: 'EMITIDAS',
        fechaFactura: { gte: startDate, lte: endDate },
      },
      orderBy: { fechaFactura: 'asc' },
    });

    const totalBases = facturas.reduce(
      (s, f) => s + (f.baseImponible || 0),
      0
    );
    const totalCuotas = facturas.reduce((s, f) => s + (f.cuotaIva || 0), 0);
    const { baseDevengada, informativas } = repartoLibroEmitidas(facturas);

    return {
      periodo: period,
      facturas: facturas.map((f) => ({
        fecha: f.fechaFactura,
        numero: f.numeroFactura,
        nif: f.nifTercero,
        nombre: f.nombreTercero,
        base: f.baseImponible,
        tipoIva: f.tipoIva,
        cuota: f.cuotaIva,
        // Tipo de operacion y causa de exencion (null en los apuntes anteriores).
        tipoOperacion: f.tipoOperacion ?? null,
        causaExencion: f.causaExencion ?? null,
      })),
      totalBases,
      totalCuotas,
      baseDevengada,
      informativas,
    };
  }

  /**
   * Obtener Libro de IVA - Facturas Recibidas
   */
  async obtenerLibroIVARecibidas(
    companyId: string,
    period: string
  ): Promise<{
    periodo: string;
    facturas: any[];
    totalBases: number;
    totalCuotas: number;
    /** IVA autoliquidado de las compras del trimestre (adquisiciones intracomunitarias e inversion del sujeto pasivo), el de la 477. */
    autoliquidado: number;
    /** FIS-13: la parte de `autoliquidado` que llevan las filas (marcadas AUTOLIQ_* en tipoOperacion); el resto, de filas grabadas antes, no. */
    autoliquidadoEnFilas: number;
    /** IVA no deducible que llevan las cuotas de las filas (FIS-04): no esta en la 472 ni en el 303. */
    noDeducible: number;
    nota: string | null;
  }> {
    const match = period.match(/^Q(\d)-(\d{4})$/);
    if (!match) {
      throw badRequest(
        'Format: Q1-2026, Q2-2026, Q3-2026, Q4-2026'
      );
    }

    const numTrimestre = parseInt(match[1]);
    const ano = parseInt(match[2]);

    if (numTrimestre < 1 || numTrimestre > 4) {
      throw badRequest('Trimestre debe ser 1-4');
    }

    // El libro guarda la fecha a las 00:00 UTC: el trimestre se acota en UTC
    // (con la hora local, el ultimo dia del trimestre se quedaba fuera).
    const startDate = new Date(Date.UTC(ano, (numTrimestre - 1) * 3, 1));
    const finExclusivo = new Date(Date.UTC(ano, numTrimestre * 3, 1));

    // Solo los apuntes de asientos en firme (POSTED): un borrador del lector
    // o un asiento anulado no cuentan. Sin ninguno, el libro esta vacio. Asi
    // el libro cuadra con la 472 y con el 303, salvo:
    // - el IVA autoliquidado de las adquisiciones intracomunitarias: el asiento
    //   lo lleva a la 472 y a la 477 y el 303 a [10]/[11] y [36]/[37]. Desde
    //   FIS-13 va en las filas, con su marca (AUTOLIQ_*); las grabadas antes van
    //   con su tipo (0 %) y sin el. Se da el total (autoliquidado) y lo que ya
    //   llevan las filas (autoliquidadoEnFilas);
    // - el IVA no deducible (FIS-04): las filas llevan la cuota entera de la
    //   factura (art. 64 RIVA) y la 472 y el 303, solo la parte deducible. Se da
    //   aparte (noDeducible) y, del autoliquidado, la parte no deducible va en la nota.
    const posted = await prisma.journalEntry.findMany({ where: { companyId, estado: 'POSTED' }, select: { id: true } });
    const facturas = posted.length
      ? await prisma.vATBook.findMany({
          where: {
            companyId,
            tipoLibro: 'RECIBIDAS',
            fechaFactura: { gte: startDate, lt: finExclusivo },
            asientoId: { in: posted.map((p) => p.id) },
          },
          orderBy: [{ fechaFactura: 'asc' }, { numeroFactura: 'asc' }],
        })
      : [];

    const totalBases = round2(facturas.reduce((s, f) => s + (f.baseImponible || 0), 0));
    const totalCuotas = round2(facturas.reduce((s, f) => s + (f.cuotaIva || 0), 0));
    const lineas477 = posted.length
      ? await prisma.journalEntryLine.findMany({
          where: { companyId, accountCode: { startsWith: '477' }, entry: { estado: 'POSTED', origen: 'FACTURA_GASTO', fecha: { gte: startDate, lt: finExclusivo } } },
          select: { debe: true, haber: true },
        })
      : [];
    const autoliquidadoC = lineas477.reduce((a, l) => a + Math.round(Number(l.haber) * 100) - Math.round(Number(l.debe) * 100), 0);
    const autoliquidado = autoliquidadoC / 100;
    const autoliquidadoEnFilasC = facturas
      .filter((f) => f.tipoOperacion?.startsWith('AUTOLIQ_'))
      .reduce((a, f) => a + Math.round(Number(f.cuotaIva) * 100), 0);
    const autoliquidadoEnFilas = autoliquidadoEnFilasC / 100;
    // FIS-04: lo autoliquidado que llego a la 472 (la parte deducible) y el IVA no deducible de las filas.
    const lineas472Auto = autoliquidadoC
      ? await prisma.journalEntryLine.findMany({
          where: {
            companyId,
            accountCode: { startsWith: '472' },
            accountName: { startsWith: 'IVA soportado autoliquidado' },
            entry: { estado: 'POSTED', origen: 'FACTURA_GASTO', fecha: { gte: startDate, lt: finExclusivo } },
          },
          select: { debe: true, haber: true },
        })
      : [];
    const noDeducibleAutoliquidadoC = autoliquidadoC - lineas472Auto.reduce((a, l) => a + Math.round(Number(l.debe) * 100) - Math.round(Number(l.haber) * 100), 0);
    const noDeducibleC = await this.ivaNoDeducibleDeAsientos(companyId, [...new Set(facturas.map((f) => f.asientoId).filter((x): x is string => !!x))]);
    const noDeducible = noDeducibleC / 100;

    return {
      periodo: period,
      autoliquidado,
      autoliquidadoEnFilas,
      noDeducible,
      nota: notaLibroRecibidas({ autoliquidado, noDeducible, noDeducibleAutoliquidado: noDeducibleAutoliquidadoC / 100, autoliquidadoEnFilas }),
      facturas: facturas.map((f) => ({
        fecha: f.fechaFactura,
        // El numero que puso el proveedor; el de registro (G-12) aparte.
        numero: f.numeroFacturaEmisor ?? f.numeroFactura,
        numeroRegistro: f.numeroFactura,
        nif: f.nifTercero,
        nombre: f.nombreTercero,
        base: f.baseImponible,
        tipoIva: f.tipoIva,
        cuota: f.cuotaIva,
        observaciones: f.observaciones ?? null,
      })),
      totalBases,
      totalCuotas,
    };
  }

  /**
   * IVA no deducible (en centimos) de la cuota de las facturas de gasto de unos
   * asientos (FIS-04): de cada linea con un % deducible menor de 100, la cuota
   * menos su parte deducible (el mismo calculo que el asiento).
   */
  private async ivaNoDeducibleDeAsientos(companyId: string, asientoIds: string[]): Promise<number> {
    if (!asientoIds.length) return 0;
    const asientos = await prisma.journalEntry.findMany({ where: { companyId, id: { in: asientoIds }, invoiceType: 'GASTO' }, select: { invoiceId: true } });
    const ids = [...new Set(asientos.map((a) => a.invoiceId).filter((x): x is string => !!x))];
    if (!ids.length) return 0;
    const lineas = await prisma.expenseInvoiceLine.findMany({
      where: { invoiceId: { in: ids }, porcentajeDeducible: { lt: 100 } },
      select: { baseLine: true, ivaImporte: true, porcentajeDeducible: true },
    });
    // El mismo reparto que el 303 y el 390 (repartoDeduccionParcial): del libro solo sale la cuota no deducible.
    return lineas.reduce(
      (a, l) => a + repartoDeduccionParcial(Math.round(Number(l.baseLine) * 100), Math.round(Number(l.ivaImporte) * 100), l.porcentajeDeducible).cuotaNoDeducibleCentimos,
      0,
    );
  }

  /**
   * Resumen 303 (IVA Trimestral)
   *
   * Calcula:
   * - Totales de IVA emitidas (repercutido)
   * - Totales de IVA recibidas (soportado)
   * - Cuota a ingresar/deuda
   */
  async obtenerResumen303(
    companyId: string,
    period: string
  ): Promise<{
    periodo: string;
    emitidas: { totalBases: number; totalCuotas: number };
    recibidas: { totalBases: number; totalCuotas: number };
    cuotaAIngresar: number;
    deuda: boolean;
  }> {
    const emitidas = await this.obtenerLibroIVAEmitidas(
      companyId,
      period
    );
    const recibidas = await this.obtenerLibroIVARecibidas(
      companyId,
      period
    );

    // FIS-13: el autoliquidado que llevan las filas de recibidas no esta en emitidas: no resta.
    const cuotaAIngresar = emitidas.totalCuotas - (recibidas.totalCuotas - recibidas.autoliquidadoEnFilas);

    return {
      periodo: period,
      emitidas: {
        totalBases: emitidas.totalBases,
        totalCuotas: emitidas.totalCuotas,
      },
      recibidas: {
        totalBases: recibidas.totalBases,
        totalCuotas: recibidas.totalCuotas,
      },
      cuotaAIngresar,
      deuda: cuotaAIngresar > 0,
    };
  }

  /**
   * Resumen 190 (Retenciones)
   *
   * Agrupa retenciones por tercero, tipo, año
   */
  async obtenerResumen190(
    companyId: string,
    year: number
  ): Promise<{
    ano: number;
    retenciones: any[];
    totalBases: number;
    totalRetenciones: number;
  }> {
    const retenciones = await prisma.retentionBook.findMany({
      where: {
        companyId,
        ano: year,
      },
      orderBy: { nifTercero: 'asc' },
    });

    const totalBases = retenciones.reduce(
      (s, r) => s + (r.baseImponible || 0),
      0
    );
    const totalRetenciones = retenciones.reduce(
      (s, r) => s + (r.cuotaRetencion || 0),
      0
    );

    return {
      ano: year,
      retenciones: retenciones.map((r) => ({
        nif: r.nifTercero,
        nombre: r.nombreTercero,
        tipo: r.tipoRetencionNombre,
        porcentaje: r.porcentajeRetencion,
        base: r.baseImponible,
        cuota: r.cuotaRetencion,
      })),
      totalBases,
      totalRetenciones,
    };
  }

  /**
   * Exportar Modelo 303
   *
   * Genera borrador de modelo 303 en formato TXT (AEAT) o JSON
   */
  async exportarModelo303(
    companyId: string,
    period: string,
    format: 'txt' | 'json'
  ): Promise<string | any> {
    const resumen = await this.obtenerResumen303(
      companyId,
      period
    );

    if (format === 'json') {
      return resumen;
    }

    // Formato TXT simplificado para AEAT
    let txt = `MODELO 303 - ${period}\n`;
    txt += `================================================\n`;
    txt += `Empresa: ${companyId}\n`;
    txt += `Período: ${period}\n`;
    txt += `\n`;
    txt += `IVA REPERCUTIDO (Facturas Emitidas):\n`;
    txt += `  Base Imponible: ${resumen.emitidas.totalBases.toFixed(
      2
    )} €\n`;
    txt += `  Cuota IVA: ${resumen.emitidas.totalCuotas.toFixed(2)} €\n`;
    txt += `\n`;
    txt += `IVA SOPORTADO (Facturas Recibidas):\n`;
    txt += `  Base Imponible: ${resumen.recibidas.totalBases.toFixed(
      2
    )} €\n`;
    txt += `  Cuota IVA: ${resumen.recibidas.totalCuotas.toFixed(2)} €\n`;
    txt += `\n`;
    txt += `RESULTADO:\n`;
    txt += `  Cuota a ${
      resumen.deuda ? 'INGRESAR' : 'DEVOLVER'
    }: ${Math.abs(resumen.cuotaAIngresar).toFixed(2)} €\n`;
    txt += `================================================\n`;
    txt += `NOTA: Este es un borrador. Verificar con asesor antes de presentar.\n`;

    return txt;
  }
}

export const taxDocumentsService = new TaxDocumentsService();
