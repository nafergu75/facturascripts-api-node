/**
 * Fuente unica de lo fiscal de las retenciones: modelo 111 (trabajo y
 * profesionales) y modelo 190 (un registro por perceptor y clave). La usan el
 * modulo Impuestos (casillas oficiales y TXT del 111), la pantalla de modelos
 * fiscales (tax-models) y las rutas de nominas. Ver docs/ADR-004-nominas-fuente-fiscal.md.
 *
 *  - Trabajo: la tabla Nomina (una por trabajador y mes), no RetentionBook ni el
 *    resumen mensual antiguo. Va por FECHA DE PAGO (art. 78.1 RIRPF: la
 *    obligacion de retener nace al pagar): una nomina de diciembre pagada en
 *    enero entra en el 1T del ano siguiente. Cuentan las no anuladas; las que
 *    siguen en borrador tambien, con aviso.
 *  - Profesionales (actividades economicas): facturas de gasto con retencion,
 *    por su fecha contable y con el criterio fiscal de domain/factura-gasto.model
 *    (sin borradores ni anuladas). Los alquileres no: van al 115.
 *  - Resumen mensual antiguo (NominaResumen, solo totales): solo para los meses
 *    sin nominas por trabajador, con aviso de que la casilla 01 no es fiable.
 *    No entra en el 190.
 */
import { Prisma } from '@prisma/client';
import { prisma } from '../../config/database';
import type { PeriodoFiscal } from '../../domain/impuestos.model';
import { badRequest } from '../../utils/http-errors';
import { aCentimos } from '../../utils/money';
import { normalizarNif } from '../../utils/nif';
import { conDatosPersonales, FALTA_DISCAPACIDAD_ILEGIBLE_190, totales190 } from './modelo190';
import { leerDiscapacidad } from './cifradoEmpleado';
import {
  aparicionesRetencionEntre,
  desgloseRetencionGasto,
  fechaContableGasto,
  periodosDeFecha,
  whereGastosFiscales,
  type DatosFiscalesGasto,
} from '../../domain/factura-gasto.model';
import { avisoExcesoRetencion, retencionesPorPerceptor, topeCero } from '../../domain/rectificativa-gasto.model';

const euros = (centimos: number): number => Math.round(centimos) / 100;
const mm = (n: number) => String(n).padStart(2, '0');
const fmt = (n: number) => `${n.toLocaleString('es-ES', { minimumFractionDigits: 2, maximumFractionDigits: 2, useGrouping: true })} €`;

const tablaLista = (nombre: string): boolean =>
  typeof (prisma as unknown as Record<string, { findMany?: unknown } | undefined>)[nombre]?.findMany === 'function';

export const AVISO_SIN_TABLAS =
  'Las tablas de nóminas no existen todavía en la base de datos: el 111 y el 190 salen sin nóminas. Aplica el esquema (scripts/aplicar-esquema-prod.sh) antes de usar Nóminas.';

/**
 * Consulta de las tablas de nominas. Si el codigo se despliega antes de aplicar
 * el esquema (la tabla o una columna no existen: P2021/P2022), el 111 y el 190
 * de las empresas sin nominas siguen funcionando: sin nominas y con un aviso.
 */
async function consultaNominas<T>(fn: () => Promise<T>, vacio: T, avisos?: string[]): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && (e.code === 'P2021' || e.code === 'P2022')) {
      if (avisos && !avisos.includes(AVISO_SIN_TABLAS)) avisos.push(AVISO_SIN_TABLAS);
      return vacio;
    }
    throw e;
  }
}

// ---------------------------------------------------------------------------
// Periodos
// ---------------------------------------------------------------------------

/** Periodo fiscal de un ejercicio: '1T'..'4T', '01'..'12' (111 mensual) o '0A' (ano). */
export function periodoFiscal(ejercicio: number, periodo: string): PeriodoFiscal {
  const p = String(periodo).toUpperCase().trim();
  const ultimo = (m: number) => new Date(Date.UTC(ejercicio, m, 0)).toISOString().slice(0, 10);
  if (p === '0A') return { ejercicio, periodo: '0A', tipo: 'anual', fechaInicio: `${ejercicio}-01-01`, fechaFin: `${ejercicio}-12-31` };
  const t = /^([1-4])T$/.exec(p);
  if (t) {
    const n = Number(t[1]);
    return { ejercicio, periodo: `${n}T`, tipo: 'trimestral', fechaInicio: `${ejercicio}-${mm(n * 3 - 2)}-01`, fechaFin: ultimo(n * 3) };
  }
  const m = /^(0?[1-9]|1[0-2])$/.exec(p);
  if (m) {
    const n = Number(m[1]);
    return { ejercicio, periodo: mm(n), tipo: 'mensual', fechaInicio: `${ejercicio}-${mm(n)}-01`, fechaFin: ultimo(n) };
  }
  throw badRequest(`Periodo "${periodo}" no válido: usa 1T, 2T, 3T, 4T, un mes (01-12) o 0A.`);
}

/**
 * La empresa presenta el 111 (y el 115) cada mes: gran empresa en los ajustes
 * fiscales, como el calendario (calendarioEjercicio). Solo lee.
 */
export async function presenta111Mensual(companyId: string): Promise<boolean> {
  const tabla = (prisma as unknown as Record<string, { findUnique?: unknown } | undefined>).ajustesFiscales;
  if (typeof tabla?.findUnique !== 'function') return false;
  const fila = await prisma.ajustesFiscales.findUnique({ where: { companyId } });
  return fila?.granEmpresa === true;
}

/** Meses (1-12) del ejercicio que cubre un periodo. */
function mesesDe(p: PeriodoFiscal): number[] {
  const desde = Number(p.fechaInicio.slice(5, 7));
  const hasta = Number(p.fechaFin.slice(5, 7));
  return Array.from({ length: hasta - desde + 1 }, (_, i) => desde + i);
}

// ---------------------------------------------------------------------------
// 111: rendimientos del trabajo (puro)
// ---------------------------------------------------------------------------

export interface NominaFiscal {
  empleadoId: string;
  nif: string;
  ejercicio: number;
  mes: number;
  ejercicioDevengo: number | null;
  fechaPago: string;
  estado: string;
  tipo?: string;
  brutoDinerario: number;
  indemnizacionSujeta: number;
  indemnizacionExenta: number;
  dietasExentas: number;
  especieValoracion: number;
  ingresoACuenta: number;
  ingresoACuentaRepercutido: boolean;
  irpf: number;
  ssTrabajador: number;
}

export interface ResumenAntiguoNominas {
  mes: number;
  totalBruto: number;
  totalIRPF: number;
}

/** Casillas 01-06 del 111 (rendimientos del trabajo). */
export interface Casillas111Trabajo {
  /** [01] Perceptores distintos (por NIF) con percepciones dinerarias. */
  perceptoresDinerarios: number;
  /** [02] Bruto dinerario + indemnizacion sujeta (sin dietas ni indemnizaciones exentas). */
  percepcionesDinerarias: number;
  /** [03] IRPF retenido. */
  retencionesDinerarias: number;
  /** [04] Perceptores distintos con retribucion en especie. */
  perceptoresEspecie: number;
  /**
   * [05] Valoracion de la especie, sin el ingreso a cuenta (va en la [06]),
   * con el mismo criterio que el campo "valoracion" del 190: asi la suma de los
   * cuatro 111 cuadra con las percepciones del 190.
   */
  percepcionesEspecie: number;
  /** [06] Ingresos a cuenta de la especie. */
  ingresosACuenta: number;
}

/**
 * Casillas 01-06 a partir de las nominas del periodo (ya filtradas por fecha
 * de pago y sin anuladas) y, para los meses sin nominas, del resumen antiguo.
 */
export function agregarTrabajo111(nominas: NominaFiscal[], antiguos: ResumenAntiguoNominas[] = []): { casillas: Casillas111Trabajo; avisos: string[] } {
  const c = (v: number) => aCentimos(Number(v) || 0);
  const dinerarioPorNif = new Map<string, number>();
  const especiePorNif = new Map<string, number>();
  let dinerario = 0;
  let irpf = 0;
  let especie = 0;
  let iac = 0;
  for (const n of nominas) {
    const d = c(n.brutoDinerario) + c(n.indemnizacionSujeta);
    dinerarioPorNif.set(n.nif, (dinerarioPorNif.get(n.nif) ?? 0) + d);
    especiePorNif.set(n.nif, (especiePorNif.get(n.nif) ?? 0) + c(n.especieValoracion));
    dinerario += d;
    irpf += c(n.irpf);
    especie += c(n.especieValoracion);
    iac += c(n.ingresoACuenta);
  }
  const avisos: string[] = [];
  let perceptores = [...dinerarioPorNif.values()].filter((v) => v > 0).length;
  if (antiguos.length) {
    for (const a of antiguos) {
      dinerario += c(a.totalBruto);
      irpf += c(a.totalIRPF);
    }
    if (perceptores === 0 && antiguos.some((a) => c(a.totalBruto) > 0)) perceptores = 1;
    avisos.push(
      `${antiguos.length === 1 ? 'Un mes' : `${antiguos.length} meses`} del periodo (${antiguos.map((a) => mm(a.mes)).join(', ')}) solo ${antiguos.length === 1 ? 'tiene' : 'tienen'} el resumen antiguo de nóminas, sin trabajadores: la casilla 01 no es fiable. Corrígela con el número real de perceptores o importa las nóminas por trabajador.`,
    );
  }
  return {
    casillas: {
      perceptoresDinerarios: perceptores,
      percepcionesDinerarias: euros(dinerario),
      retencionesDinerarias: euros(irpf),
      perceptoresEspecie: [...especiePorNif.values()].filter((v) => v > 0).length,
      percepcionesEspecie: euros(especie),
      ingresosACuenta: euros(iac),
    },
    avisos,
  };
}

export interface RetencionesTrabajo {
  periodo: PeriodoFiscal;
  casillas: Casillas111Trabajo;
  /** Nominas que entran (por fecha de pago) y cuantas siguen en borrador. */
  nominas: number;
  borradores: number;
  /** Meses que solo tienen el resumen antiguo (sin trabajadores). */
  mesesResumenAntiguo: number[];
  /** Lo que suman esos resumenes antiguos (ya incluido en las casillas 02 y 03). */
  resumenAntiguo: { bruto: number; irpf: number };
  avisos: string[];
}

function aNominaFiscal(n: Record<string, unknown> & { empleado: { nif: string } }): NominaFiscal {
  const num = (k: string) => Number(n[k] ?? 0);
  return {
    empleadoId: String(n.empleadoId),
    nif: n.empleado.nif,
    ejercicio: Number(n.ejercicio),
    mes: Number(n.mes),
    ejercicioDevengo: n.ejercicioDevengo === null || n.ejercicioDevengo === undefined ? null : Number(n.ejercicioDevengo),
    fechaPago: String(n.fechaPago),
    estado: String(n.estado),
    tipo: n.tipo === undefined ? undefined : String(n.tipo),
    brutoDinerario: num('brutoDinerario'),
    indemnizacionSujeta: num('indemnizacionSujeta'),
    indemnizacionExenta: num('indemnizacionExenta'),
    dietasExentas: num('dietasExentas'),
    especieValoracion: num('especieValoracion'),
    ingresoACuenta: num('ingresoACuenta'),
    ingresoACuentaRepercutido: n.ingresoACuentaRepercutido === true,
    irpf: num('irpf'),
    ssTrabajador: num('ssTrabajador'),
  };
}

/** Nominas no anuladas pagadas (fecha de pago) entre dos fechas, con el NIF del trabajador. */
async function nominasPagadasEntre(companyId: string, desde: string, hasta: string, avisos?: string[]): Promise<NominaFiscal[]> {
  if (!tablaLista('nomina')) return [];
  const filas = await consultaNominas(
    () =>
      prisma.nomina.findMany({
        where: { companyId, estado: { not: 'ANULADA' }, fechaPago: { gte: desde, lte: hasta } },
        include: { empleado: { select: { nif: true } } },
      }),
    [],
    avisos,
  );
  return filas.map((n) => aNominaFiscal(n as unknown as Record<string, unknown> & { empleado: { nif: string } }));
}

const NOMBRE_MES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];

/**
 * Resumenes antiguos (solo totales) de los meses del periodo que no tienen
 * ninguna nomina por trabajador. Si un mes se grabo varias veces, cuenta el
 * ultimo (antes se sumaban y un mes grabado dos veces salia doble), pero con
 * un aviso que dice cuantos hay y sus importes, para que el usuario decida.
 */
async function resumenesAntiguos(companyId: string, periodo: PeriodoFiscal, avisos?: string[]): Promise<ResumenAntiguoNominas[]> {
  if (!tablaLista('nominaResumen')) return [];
  const meses = mesesDe(periodo);
  const filas = await prisma.nominaResumen.findMany({
    where: { companyId, ejercicio: periodo.ejercicio, mes: { in: meses } },
    orderBy: { createdAt: 'desc' },
  });
  if (!filas.length) return [];
  const conNominas = tablaLista('nomina')
    ? new Set(
        (
          await consultaNominas(
            () =>
              prisma.nomina.findMany({
                where: { companyId, ejercicio: periodo.ejercicio, mes: { in: meses }, estado: { not: 'ANULADA' } },
                select: { mes: true },
                distinct: ['mes'],
              }),
            [] as Array<{ mes: number }>,
            avisos,
          )
        ).map((n) => n.mes),
      )
    : new Set<number>();
  const porMes = new Map<number, ResumenAntiguoNominas>();
  const todosPorMes = new Map<number, number[]>();
  for (const r of filas) {
    if (conNominas.has(r.mes)) continue;
    todosPorMes.set(r.mes, [...(todosPorMes.get(r.mes) ?? []), Number(r.totalIRPF)]);
    if (porMes.has(r.mes)) continue;
    porMes.set(r.mes, { mes: r.mes, totalBruto: Number(r.totalBruto), totalIRPF: Number(r.totalIRPF) });
  }
  for (const [mes, irpfs] of todosPorMes) {
    if (irpfs.length < 2 || !avisos) continue;
    // irpfs va del mas reciente al mas antiguo: el primero es el que cuenta.
    avisos.push(
      `${NOMBRE_MES[mes - 1]} de ${periodo.ejercicio} tiene ${irpfs.length} resúmenes antiguos de nóminas (IRPF ${[...irpfs].reverse().map(fmt).join(', ')}, del más antiguo al último): ` +
        `solo cuenta el último grabado (${fmt(irpfs[0])}). Si eran nóminas distintas (por ejemplo, la ordinaria y la paga extra), impórtalas por trabajador o corrige la casilla 03.`,
    );
  }
  return [...porMes.values()].sort((a, b) => a.mes - b.mes);
}

/**
 * Casillas 01-06 del 111 de un periodo: las nominas no anuladas cuya fecha de
 * pago cae en el periodo (y el resumen antiguo de los meses sin nominas).
 */
export async function retencionesTrabajo(companyId: string, periodo: PeriodoFiscal): Promise<RetencionesTrabajo> {
  const avisosConsulta: string[] = [];
  const [nominas, antiguos] = await Promise.all([
    nominasPagadasEntre(companyId, periodo.fechaInicio, periodo.fechaFin, avisosConsulta),
    resumenesAntiguos(companyId, periodo, avisosConsulta),
  ]);
  const { casillas, avisos } = agregarTrabajo111(nominas, antiguos);
  avisos.push(...avisosConsulta);
  const borradores = nominas.filter((n) => n.estado === 'BORRADOR').length;
  if (borradores) {
    avisos.unshift(
      `${borradores} nómina(s) con pago en el periodo siguen en borrador: cuentan en el 111, pero contabilízalas (o corrígelas) antes de presentarlo.`,
    );
  }
  const c = (v: number) => aCentimos(Number(v) || 0);
  return {
    periodo,
    casillas,
    nominas: nominas.length,
    borradores,
    mesesResumenAntiguo: antiguos.map((a) => a.mes),
    resumenAntiguo: {
      bruto: euros(antiguos.reduce((a, r) => a + c(r.totalBruto), 0)),
      irpf: euros(antiguos.reduce((a, r) => a + c(r.totalIRPF), 0)),
    },
    avisos,
  };
}

// ---------------------------------------------------------------------------
// 111: rendimientos de actividades economicas (profesionales)
// ---------------------------------------------------------------------------

export interface RetencionesActividades {
  /** [07] Profesionales distintos con retencion. */
  perceptores: number;
  /** [08] Base de las facturas con retencion. */
  percepciones: number;
  /** [09] Retenciones practicadas. */
  retenciones: number;
  /** Desglose por el tipo de retencion de las facturas (15 %, 7 %...), para las pantallas. */
  porTipo: Array<{ porcentaje: number; perceptores: number; base: number; cuota: number }>;
  /** Facturas anuladas cuya retencion sigue en un 111 presentado, y el exceso de retencion de los abonos. */
  avisos?: string[];
  /**
   * Retencion de abonos que no cabe en este periodo (la que no cabe en la de su
   * perceptor en el año, mas lo que deja [09] por debajo de cero): pasa de la
   * 4751 a la 4709.
   */
  excesoAbonos?: number;
  /**
   * Parte de excesoAbonos que si cuenta en el 190 (el perceptor la netea en el
   * año) pero no en este 111 ([09] como mucho hasta cero): el 190 la descuenta
   * al cuadrar con los 111.
   */
  excesoTope?: number;
}

/** Desglose de las facturas con retencion por su tipo (puro). */
export function desgloseActividadesPorTipo(
  facturas: Array<{ supplierId: string; baseTotal: unknown; retencionTotal: unknown; tipoRetencion?: unknown }>,
): RetencionesActividades['porTipo'] {
  const grupos = new Map<number, { prov: Set<string>; base: number; cuota: number }>();
  for (const f of facturas) {
    const pct = Number(f.tipoRetencion) || 0;
    const g = grupos.get(pct) ?? { prov: new Set<string>(), base: 0, cuota: 0 };
    g.prov.add(f.supplierId);
    g.base += aCentimos(Number(f.baseTotal));
    g.cuota += aCentimos(Number(f.retencionTotal));
    grupos.set(pct, g);
  }
  return [...grupos]
    .sort((a, b) => b[0] - a[0])
    .map(([porcentaje, g]) => ({ porcentaje, perceptores: g.prov.size, base: euros(g.base), cuota: euros(g.cuota) }));
}

/**
 * Para las facturas ANULADAS con contraasiento: el periodo (`1T`, `05`...) en
 * que su retencion ya se declaro, si el 111 o el 115 de su fecha contable esta
 * presentado; null si no. Sin anuladas no consulta nada.
 */
export async function retencionDeclaradaEn(
  companyId: string,
  codigo: '111' | '115',
  facturas: DatosFiscalesGasto[],
): Promise<(f: DatosFiscalesGasto) => string | null> {
  const anuladas = facturas.filter((f) => f.estado === 'ANULADA' && f.anulacionAsientoId);
  if (!anuladas.length || !tablaLista('modeloImpuesto')) return () => null;
  const ejercicios = [...new Set(anuladas.map((f) => Number(fechaContableGasto(f).slice(0, 4))))];
  const presentados = await prisma.modeloImpuesto.findMany({
    where: { companyId, codigo, estado: 'presentado', ejercicio: { in: ejercicios } },
    select: { ejercicio: true, periodo: true },
  });
  const claves = new Set(presentados.map((m) => `${m.ejercicio}|${m.periodo}`));
  return (f) => {
    if (f.estado !== 'ANULADA') return null;
    const fecha = fechaContableGasto(f);
    return periodosDeFecha(fecha).find((p) => claves.has(`${fecha.slice(0, 4)}|${p}`)) ?? null;
  };
}

/** Aviso de una anulada cuya retencion sigue en un modelo presentado. */
export const avisoRetencionAnulada = (numero: string, proveedor: string, codigo: '111' | '115', periodo: string, ejercicio: string) =>
  `La factura ${numero} de ${proveedor} está anulada, pero su retención se declaró en el ${codigo} del ${periodo} de ${ejercicio}: si no llegaste a pagarla, pide la rectificación de ese modelo.`;

/**
 * Facturas de gasto de PROFESIONALES con retencion entre dos fechas, una fila
 * por factura y porcentaje (domain/factura-gasto.model): sin borradores; una
 * anulada no resta nunca y solo cuenta, en su periodo, si su 111 ya estaba
 * presentado (con un aviso). Los alquileres no entran (van al 115). La base es
 * la de las lineas con retencion.
 *
 * La retencion de un abono solo resta de la de su mismo perceptor en el año
 * (retencionesPorPerceptor): por eso se leen las del año desde el 1 de enero y
 * se devuelven las del periodo con lo que cuenta de cada una y lo que no cabe.
 */
async function retencionesProfesionalesEntre(companyId: string, desde: string, hasta: string) {
  type Fila = {
    supplierId: string;
    signo: 1;
    /** Lo que cuenta en el modelo (en un abono, lo que cabe). */
    baseTotal: number;
    retencionTotal: number;
    tipoRetencion: number;
    supplier: { nifCif: string; nombreFiscal: string; cp: string | null; provincia: string | null };
    /** Abono o rectificativa con la retencion en negativo: su numero, la fecha de lo que rectifica y su retencion entera (centimos). */
    abono?: { numero: string; fechaOriginal: string | null; retencion: number };
    /** Retencion del abono que no cabe (centimos, positiva). */
    excesoRetencion: number;
  };
  const filas: Fila[] = [];
  const avisos: string[] = [];
  if (!tablaLista('expenseInvoice')) return { filas, avisos };
  const inicioAnio = `${desde.slice(0, 4)}-01-01`;
  const facturas = await prisma.expenseInvoice.findMany({
    where: { AND: [whereGastosFiscales(companyId, inicioAnio, hasta), { tipoGasto: { not: 'ALQUILER' }, retencionTotal: { not: 0 } }] },
    include: {
      lineas: true,
      supplier: { select: { nifCif: true, nombreFiscal: true, cp: true, provincia: true } },
      rectifica: { include: { original: { select: { fechaEmision: true, fechaRegistro: true } } } },
    },
  });
  const declaradaEn = await retencionDeclaradaEn(companyId, '111', facturas);
  const todas: Array<Omit<Fila, 'excesoRetencion'> & { fecha: string; enPeriodo: boolean; clave: string; deAnioAnterior: boolean }> = [];
  for (const f of facturas) {
    const periodo = declaradaEn(f);
    for (const { fecha } of aparicionesRetencionEntre(f, inicioAnio, hasta, periodo !== null)) {
      const enPeriodo = fecha >= desde && fecha <= hasta;
      if (periodo && enPeriodo) avisos.push(avisoRetencionAnulada(f.numeroFacturaProveedor ?? f.numeroCompleto, f.supplier.nombreFiscal, '111', periodo, fechaContableGasto(f).slice(0, 4)));
      const esAbono = aCentimos(Number(f.retencionTotal)) < 0;
      const enlace = esAbono ? f.rectifica?.[0] : undefined;
      const fechaOriginal = enlace ? (enlace.original ? fechaContableGasto(enlace.original) : (enlace.fechaOriginal ?? enlace.periodoDesde)) : null;
      for (const d of desgloseRetencionGasto(f)) {
        todas.push({
          supplierId: f.supplierId,
          signo: 1,
          baseTotal: d.base,
          retencionTotal: d.cuota,
          tipoRetencion: d.porcentaje,
          supplier: f.supplier,
          ...(esAbono ? { abono: { numero: f.numeroFacturaProveedor ?? f.numeroCompleto, fechaOriginal, retencion: aCentimos(d.cuota) } } : {}),
          fecha,
          enPeriodo,
          // El registro del 190 (proveedor y subclave): ninguno puede quedar en negativo.
          clave: `${f.supplierId}|${subclaveG(d.porcentaje)}`,
          deAnioAnterior: esAbono && !!fechaOriginal && fechaOriginal < `${fecha.slice(0, 4)}-01-01`,
        });
      }
    }
  }
  const contadas = retencionesPorPerceptor(
    todas.map((f) => ({ clave: f.clave, fecha: f.fecha, base: aCentimos(Number(f.baseTotal)), retencion: aCentimos(Number(f.retencionTotal)), deAnioAnterior: f.deAnioAnterior })),
  );
  todas.forEach((t, i) => {
    if (!t.enPeriodo) return;
    const { fecha: _fecha, enPeriodo: _enPeriodo, clave: _clave, deAnioAnterior: _anterior, ...f } = t;
    filas.push({ ...f, baseTotal: euros(contadas[i].base), retencionTotal: euros(contadas[i].retencion), excesoRetencion: contadas[i].exceso });
  });
  return { filas, avisos };
}

/**
 * Retenciones a profesionales [07]-[09]: facturas de gasto con retencion en su
 * fecha contable (ver retencionesProfesionalesEntre). Los alquileres van al 115.
 */
export async function retencionesActividades(companyId: string, periodo: PeriodoFiscal): Promise<RetencionesActividades> {
  const { filas: conIrpf, avisos } = await retencionesProfesionalesEntre(companyId, periodo.fechaInicio, periodo.fechaFin);
  // La retencion de un abono resta en este periodo, solo de la de su mismo
  // perceptor en el año (retencionesPorPerceptor), y la casilla queda como
  // mucho a cero (decision P1). Lo que no cabe se avisa: se recupera
  // rectificando el 111 en que se declaro y no cuenta en ningun otro periodo.
  const base = topeCero(conIrpf.reduce((a, f) => a + aCentimos(Number(f.baseTotal)), 0));
  const ret = topeCero(conIrpf.reduce((a, f) => a + aCentimos(Number(f.retencionTotal)), 0));
  const exceso = conIrpf.reduce((a, f) => a + f.excesoRetencion, 0) + ret.exceso;
  if (exceso > 0) {
    const porAbono = new Map<string, { numero: string; retencion: number; fechaOriginal: string | null }>();
    for (const f of conIrpf) {
      if (!f.abono) continue;
      const a = porAbono.get(f.abono.numero) ?? { numero: f.abono.numero, fechaOriginal: f.abono.fechaOriginal, retencion: 0 };
      a.retencion += f.abono.retencion;
      porAbono.set(f.abono.numero, a);
    }
    const abonos = [...porAbono.values()];
    const total = abonos.reduce((s, a) => s - a.retencion, 0);
    avisos.push(avisoExcesoRetencion({ modelo: '111', abonos, restado: total - exceso, exceso }));
  }
  const conImporte = conIrpf.filter((f) => aCentimos(Number(f.baseTotal)) !== 0 || aCentimos(Number(f.retencionTotal)) !== 0);
  return {
    // [07]: quien solo tiene abonos en el periodo no cuenta como perceptor.
    perceptores: new Set(conIrpf.filter((f) => !f.abono).map((f) => f.supplierId)).size,
    percepciones: euros(base.valor),
    retenciones: euros(ret.valor),
    porTipo: desgloseActividadesPorTipo(conImporte),
    ...(avisos.length ? { avisos } : {}),
    ...(exceso > 0 ? { excesoAbonos: euros(exceso) } : {}),
    ...(ret.exceso > 0 ? { excesoTope: euros(ret.exceso) } : {}),
  };
}

// ---------------------------------------------------------------------------
// 190: un registro por perceptor, clave y subclave
// ---------------------------------------------------------------------------

/** Registro de perceptor del 190 (los importes en euros, positivos). */
export interface Perceptor190 {
  clave: string;
  /** Subclave de dos digitos (claves B, C, E, F, G, H, I, K y L); null en la A. */
  subclave: string | null;
  nif: string;
  /** Apellidos y nombre (personas fisicas) o razon social. */
  nombre: string;
  /** Codigo de provincia de dos digitos (01-52, 98). */
  provincia: string | null;
  percepcionIntegra: number;
  retenciones: number;
  valoracionEspecie: number;
  ingresosACuentaEfectuados: number;
  ingresosACuentaRepercutidos: number;
  /** Ejercicio de devengo si es anterior (atrasos); null si es el del 190. */
  ejercicioDevengo: number | null;
  /** Gastos deducibles (art. 19.2 LIRPF): la SS a cargo del trabajador. */
  gastosDeducibles: number;
  anioNacimiento: number | null;
  /** 1, 2 o 3 (3 si no la comunico). */
  situacionFamiliar: number | null;
  nifConyuge: string | null;
  discapacidad: number | null;
  /** Contrato o relacion (solo clave A): 1 general, 2 inferior al ano... */
  contrato: number | null;
  movilidadGeografica: boolean;
  origen: 'nomina' | 'profesional';
  empleadoId?: string;
  proveedorId?: string;
  /** Nominas o facturas que suma. */
  documentos: number;
  /** Datos que faltan para poder generar el fichero. */
  faltan: string[];
}

export interface Modelo190 {
  ejercicio: number;
  perceptores: Perceptor190[];
  totales: {
    /** Registros de perceptor (tipo 2). */
    registros: number;
    /** Personas distintas (por NIF). */
    perceptores: number;
    /** Percepciones dinerarias + valoracion de la especie. */
    percepciones: number;
    /** Retenciones + ingresos a cuenta efectuados. */
    retenciones: number;
  };
  /**
   * Suma de los 111 del ano (retenciones e ingresos a cuenta), para cuadrar
   * con el 190: el 111 presentado (sus casillas guardadas), trimestral o
   * mensual, o, si no se ha presentado, el calculado sin el resumen antiguo
   * (que no entra en el 190).
   */
  cuadre111: {
    /**
     * Un trimestre por fila. Con el 111 mensual, `meses` son los meses
     * presentados que se suman en ese trimestre (los que falten, calculados).
     */
    trimestres: Array<{ periodo: string; retenciones: number; fuente: 'presentado' | 'calculado'; meses?: string[] }>;
    total: number;
    coincide: boolean;
    /**
     * Retencion de abonos de profesionales que no cupo en su 111 (como mucho
     * hasta cero, decision P1): los 111 la llevan de mas frente al 190, que
     * netea el año. Ya descontada al decidir `coincide`.
     */
    excesoAbonos?: number;
  };
  /**
   * El 190 repartido por trimestres de pago, con la misma fuente que sus
   * totales (sin el resumen antiguo): es el desglose que enseñan las pantallas.
   */
  desglose: Array<{ periodo: string; trabajo: Casillas111Trabajo; actividades: RetencionesActividades }>;
  avisos: string[];
}

/** Casillas 03 + 06 + 09 (retenciones e ingresos a cuenta) de un 111 guardado, o null si no tiene ese formato. */
export function retenciones111Guardadas(casillas: unknown): number | null {
  if (!casillas || typeof casillas !== 'object') return null;
  const c = casillas as Record<string, unknown>;
  const v = (k: string) => aCentimos(Number(c[k] ?? 0) || 0);
  if ('03_retenciones_trabajo' in c) return euros(v('03_retenciones_trabajo') + v('06_ingresos_a_cuenta') + v('09_retenciones_actividades'));
  if ('28_total_retenciones' in c) return euros(v('28_total_retenciones'));
  return null;
}

/** Codigos de provincia del 190 (los dos primeros digitos del codigo postal, salvo La Palma = 53). */
const PROVINCIAS: Record<string, string> = {
  alava: '01', araba: '01', albacete: '02', alicante: '03', alacant: '03', almeria: '04', avila: '05', badajoz: '06',
  'illes balears': '07', baleares: '07', 'islas baleares': '07', barcelona: '08', burgos: '09', caceres: '10', cadiz: '11',
  castellon: '12', castello: '12', 'ciudad real': '13', cordoba: '14', 'a coruna': '15', coruna: '15', 'la coruna': '15',
  cuenca: '16', girona: '17', gerona: '17', granada: '18', guadalajara: '19', guipuzcoa: '20', gipuzkoa: '20', huelva: '21',
  huesca: '22', jaen: '23', leon: '24', lleida: '25', lerida: '25', 'la rioja': '26', rioja: '26', lugo: '27', madrid: '28',
  malaga: '29', murcia: '30', navarra: '31', ourense: '32', orense: '32', asturias: '33', palencia: '34', 'las palmas': '35',
  palmas: '35', pontevedra: '36', salamanca: '37', 'santa cruz de tenerife': '38', tenerife: '38', cantabria: '39',
  segovia: '40', sevilla: '41', soria: '42', tarragona: '43', teruel: '44', toledo: '45', valencia: '46', valladolid: '47',
  vizcaya: '48', bizkaia: '48', zamora: '49', zaragoza: '50', ceuta: '51', melilla: '52',
};

const sinTildes = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '');

/** Provincia (dos digitos) de un tercero: por su codigo postal o por el nombre de la provincia. */
export function codigoProvincia(cp: string | null | undefined, provincia: string | null | undefined): string | null {
  const c = String(cp ?? '').replace(/\D/g, '');
  // La isla de La Palma (codigos postales 387xx) tiene su propio codigo en el 190: 53.
  if (c.length === 5 && c.startsWith('387')) return '53';
  if (c.length === 5 && Number(c.slice(0, 2)) >= 1 && Number(c.slice(0, 2)) <= 52) return c.slice(0, 2);
  const p = String(provincia ?? '').trim();
  if (/^(0[1-9]|[1-4]\d|5[0-3])$/.test(p)) return p;
  // "Alicante/Alacant", "Valencia/València"...: vale cualquiera de los dos nombres.
  for (const parte of p.split('/')) {
    const nombre = sinTildes(parte.toLowerCase()).replace(/[^a-z ]/g, ' ').replace(/\s+/g, ' ').trim();
    if (PROVINCIAS[nombre]) return PROVINCIAS[nombre];
  }
  return null;
}

/** Contrato o relacion del 190 (clave A) segun el tipo de contrato del trabajador. */
export function contrato190(tipoContrato: string | null | undefined): number {
  // 2 = contrato de duracion inferior al ano: se supone en los temporales (revisalo si dura mas).
  return tipoContrato === 'TEMPORAL' ? 2 : 1;
}

interface EmpleadoFiscal {
  id: string;
  nif: string;
  nombre: string;
  apellidos: string;
  provincia: string | null;
  anioNacimiento: number | null;
  situacionFamiliar: number | null;
  nifConyuge: string | null;
  discapacidad: number | null;
  /** B8-IMP-03: la discapacidad esta cifrada y no se abre (discapacidad va a null). */
  discapacidadIlegible?: boolean;
  movilidadGeografica: boolean | null;
  tipoContrato: string;
  clave190: string;
  subclave190: string | null;
}

/** Registros del 190 de los trabajadores a partir de sus nominas del ano (puro). */
export function perceptoresDeNominas(ejercicio: number, nominas: Array<NominaFiscal>, empleados: Map<string, EmpleadoFiscal>): Perceptor190[] {
  const c = (v: number) => aCentimos(Number(v) || 0);
  type Acum = { e: EmpleadoFiscal; devengo: number | null; din: number; irpf: number; esp: number; iac: number; iacRep: number; ss: number; dietas: number; indExenta: number; docs: number };
  const grupos = new Map<string, Acum>();
  for (const n of nominas) {
    const e = empleados.get(n.empleadoId);
    if (!e) continue;
    const devengoAnual = n.ejercicioDevengo ?? n.ejercicio;
    const devengo = devengoAnual < ejercicio ? devengoAnual : null;
    // Un reintegro de lo cobrado de mas en un ejercicio anterior va en su propio
    // registro, con signo N (no se compensa con lo cobrado ese año).
    const reintegro = devengo !== null && c(n.brutoDinerario) + c(n.indemnizacionSujeta) < 0;
    const k = `${e.id}|${devengo ?? ''}|${reintegro ? 'R' : ''}`;
    const g = grupos.get(k) ?? { e, devengo, din: 0, irpf: 0, esp: 0, iac: 0, iacRep: 0, ss: 0, dietas: 0, indExenta: 0, docs: 0 };
    g.din += c(n.brutoDinerario) + c(n.indemnizacionSujeta);
    g.irpf += c(n.irpf);
    g.esp += c(n.especieValoracion);
    g.iac += c(n.ingresoACuenta);
    g.iacRep += n.ingresoACuentaRepercutido ? c(n.ingresoACuenta) : 0;
    g.ss += c(n.ssTrabajador);
    g.dietas += c(n.dietasExentas);
    g.indExenta += c(n.indemnizacionExenta);
    g.docs++;
    grupos.set(k, g);
  }
  const out: Perceptor190[] = [];
  for (const g of grupos.values()) {
    const e = g.e;
    const nombre = [e.apellidos, e.nombre].filter((s) => s?.trim()).join(' ').trim();
    const base = {
      nif: e.nif,
      nombre,
      provincia: e.provincia,
      ejercicioDevengo: g.devengo,
      origen: 'nomina' as const,
      empleadoId: e.id,
      documentos: g.docs,
    };
    const faltaProvincia = e.provincia ? [] : ['provincia'];
    if (g.din || g.irpf || g.esp || g.iac) {
      const faltan = [...faltaProvincia];
      if (!e.anioNacimiento) faltan.push('año de nacimiento');
      if (e.situacionFamiliar === 2 && !e.nifConyuge) faltan.push('NIF del cónyuge (situación familiar 2)');
      // B8-IMP-03: sin poder leerla no se declara 0 por defecto; el fichero se niega (erroresFichero190).
      const clave = e.clave190 || 'A';
      // R1: la marca solo si el registro lleva datos personales (el aviso del modelo cuenta los marcados).
      if (e.discapacidadIlegible && conDatosPersonales({ clave, subclave: clave === 'A' ? null : e.subclave190 })) faltan.push(FALTA_DISCAPACIDAD_ILEGIBLE_190);
      out.push({
        ...base,
        clave,
        subclave: clave === 'A' ? null : e.subclave190,
        percepcionIntegra: euros(g.din),
        retenciones: euros(g.irpf),
        valoracionEspecie: euros(g.esp),
        ingresosACuentaEfectuados: euros(g.iac),
        ingresosACuentaRepercutidos: euros(g.iacRep),
        gastosDeducibles: euros(g.ss),
        anioNacimiento: e.anioNacimiento,
        situacionFamiliar: e.situacionFamiliar ?? 3,
        nifConyuge: e.situacionFamiliar === 2 ? e.nifConyuge : null,
        discapacidad: e.discapacidadIlegible ? null : (e.discapacidad ?? 0),
        contrato: clave === 'A' ? contrato190(e.tipoContrato) : null,
        movilidadGeografica: e.movilidadGeografica === true,
        faltan,
      });
    }
    // Rentas exentas: clave L. 01 dietas y gastos de viaje exceptuados; 05 indemnizacion por despido exenta.
    const exenta = (subclave: string, centimos: number) => {
      if (!centimos) return;
      out.push({
        ...base,
        clave: 'L',
        subclave,
        percepcionIntegra: euros(centimos),
        retenciones: 0,
        valoracionEspecie: 0,
        ingresosACuentaEfectuados: 0,
        ingresosACuentaRepercutidos: 0,
        gastosDeducibles: 0,
        anioNacimiento: null,
        situacionFamiliar: null,
        nifConyuge: null,
        discapacidad: null,
        contrato: null,
        movilidadGeografica: false,
        faltan: [...faltaProvincia],
      });
    };
    exenta('01', g.dietas);
    exenta('05', g.indExenta);
  }
  return out;
}

/**
 * Subclave G de una factura segun su tipo de retencion (DISENOS_LOGICOS_190_2025,
 * subclaves de la clave G): 01 el tipo general del art. 95.1 RIRPF (15 %); 02 el
 * especifico de recaudadores municipales, mediadores de seguros con auxiliares
 * externos y delegados de Loterias (7 %); 03 el reducido de quien inicia la
 * actividad (7 %). La factura no dice si un 7 % es el de la 02 o el de la 03:
 * se toma la 03 (la habitual en una pyme) y se avisa (avisosPerceptoresG).
 * Cualquier otro tipo va a la 01, tambien con aviso.
 */
export function subclaveG(tipoRetencion: unknown): string {
  return Number(tipoRetencion) === 7 ? '03' : '01';
}

/**
 * Quien puede ser perceptor de la clave G: el diseño de 2025 (NIF del perceptor,
 * posiciones 18-26) solo prevé personas fisicas y «entidad en régimen de
 * atribución de rentas (comunidad de bienes, sociedad civil, herencia yacente,
 * etc.)»; y el 190 recoge a contribuyentes del IRPF (pagina 9: «En ningún caso
 * se incluirán [...] personas o entidades [...] que no sean contribuyentes del
 * IRPF»). Por la letra del NIF: DNI (cifra), NIE (X, Y, Z) y K, L, M son
 * personas fisicas; E (comunidades de bienes y herencias yacentes) y J
 * (sociedades civiles), entidades en atribucion de rentas; el resto (A, B, C,
 * D, F, G, N, P, Q, R, S, U, V, W) son personas juridicas u otras entidades.
 */
export function tipoPerceptorG(nif: string): 'fisica' | 'atribucion' | 'juridica' | 'desconocido' {
  const n = normalizarNif(nif);
  if (/^[0-9KLMXYZ]/.test(n)) return 'fisica';
  if (/^[EJ]/.test(n)) return 'atribucion';
  if (/^[A-DFGHNP-SUVW]/.test(n)) return 'juridica';
  return 'desconocido';
}

/**
 * Registros G que van al 190 (sin personas juridicas) y los avisos: que
 * proveedores se han quitado y que subclaves son una suposicion.
 */
export function revisarPerceptoresG(
  perceptores: Perceptor190[],
  facturas: Array<{ supplierId: string; tipoRetencion: number }>,
): { perceptores: Perceptor190[]; avisos: string[] } {
  const avisos: string[] = [];
  const fuera = perceptores.filter((p) => p.clave === 'G' && tipoPerceptorG(p.nif) === 'juridica');
  const dentro = perceptores.filter((p) => !fuera.includes(p));
  if (fuera.length) {
    const nombres = [...new Map(fuera.map((p) => [p.nif, `${p.nombre} (${p.nif})`])).values()];
    avisos.push(
      `Se han quitado del 190 ${nombres.length === 1 ? 'este proveedor' : `estos ${nombres.length} proveedores`} con NIF de sociedad: ${nombres.join(', ')}. ` +
        'En la clave G solo van personas físicas y entidades en atribución de rentas (comunidades de bienes, sociedades civiles, herencias yacentes). ' +
        'Si les retuviste IRPF por error, corrige esas facturas (sus retenciones siguen en el 111 y el cuadre no coincidirá); si el NIF está mal, corrígelo en la ficha del proveedor.',
    );
  }
  const proveedoresG = new Set(dentro.filter((p) => p.clave === 'G').map((p) => p.proveedorId));
  const tipos = new Set(facturas.filter((f) => proveedoresG.has(f.supplierId)).map((f) => Number(f.tipoRetencion)));
  if (tipos.has(7)) {
    avisos.push(
      'Las facturas de profesionales al 7 % van con la subclave G.03 (inicio de actividad). Si el 7 % es por ser recaudador municipal, mediador de seguros o delegado de Loterías, la subclave es la G.02: cámbiala en el formulario de la sede antes de presentar.',
    );
  }
  const otros = [...tipos].filter((t) => t !== 15 && t !== 7).sort((a, b) => a - b);
  if (otros.length) {
    avisos.push(
      `Hay facturas de profesionales con retención del ${otros.map((t) => `${t.toLocaleString('es-ES')} %`).join(', ')}, que no es el 15 % general: van con la subclave G.01. ` +
        'Revisa el tipo de esas facturas o la subclave (G.04 a G.08 para propiedad intelectual, derechos de autor o de imagen) en la sede.',
    );
  }
  return { perceptores: dentro, avisos };
}

/** Registros G (profesionales) a partir de sus facturas con retencion (puro). */
export function perceptoresProfesionales(
  facturas: Array<{ supplierId: string; baseTotal: number; retencionTotal: number; tipoRetencion: number; supplier: { nifCif: string; nombreFiscal: string; cp: string | null; provincia: string | null } }>,
): Perceptor190[] {
  const grupos = new Map<string, Perceptor190 & { _base: number; _ret: number }>();
  for (const f of facturas) {
    const subclave = subclaveG(f.tipoRetencion);
    const k = `${f.supplierId}|${subclave}`;
    let g = grupos.get(k);
    if (!g) {
      const provincia = codigoProvincia(f.supplier.cp, f.supplier.provincia);
      g = {
        clave: 'G',
        subclave,
        nif: normalizarNif(f.supplier.nifCif),
        nombre: f.supplier.nombreFiscal,
        provincia,
        percepcionIntegra: 0,
        retenciones: 0,
        valoracionEspecie: 0,
        ingresosACuentaEfectuados: 0,
        ingresosACuentaRepercutidos: 0,
        ejercicioDevengo: null,
        gastosDeducibles: 0,
        anioNacimiento: null,
        situacionFamiliar: null,
        nifConyuge: null,
        discapacidad: null,
        contrato: null,
        movilidadGeografica: false,
        origen: 'profesional',
        proveedorId: f.supplierId,
        documentos: 0,
        faltan: provincia ? [] : ['provincia (código postal del proveedor)'],
        _base: 0,
        _ret: 0,
      };
      grupos.set(k, g);
    }
    g._base += aCentimos(Number(f.baseTotal));
    g._ret += aCentimos(Number(f.retencionTotal));
    g.documentos++;
  }
  // Un registro a cero no se declara (no es un perceptor).
  return [...grupos.values()]
    .filter((g) => g._base !== 0 || g._ret !== 0)
    .map(({ _base, _ret, ...p }) => ({ ...p, percepcionIntegra: euros(_base), retenciones: euros(_ret) }));
}

/**
 * Modelo 190 de un ejercicio: un registro por perceptor y clave (A trabajo, L
 * rentas exentas de los trabajadores, G profesionales), con los totales del
 * registro de declarante y el cuadre con los cuatro 111 del ano.
 */
/** Marca de un perceptor del 190 con el año en negativo (abonos que superan lo facturado). */
const FALTA_NEGATIVO_190 = 'importes del año en negativo (sus abonos superan lo facturado)';

export async function calcularModelo190(companyId: string, ejercicio: number): Promise<Modelo190> {
  const anio = periodoFiscal(ejercicio, '0A');
  const avisos: string[] = [];

  const nominas = await nominasPagadasEntre(companyId, anio.fechaInicio, anio.fechaFin, avisos);
  const ids = [...new Set(nominas.map((n) => n.empleadoId))];
  const fichas = ids.length && tablaLista('empleado') ? await prisma.empleado.findMany({ where: { companyId, id: { in: ids } } }) : [];
  // SEG-06: la discapacidad va cifrada en reposo (o en claro si es anterior).
  // B8-IMP-03: el 190 no usa el NAF (no se descifra), y una discapacidad que no
  // se abre no tumba el modelo: el perceptor sale marcado. Nada del valor cifrado
  // ni del error de descifrado sale de aqui.
  const empleados = new Map<string, EmpleadoFiscal>();
  for (const e of fichas) {
    let discapacidad: number | null = null;
    let discapacidadIlegible = false;
    try {
      discapacidad = leerDiscapacidad(e);
    } catch {
      discapacidadIlegible = true;
    }
    empleados.set(e.id, {
      id: e.id,
      nif: e.nif,
      nombre: e.nombre,
      apellidos: e.apellidos,
      provincia: e.provincia,
      anioNacimiento: e.anioNacimiento,
      situacionFamiliar: e.situacionFamiliar,
      nifConyuge: e.nifConyuge,
      discapacidad,
      discapacidadIlegible,
      movilidadGeografica: e.movilidadGeografica,
      tipoContrato: e.tipoContrato,
      clave190: e.clave190,
      subclave190: e.subclave190,
    });
  }
  const borradores = nominas.filter((n) => n.estado === 'BORRADOR').length;
  if (borradores) avisos.push(`${borradores} nómina(s) pagadas en ${ejercicio} siguen en borrador: entran en el 190, pero contabilízalas antes de presentarlo.`);
  const atrasosSinAnio = nominas.filter((n) => n.tipo === 'ATRASOS' && n.ejercicioDevengo === null).length;
  if (atrasosSinAnio) {
    avisos.push(
      `${atrasosSinAnio} nómina(s) de atrasos no indican el ejercicio de devengo: el 190 las declara como rentas de ${ejercicio}. Si son de un año anterior, indícalo en la nómina (van en un registro aparte con ese ejercicio).`,
    );
  }

  // Clave G: solo profesionales (los alquileres van al 115 y al resumen anual del 115).
  const { filas: facturas, avisos: avisosAnuladas } = await retencionesProfesionalesEntre(companyId, anio.fechaInicio, anio.fechaFin);
  avisos.push(...avisosAnuladas);

  // Clave G: solo personas fisicas y entidades en atribucion de rentas (las sociedades, fuera, con aviso).
  // Sin los abonos que no cuentan en el año (los de una factura de un ejercicio anterior, o lo que no cabe en su perceptor).
  const conImporte = facturas.filter((f) => aCentimos(Number(f.baseTotal)) !== 0 || aCentimos(Number(f.retencionTotal)) !== 0);
  const g = revisarPerceptoresG(perceptoresProfesionales(conImporte as never), conImporte);
  avisos.push(...g.avisos);
  // Abonos que superan lo facturado en el año: un perceptor no se declara en negativo.
  for (const p of g.perceptores) {
    if (p.percepcionIntegra < 0 || p.retenciones < 0) {
      p.faltan.push(FALTA_NEGATIVO_190);
      avisos.push(
        `${p.nombre} sale con importes negativos en ${ejercicio} (sus abonos superan lo facturado): no se puede declarar así en el 190. Revisa sus facturas y abonos del año o consúltalo con tu asesor.`,
      );
    }
  }
  const perceptores = [
    ...perceptoresDeNominas(ejercicio, nominas, empleados),
    ...g.perceptores,
  ].sort((a, b) => a.clave.localeCompare(b.clave) || a.nombre.localeCompare(b.nombre, 'es') || (a.subclave ?? '').localeCompare(b.subclave ?? ''));

  if (tablaLista('nominaResumen')) {
    const antiguos = await prisma.nominaResumen.count({ where: { companyId, ejercicio } });
    if (antiguos) {
      avisos.push(`Hay meses de ${ejercicio} registrados solo con el resumen antiguo de nóminas (totales sin trabajadores): no entran en el 190. Importa esas nóminas por trabajador.`);
    }
  }
  // B8-IMP-03: sin nombres (este aviso tambien sale en el modulo Impuestos).
  const ilegibles = new Set(perceptores.filter((p) => p.faltan.includes(FALTA_DISCAPACIDAD_ILEGIBLE_190)).map((p) => p.empleadoId)).size;
  if (ilegibles) {
    avisos.push(
      `La discapacidad de ${ilegibles} trabajador(es) está guardada protegida y no se puede leer ahora: el fichero del 190 no se puede generar hasta que se resuelva. Avisa a quien administra la aplicación.`,
    );
  }
  // Los importes en negativo y el dato protegido ilegible ya tienen su aviso: aqui solo los datos que se completan en una ficha.
  const deFicha = (x: string) => x !== FALTA_NEGATIVO_190 && x !== FALTA_DISCAPACIDAD_ILEGIBLE_190;
  const sinDatos = perceptores.filter((p) => p.faltan.some(deFicha));
  if (sinDatos.length) {
    // Sin nombres: este aviso tambien sale en el modulo Impuestos (impuestos:read).
    const deTrabajadores = sinDatos.some((p) => p.origen === 'nomina');
    const deProveedores = sinDatos.some((p) => p.origen === 'profesional');
    const donde = [deTrabajadores ? 'la ficha de cada trabajador en Nóminas > Empleados' : '', deProveedores ? 'el código postal del proveedor' : ''].filter(Boolean).join(' y ');
    const faltan = [...new Set(sinDatos.flatMap((p) => p.faltan.filter(deFicha)))];
    avisos.push(`A ${sinDatos.length} registro(s) les faltan datos para el fichero (${faltan.join(', ')}): complétalos en ${donde}.`);
  }

  // Lo que el fichero aun no recoge (van a cero): se avisa para revisarlo en la sede.
  if (perceptores.some((p) => p.clave === 'A')) {
    avisos.push(
      'La ficha del trabajador aún no guarda los descendientes y ascendientes del modelo 145 ni la prestación de incapacidad temporal por pago delegado: el fichero los declara a cero. Revísalos en el formulario de la sede antes de presentar.',
    );
  }
  if (nominas.some((n) => aCentimos(Number(n.indemnizacionSujeta) || 0) > 0)) {
    avisos.push('Hay indemnizaciones sujetas: si llevan la reducción del 30 % por renta irregular, indica su importe en "Reducciones aplicables" del formulario de la sede (el fichero lo deja a cero).');
  }
  if (perceptores.some((p) => p.clave === 'E')) {
    avisos.push('Hay perceptores con clave E (consejeros): el fichero no admite la tributación en proporción al volumen de operaciones con las diputaciones forales (todo se declara al Estado).');
  }

  const c = (v: number) => aCentimos(v);
  // Los mismos totales que el registro de tipo 1 del fichero.
  const t = totales190(perceptores);
  const totales = {
    registros: t.registros,
    perceptores: new Set(perceptores.map((p) => p.nif)).size,
    percepciones: t.percepciones,
    retenciones: t.retenciones,
  };

  // El 190 por trimestres de pago (misma fuente que los totales: sin el resumen antiguo).
  const desglose: Modelo190['desglose'] = [];
  for (const t of ['1T', '2T', '3T', '4T']) {
    const p = periodoFiscal(ejercicio, t);
    const delTrimestre = nominas.filter((n) => n.fechaPago >= p.fechaInicio && n.fechaPago <= p.fechaFin);
    desglose.push({ periodo: t, trabajo: agregarTrabajo111(delTrimestre).casillas, actividades: await retencionesActividades(companyId, p) });
  }

  // Cuadre con los 111: lo PRESENTADO manda (si se recalculara, siempre coincidiria
  // y no avisaria nunca); de lo que no esta presentado, el calculo. Quien presenta
  // el 111 cada mes (gran empresa) tiene presentados los meses, no el trimestre:
  // en ese trimestre cuenta la suma de sus meses (los presentados, con lo
  // presentado; los que falten, calculados).
  const MESES_111 = ['01', '02', '03', '04', '05', '06', '07', '08', '09', '10', '11', '12'];
  const guardados = tablaLista('modeloImpuesto')
    ? await prisma.modeloImpuesto.findMany({ where: { companyId, codigo: '111', ejercicio, periodo: { in: ['1T', '2T', '3T', '4T', ...MESES_111] }, estado: 'presentado' } })
    : [];
  const presentadoDe = (periodo: string) => retenciones111Guardadas(guardados.find((g) => g.periodo === periodo)?.casillas);
  const calculadoEn = async (periodo: string, trabajo?: Casillas111Trabajo, actividades?: RetencionesActividades): Promise<number> => {
    const p = periodoFiscal(ejercicio, periodo);
    const tr = trabajo ?? agregarTrabajo111(nominas.filter((n) => n.fechaPago >= p.fechaInicio && n.fechaPago <= p.fechaFin)).casillas;
    const ac = actividades ?? (await retencionesActividades(companyId, p));
    return c(tr.retencionesDinerarias) + c(tr.ingresosACuenta) + c(ac.retenciones);
  };
  const trimestres: Modelo190['cuadre111']['trimestres'] = [];
  for (const d of desglose) {
    const presentado = presentadoDe(d.periodo);
    if (presentado !== null) {
      trimestres.push({ periodo: d.periodo, retenciones: presentado, fuente: 'presentado' });
      continue;
    }
    const n = Number(d.periodo[0]);
    const meses = MESES_111.slice((n - 1) * 3, n * 3);
    const mesesPresentados = meses.filter((m) => presentadoDe(m) !== null);
    if (!mesesPresentados.length) {
      trimestres.push({ periodo: d.periodo, retenciones: euros(await calculadoEn(d.periodo, d.trabajo, d.actividades)), fuente: 'calculado' });
      continue;
    }
    let centimos = 0;
    for (const m of meses) {
      const delMes = presentadoDe(m);
      centimos += delMes !== null ? c(delMes) : await calculadoEn(m);
    }
    trimestres.push({ periodo: d.periodo, retenciones: euros(centimos), fuente: 'presentado', meses: mesesPresentados });
  }
  const total = euros(trimestres.reduce((a, t) => a + c(t.retenciones), 0));
  // Lo que no cupo de los abonos en la casilla de cada 111: el 190 lo netea en el año y los 111 lo llevan de mas.
  // (Lo que no cabe en su perceptor no cuenta ni en el 111 ni en el 190.)
  const conExceso = desglose.filter((d) => c(d.actividades.excesoTope ?? 0) > 0);
  const exceso = conExceso.reduce((a, d) => a + c(d.actividades.excesoTope ?? 0), 0);
  const coincide = c(total) === c(totales.retenciones) + exceso;
  if (exceso > 0) {
    avisos.push(
      `Los 111 llevan ${fmt(euros(exceso))} de retención más que el 190: son abonos de profesionales que no cupieron en el 111 del ${conExceso.map((d) => d.periodo).join(', ')}. ` +
        'El 190 ya los descuenta. Para recuperar esa retención, pide la rectificación del 111 en que se declaró la factura que rectifican (art. 120.3 LGT).',
    );
  }
  if (!coincide) {
    const presentados = trimestres.filter((t) => t.fuente === 'presentado').map((t) => (t.meses ? `${t.periodo} (meses ${t.meses.join(', ')})` : t.periodo));
    avisos.push(
      `Las retenciones del 190 (${fmt(totales.retenciones)}) no coinciden con la suma de los 111 del año (${fmt(total)}` +
        `${presentados.length ? `; ${presentados.join(', ')} con lo presentado` : ''}${exceso > 0 ? `; ya descontados ${fmt(euros(exceso))} de abonos que no cupieron` : ''}). Revisa las nóminas o los 111 presentados antes de presentar el 190.`,
    );
  }
  return { ejercicio, perceptores, totales, cuadre111: { trimestres, total, coincide, ...(exceso > 0 ? { excesoAbonos: euros(exceso) } : {}) }, desglose, avisos };
}
