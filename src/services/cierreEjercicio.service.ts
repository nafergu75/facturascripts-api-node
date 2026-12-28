/**
 * Cierre del ejercicio y traspaso de saldos al siguiente, todo en la BD propia
 * (ya no depende de FacturaScripts):
 *  1. REGULARIZACION (31/12): salda gastos (6) e ingresos (7) contra la 129.
 *  2. CIERRE (31/12): salda las cuentas de balance (1-5) y la 129.
 *  3. APERTURA (1/1 del siguiente): reabre esos saldos. Se crea siempre, y con
 *     ella el ejercicio siguiente si no existia.
 * El ejercicio queda CLOSED. No se puede cerrar dos veces: para rehacerlo hay
 * que deshacer el cierre, y solo se puede mientras el ejercicio siguiente no
 * tenga mas asientos que la apertura.
 */
import { Prisma } from '@prisma/client';
import { prisma } from '../config/database';
import { obtenerAsientosHastaFinDe, saldosDelEjercicio, tipoAsiento, AsientoSimple } from './contabilidadDatos.service';
import { listarPeriodos, cambiarEstadoPeriodo, ENLACE_ARRANQUE, llevanzaExterna } from './periodos.service';
import { obtenerCierreConfig } from './cierreConfig.service';
import { calcularCuadreBancos } from './cuadreBancos.service';
import { legalConfigService } from './legalConfig.service';
import { calcularPlazos, TipoLibro } from '../domain/registroMercantil.model';
import { badRequest, conflict } from '../utils/http-errors';
import { aCentimos } from '../utils/money';
import { hoyEspana } from '../utils/fechas';
import { anularAsientos, grabarAsientos, OPCIONES_TX, rangoEjercicio, type AsientoNuevo, type Tx } from './puestaEnMarcha/asientosEnBloque';
import { analizarCuentas } from './puestaEnMarcha/planCuentas';
import { asegurarEjercicio, cuentaResultado } from './puestaEnMarcha/puestaEnMarcha.service';
import { FILTRO_ASIENTOS_APERTURA, FILTRO_ASIENTOS_CIERRE } from '../domain/asientosCierre';
import { ENLACE_CONFIG_EJERCICIOS, mensajeCerradoSinAsientos, reaperturaDelAnio } from './fiscalYears.service';
import { avisosLiquidaciones } from './liquidaciones/avisosCierre';
import { listaNumeros, ventasEmitidasSinAsiento } from './ventasSinAsiento.service';
import { rehacerPdfCuentas } from './annualAccountsService';
import { logger } from '../config/logger';
import { registrarAuditoriaEnTransaccion } from './auditoria.service';
import { amortizacionesSueltas } from './asientosManuales.service';
import { fundirFilas, type LectorContable } from './nominas/lecturaAgrupada';

const round2 = (n: number): number => Math.round((n + Number.EPSILON) * 100) / 100;

export interface LineaCierre {
  cuenta: string;
  nombre: string;
  debe: number;
  haber: number;
}

export interface AsientoCierrePrevisto {
  tipo: 'REGULARIZACION' | 'CIERRE' | 'APERTURA';
  fecha: string;
  concepto: string;
  lineas: LineaCierre[];
  debe: number;
  haber: number;
}

export interface CalculoCierre {
  ingresos: number;
  gastos: number;
  resultado: number;
  /** Resultado de años anteriores que nunca se regularizo (va a 120/121). */
  resultadoAnteriores: number;
  cuentaResultado: string;
  regularizacion: LineaCierre[];
  cierre: LineaCierre[];
  apertura: LineaCierre[];
}

/** Lineas a partir de saldos deudores por cuenta (agrupadas, sin ceros, ordenadas). */
function lineasDesdeSaldos(saldos: Map<string, number>): LineaCierre[] {
  return [...saldos.entries()]
    .map(([cuenta, s]) => [cuenta, round2(s)] as const)
    .filter(([, s]) => aCentimos(s) !== 0)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([cuenta, s]) => ({ cuenta, nombre: '', debe: s > 0 ? s : 0, haber: s < 0 ? round2(-s) : 0 }));
}

const sumar = (m: Map<string, number>, k: string, v: number) => m.set(k, round2((m.get(k) ?? 0) + v));

/**
 * Calculo puro de los tres asientos a partir de los asientos POSTED hasta el
 * fin del ejercicio (sin regularizaciones ni cierres anteriores del mismo).
 */
export function calcularAsientosCierre(asientos: AsientoSimple[], ejercicio: number): CalculoCierre {
  const { balance, pyg, resultadoAnteriores } = saldosDelEjercicio(asientos, ejercicio);
  const c129 = cuentaResultado([...balance.keys(), ...pyg.keys()]);
  const largo = c129.length;

  // 1. Regularizacion: cada 6/7 a cero contra la 129.
  const reg = new Map<string, number>();
  let ingresos = 0;
  let gastos = 0;
  for (const [cuenta, saldoDeudor] of pyg) {
    if (aCentimos(saldoDeudor) === 0) continue;
    if (cuenta.startsWith('7')) ingresos = round2(ingresos - saldoDeudor);
    else gastos = round2(gastos + saldoDeudor);
    sumar(reg, cuenta, -saldoDeudor);
  }
  const resultado = round2(ingresos - gastos);
  // Beneficio: la 129 queda acreedora (haber); perdida: deudora.
  if (reg.size) sumar(reg, c129, -resultado);

  // 2. Cierre: cada cuenta de balance a cero, mas la 129 con el resultado.
  const despues = new Map<string, number>();
  for (const [cuenta, s] of balance) sumar(despues, cuenta, s);
  if (aCentimos(resultado) !== 0) sumar(despues, c129, -resultado);
  if (aCentimos(resultadoAnteriores) !== 0) {
    // Gastos/ingresos de años anteriores que nunca se regularizaron: van a
    // remanente (120) o a resultados negativos de ejercicios anteriores (121).
    const cuenta = (resultadoAnteriores > 0 ? '120' : '121').padEnd(Math.max(3, largo), '0');
    sumar(despues, cuenta, -resultadoAnteriores);
  }
  const cierreSaldos = new Map<string, number>();
  for (const [cuenta, s] of despues) cierreSaldos.set(cuenta, -s);

  return {
    ingresos,
    gastos,
    resultado,
    resultadoAnteriores,
    cuentaResultado: c129,
    regularizacion: lineasDesdeSaldos(reg),
    cierre: lineasDesdeSaldos(cierreSaldos),
    apertura: lineasDesdeSaldos(despues),
  };
}

const totales = (l: LineaCierre[]) => ({
  debe: round2(l.reduce((s, x) => s + x.debe, 0)),
  haber: round2(l.reduce((s, x) => s + x.haber, 0)),
});

export interface VistaCierre {
  ejercicio: number;
  estado: 'ABIERTO' | 'CERRADO';
  ingresos: number;
  gastos: number;
  resultado: number;
  resultadoAnteriores: number;
  periodosAbiertos: number;
  bancos: { exigido: boolean; cuadra: boolean; descuadradas: number };
  /** Asientos en borrador con fecha del ejercicio: impiden cerrar. efectoResultado = lo que cambiaria el resultado si se aprobaran todos. */
  borradores: { total: number; efectoResultado: number; enlace: string };
  /** Ventas emitidas en el ejercicio sin asiento (CAL-02): impiden cerrar. importe = suma de sus totales. */
  ventasSinAsiento: { total: number; importe: number; enlace: string };
  asientos: AsientoCierrePrevisto[];
  cierreExistente: Array<{ id: string; numero: string; tipo: string; fecha: string }>;
  siguiente: { ejercicio: number; existe: boolean; apertura: { id: string; numero: string } | null; otrosAsientos: number; cerrado: boolean };
  avisos: string[];
  /**
   * D10: los avisos de `avisos` que hay que confirmar expresamente para cerrar («lo sé, cierro
   * igualmente»): año sin terminar, Impuesto sobre Sociedades sin apuntar, IVA sin liquidar y la
   * 129 con el resultado del año anterior. Vacía si no hay ninguno o si ya está cerrado.
   */
  avisosAConfirmar: string[];
  motivosBloqueo: string[];
  puedeCerrar: boolean;
  puedeDeshacer: boolean;
  motivoNoDeshacer: string | null;
  /** Pantalla donde se arregla lo que impide deshacer (p. ej. reabrir un cerrado sin asientos). */
  enlaceNoDeshacer: string | null;
}

/**
 * Facturas de venta en otra moneda que la de cuenta, emitidas hasta el 31/12 y
 * sin cobrar del todo. La NRV 11.ª del PGC (13.ª en PYMES) pide valorar esos
 * saldos al tipo de cierre; la app todavia no hace ese ajuste: solo se avisa.
 */
async function facturasEnDivisaPendientes(companyId: string, ejercicio: number): Promise<string[]> {
  const cfg = await prisma.legalConfig.findUnique({ where: { companyId }, select: { monedaCuenta: true } }).catch(() => null);
  const facturas = await prisma.incomeInvoice.findMany({
    where: {
      companyId,
      estadoDocumento: 'FINAL',
      fechaEmision: { lte: `${ejercicio}-12-31` },
      moneda: { not: cfg?.monedaCuenta || 'EUR' },
      estado: { not: 'PAID' },
      totalFactura: { gt: 0 },
    },
    select: { numeroCompleto: true, moneda: true },
    orderBy: { fechaEmision: 'asc' },
  });
  return facturas.map((f) => `${f.numeroCompleto ?? '?'} (${f.moneda})`);
}

async function asientosDeCierre(companyId: string, ejercicio: number) {
  return prisma.journalEntry.findMany({
    where: { companyId, estado: 'POSTED', ...FILTRO_ASIENTOS_CIERRE, fecha: rangoEjercicio(ejercicio) },
    select: { id: true, numeroAsiento: true, origen: true, fecha: true },
    orderBy: { numeroAsiento: 'asc' },
  });
}

const ESTADOS_BORRADOR = ['DRAFT', 'PENDING_REVIEW'];
const ENLACE_MOTOR_CONTABLE = '/dashboard/motor-contable';
const ENLACE_VENTAS = '/dashboard/facturas';
/** Año natural, como rangoEjercicio y el resto del cierre (los ejercicios no naturales quedan fuera). */
const fechasEjercicio = (ejercicio: number) => ({ desde: `${ejercicio}-01-01`, hasta: `${ejercicio}-12-31` });

/** Hasta diez números de asiento y cuántos más hay. */
const listaDiez = (numeros: string[]) => (numeros.length > 10 ? `${numeros.slice(0, 10).join(', ')} y ${numeros.length - 10} más` : numeros.join(', '));

/**
 * Asientos en borrador (DRAFT o PENDING_REVIEW) con fecha del ejercicio: no entran en el cierre y despues ya no se pueden aprobar.
 * sueltos: los de amortización que ningún cálculo en vigor tiene (D13), que no se aprueban y se anulan desde el propio asiento.
 */
async function borradoresDelEjercicio(companyId: string, ejercicio: number): Promise<{ numeros: string[]; sueltos: string[]; efectoResultado: number }> {
  const borradores = await prisma.journalEntry.findMany({
    where: { companyId, estado: { in: ESTADOS_BORRADOR }, fecha: rangoEjercicio(ejercicio) },
    select: { id: true, origen: true, numeroAsiento: true, lineas: { select: { accountCode: true, debe: true, haber: true } } },
    orderBy: [{ fecha: 'asc' }, { numeroAsiento: 'asc' }],
  });
  let centimos = 0;
  for (const b of borradores)
    for (const l of b.lineas)
      if (/^[67]/.test(l.accountCode)) centimos += aCentimos(Number(l.haber)) - aCentimos(Number(l.debe));
  const sueltas = await amortizacionesSueltas(companyId, borradores);
  return {
    numeros: borradores.map((b) => b.numeroAsiento),
    sueltos: borradores.filter((b) => sueltas.has(b.id)).map((b) => b.numeroAsiento),
    efectoResultado: centimos / 100,
  };
}

async function estadoSiguiente(companyId: string, ejercicio: number) {
  const sig = ejercicio + 1;
  const [fy, apertura, otros] = await Promise.all([
    prisma.fiscalYear.findFirst({ where: { companyId, label: String(sig) } }),
    prisma.journalEntry.findFirst({
      where: { companyId, estado: 'POSTED', ...FILTRO_ASIENTOS_APERTURA, fecha: rangoEjercicio(sig) },
      select: { id: true, numeroAsiento: true },
    }),
    prisma.journalEntry.count({ where: { companyId, estado: 'POSTED', NOT: FILTRO_ASIENTOS_APERTURA, fecha: rangoEjercicio(sig) } }),
  ]);
  return {
    ejercicio: sig,
    existe: !!fy,
    fechaInicio: fy?.fechaInicio && fy.fechaInicio.startsWith(String(sig)) ? fy.fechaInicio : `${sig}-01-01`,
    apertura: apertura ? { id: apertura.id, numero: apertura.numeroAsiento } : null,
    otrosAsientos: otros,
    cerrado: fy?.estado === 'CLOSED',
  };
}

/** El ejercicio siguiente esta marcado como cerrado pero sin asientos de cierre. */
async function siguienteCerradoSinAsientos(companyId: string, ejercicio: number): Promise<boolean> {
  return (await asientosDeCierre(companyId, ejercicio + 1)).length === 0;
}

/**
 * Lo que haría el cierre. D22: con un `lector` sin permiso de Nóminas, las 465 y 460 de cada
 * trabajador van en una sola línea. Es opcional y sin él no se funde nada (el propio cierre):
 * la RUTA de la vista previa lo pasa siempre.
 */
export async function previsualizarCierre(
  companyId: string,
  ejercicio: number,
  opciones: { reemplazarApertura?: boolean; lector?: LectorContable } = {},
): Promise<VistaCierre> {
  // El cierre de un año llevado por la gestoria lo hizo ella: entra con la apertura importada del año siguiente.
  if (await llevanzaExterna(companyId, ejercicio)) {
    throw conflict(`El cierre de ${ejercicio} lo hace tu gestoría: en la app su resultado entra con la apertura de ${ejercicio + 1}.`, {
      motivo: 'llevanza_externa',
      enlace: ENLACE_ARRANQUE,
    });
  }
  const [existentes, fy, periodos, config, siguiente] = await Promise.all([
    asientosDeCierre(companyId, ejercicio),
    prisma.fiscalYear.findFirst({ where: { companyId, label: String(ejercicio) } }),
    listarPeriodos(companyId, ejercicio),
    obtenerCierreConfig(companyId),
    estadoSiguiente(companyId, ejercicio),
  ]);
  const cerrado = existentes.length > 0 || fy?.estado === 'CLOSED';
  const avisos: string[] = [];
  const avisosAConfirmar: string[] = [];
  const motivos: string[] = [];

  const periodosAbiertos = periodos.filter((p) => p.estado === 'abierto').length;
  const bancos = { exigido: config.exigirCuadreBancos, cuadra: true, descuadradas: 0 };
  if (config.exigirCuadreBancos && !cerrado) {
    const cuadre = await calcularCuadreBancos(companyId, ejercicio, config.toleranciaCuadre);
    bancos.cuadra = cuadre.todasCuadran;
    bancos.descuadradas = cuadre.cuentas.filter((c) => !c.cuadra).length;
    const sinExtracto = cuadre.cuentas.filter((c) => c.sinExtractoAFecha).length;
    const descuadre = bancos.descuadradas - sinExtracto;
    if (descuadre > 0) motivos.push(`${descuadre} cuenta(s) bancaria(s) no cuadran con el extracto a 31-12-${ejercicio} (la empresa exige el cuadre para cerrar).`);
    if (sinExtracto > 0) motivos.push(`El extracto de ${sinExtracto} cuenta(s) bancaria(s) empieza después del 31-12-${ejercicio}: no se puede comprobar el cuadre (la empresa lo exige para cerrar).`);
  }

  let calculo: CalculoCierre | null = null;
  let borradores = { numeros: [] as string[], sueltos: [] as string[], efectoResultado: 0 };
  let sinAsiento = { total: 0, importe: 0 };
  const asientos: AsientoCierrePrevisto[] = [];
  if (cerrado) {
    motivos.push(`El ejercicio ${ejercicio} ya está cerrado.`);
  } else {
    // El cierre fecha sus asientos a 31-12 y bloquea los meses: si el año no ha acabado (el 31 incluido), se avisa. No bloquea.
    if (hoyEspana() <= `${ejercicio}-12-31`) {
      avisosAConfirmar.push(`El ejercicio ${ejercicio} todavía no ha terminado: si cierras ahora, lo que falte hasta el 31/12 no se podrá apuntar sin deshacer el cierre.`);
    }
    const todos = await obtenerAsientosHastaFinDe(companyId, ejercicio);
    calculo = calcularAsientosCierre(todos, ejercicio);
    // D10: estos (Impuesto sobre Sociedades, IVA y la 129) y el del año sin terminar piden casilla al cerrar.
    avisosAConfirmar.push(...(await avisosLiquidaciones(companyId, ejercicio, saldosDelEjercicio(todos, ejercicio), calculo.resultado)));
    avisos.push(...avisosAConfirmar);
    const codigos = [...new Set([...calculo.regularizacion, ...calculo.cierre].map((l) => l.cuenta))];
    const { nombres } = await analizarCuentas(companyId, codigos.map((codigo) => ({ codigo, nombre: '' })));
    const nombrar = (l: LineaCierre[]) => {
      const lineas = l.map((x) => ({ ...x, nombre: nombres.get(x.cuenta) ?? '' }));
      return opciones.lector?.verNominas === false ? fundirFilas(lineas, { cuenta: 'cuenta', nombre: 'nombre', importes: ['debe', 'haber'] }) : lineas;
    };
    const fin = `${ejercicio}-12-31`;
    if (calculo.regularizacion.length) {
      asientos.push({ tipo: 'REGULARIZACION', fecha: fin, concepto: `Regularización ejercicio ${ejercicio}`, lineas: nombrar(calculo.regularizacion), ...totales(calculo.regularizacion) });
    }
    if (calculo.cierre.length) {
      asientos.push({ tipo: 'CIERRE', fecha: fin, concepto: `Cierre ejercicio ${ejercicio}`, lineas: nombrar(calculo.cierre), ...totales(calculo.cierre) });
      asientos.push({ tipo: 'APERTURA', fecha: siguiente.fechaInicio, concepto: `Apertura ejercicio ${ejercicio + 1}`, lineas: nombrar(calculo.apertura), ...totales(calculo.apertura) });
    }
    if (asientos.length === 0) motivos.push(`El ejercicio ${ejercicio} no tiene saldos que cerrar.`);
    borradores = await borradoresDelEjercicio(companyId, ejercicio);
    if (borradores.numeros.length) {
      const n = borradores.numeros.length;
      const efecto =
        aCentimos(borradores.efectoResultado) !== 0
          ? ` Con ellos el resultado sería ${((aCentimos(calculo.resultado) + aCentimos(borradores.efectoResultado)) / 100).toFixed(2)} € en lugar de ${calculo.resultado.toFixed(2)} €.`
          : '';
      // El de amortización suelto no se aprueba, y anular la amortización de su mes anularía el asiento bueno (RC-01).
      const { sueltos } = borradores;
      const salidaSueltos = !sueltos.length
        ? ''
        : ` De un cálculo de amortización que ya no está en vigor (${listaDiez(sueltos)}): ${
            sueltos.length === 1 ? 'no se puede aprobar; anúlalo con el botón «Anular» del propio asiento.' : 'no se pueden aprobar; anúlalos con el botón «Anular» de cada asiento.'
          }`;
      const salidaResto =
        sueltos.length === n
          ? ''
          : ` ${sueltos.length ? 'Los demás, apruébalos' : 'Apruébalos'} en el Motor contable antes de cerrar; si alguno no debe contar, anúlalo: el asiento manual, desde el propio asiento; el que sale de una factura o de una amortización, anulando esa factura o amortización.`;
      motivos.push(
        `Hay ${n} asiento(s) en borrador con fecha de ${ejercicio} (${listaDiez(borradores.numeros)}): no entran en el cierre y después ya no se podrán aprobar.${efecto}${salidaSueltos}${salidaResto}`,
      );
    }
    // Ventas emitidas sin asiento (CAL-02): cuentan en el IVA, no en el diario, y después del cierre ya no se pueden contabilizar.
    const ventas = await ventasEmitidasSinAsiento(companyId, fechasEjercicio(ejercicio));
    sinAsiento = { total: ventas.total, importe: ventas.importe };
    if (ventas.total) {
      motivos.push(
        `Hay ${ventas.total} factura(s) de venta emitidas en ${ejercicio} sin asiento (${listaNumeros(ventas)}): cuentan en el IVA pero no en la contabilidad, y después del cierre ya no se podrán contabilizar. Contabilízalas desde la ficha de cada factura (apartado «Contabilidad») antes de cerrar.`,
      );
    }
    if (aCentimos(calculo.resultadoAnteriores) !== 0) {
      avisos.push(
        `Hay ${calculo.resultadoAnteriores.toFixed(2)} € de resultados de años anteriores que nunca se regularizaron: se traspasan a la cuenta ${calculo.resultadoAnteriores > 0 ? '120 (Remanente)' : '121 (Resultados negativos de ejercicios anteriores)'}.`,
      );
    }
    if (periodosAbiertos > 0) avisos.push(`${periodosAbiertos} mes(es) del ${ejercicio} siguen abiertos: al cerrar se bloquearán.`);
    const enDivisa = await facturasEnDivisaPendientes(companyId, ejercicio);
    if (enDivisa.length) {
      const lista = enDivisa.length > 10 ? `${enDivisa.slice(0, 10).join(', ')} y ${enDivisa.length - 10} más` : enDivisa.join(', ');
      avisos.push(
        `Hay ${enDivisa.length} factura(s) en otra moneda pendientes de cobro a 31/12/${ejercicio}: ${lista}. El PGC (NRV 11.ª; 13.ª en PYMES) pide valorar esos saldos al tipo de cambio de cierre. La aplicación todavía no hace ese ajuste: si procede, regístralo con un asiento manual (430 contra 768 o 668) y revísalo con tu asesor.`,
      );
    }
    if (siguiente.apertura) {
      const txt = `El ejercicio ${ejercicio + 1} ya tiene un asiento de apertura (${siguiente.apertura.numero}), seguramente importado.`;
      if (opciones.reemplazarApertura) avisos.push(`${txt} Se anulará y se sustituirá por el del cierre.`);
      else motivos.push(`${txt} Marca "Sustituir la apertura existente" o anúlala antes.`);
    }
    if (siguiente.cerrado) {
      motivos.push(
        (await siguienteCerradoSinAsientos(companyId, ejercicio))
          ? `El ejercicio ${ejercicio + 1} está marcado como cerrado sin hacer la regularización ni el cierre. El administrador de la empresa puede reabrirlo en Configuración > Ejercicios y periodos; después cierra primero el ${ejercicio} y luego el ${ejercicio + 1}.`
          : `El ejercicio ${ejercicio + 1} ya está cerrado.`,
      );
    }
  }

  let motivoNoDeshacer: string | null = null;
  let enlaceNoDeshacer: string | null = null;
  if (!cerrado) motivoNoDeshacer = 'El ejercicio no está cerrado.';
  else if (existentes.length === 0) {
    // Lo cerro el boton de Registro Mercantil: aqui no hay nada que deshacer.
    const { puedeReabrir, motivo } = await reaperturaDelAnio(companyId, ejercicio);
    motivoNoDeshacer = mensajeCerradoSinAsientos(ejercicio, motivo);
    if (puedeReabrir) enlaceNoDeshacer = ENLACE_CONFIG_EJERCICIOS;
  } else if (siguiente.cerrado) motivoNoDeshacer = `El ejercicio ${ejercicio + 1} también está cerrado: deshaz antes su cierre.`;
  else if (siguiente.otrosAsientos > 0) {
    motivoNoDeshacer = `El ejercicio ${ejercicio + 1} ya tiene ${siguiente.otrosAsientos} asiento(s) además de la apertura. Para no descuadrarlo, el cierre ya no se puede deshacer automáticamente.`;
  }

  return {
    ejercicio,
    estado: cerrado ? 'CERRADO' : 'ABIERTO',
    ingresos: calculo?.ingresos ?? 0,
    gastos: calculo?.gastos ?? 0,
    resultado: calculo?.resultado ?? 0,
    resultadoAnteriores: calculo?.resultadoAnteriores ?? 0,
    periodosAbiertos,
    bancos,
    borradores: { total: borradores.numeros.length, efectoResultado: borradores.efectoResultado, enlace: ENLACE_MOTOR_CONTABLE },
    ventasSinAsiento: { ...sinAsiento, enlace: ENLACE_VENTAS },
    asientos,
    cierreExistente: existentes.map((e) => ({ id: e.id, numero: e.numeroAsiento, tipo: e.origen, fecha: e.fecha.toISOString().slice(0, 10) })),
    siguiente: { ejercicio: siguiente.ejercicio, existe: siguiente.existe, apertura: siguiente.apertura, otrosAsientos: siguiente.otrosAsientos, cerrado: siguiente.cerrado },
    avisos,
    avisosAConfirmar,
    motivosBloqueo: motivos,
    puedeCerrar: motivos.length === 0,
    puedeDeshacer: motivoNoDeshacer === null,
    motivoNoDeshacer,
    enlaceNoDeshacer,
  };
}

export interface ResultadoCierre {
  asientoRegularizacionId: string;
  asientoCierreId: string;
  asientoAperturaId: string;
  resultadoEjercicio: number;
  numeros: Record<string, string>;
}

const mensajeYaCerrado = (ejercicio: number, numeros: string[]) =>
  `El ejercicio ${ejercicio} ya está cerrado (${numeros.join(', ')}). Si tienes que rehacerlo, usa "Deshacer cierre".`;

/**
 * READ COMMITTED: tras esperar el bloqueo de la fila del ejercicio, la transaccion lee lo que
 * la otra acaba de confirmar (con el nivel por defecto leeria la foto de su inicio, tambien en
 * TiDB). Mismo motivo que AISLAMIENTO_RECTIFICATIVAS y AISLAMIENTO_CUENTA.
 */
const AISLAMIENTO_CIERRE = { ...OPCIONES_TX, isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted };

/**
 * Lo que saldria ahora mismo de regularizacion, cierre y apertura, leido con la transaccion
 * del cierre (B9-2-01). Mismo criterio que obtenerAsientosHastaFinDe, que lee con el cliente
 * global y por eso no sirve dentro: con una sola conexion se quedaria esperandose a si misma.
 */
async function calculoDentroDeTx(tx: Tx, companyId: string, ejercicio: number): Promise<CalculoCierre> {
  const filas = await tx.journalEntry.findMany({
    where: { companyId, estado: 'POSTED', fecha: { lt: new Date(Date.UTC(ejercicio + 1, 0, 1)) } },
    select: { fecha: true, numeroAsiento: true, descripcion: true, origen: true, lineas: { select: { accountCode: true, debe: true, haber: true } } },
    orderBy: { fecha: 'asc' },
  });
  const todos: AsientoSimple[] = filas.map((a) => ({
    fecha: a.fecha.toISOString().slice(0, 10),
    numero: a.numeroAsiento,
    concepto: a.descripcion,
    tipo: tipoAsiento(a.origen, a.descripcion),
    lineas: a.lineas.map((l) => ({ subcuenta: l.accountCode, debe: Number(l.debe ?? 0), haber: Number(l.haber ?? 0) })),
  }));
  return calcularAsientosCierre(todos, ejercicio);
}

/** Cuentas e importes (en centimos) de unas lineas de cierre, para comparar dos calculos. */
const huellaLineas = (lineas: LineaCierre[] = []) => lineas.map((l) => `${l.cuenta}:${aCentimos(l.debe)}:${aCentimos(l.haber)}`).join('|');

/**
 * Ejecuta el cierre. Los meses que sigan abiertos se bloquean (antes se exigia
 * hacerlo a mano mes a mes). Rechaza un segundo cierre del mismo ejercicio.
 * D37: el rastro (CIERRE_EJERCICIO, con `opciones.userId`) se graba dentro de la transaccion
 * del cierre: si no se puede grabar, el ejercicio no queda cerrado.
 * D10: `avisosConfirmados` son los avisos que el administrador vio y asumió. Si la vista trae
 * alguno que hay que confirmar (`avisosAConfirmar`) y no está entre ellos, no se cierra (400,
 * CIERRE_AVISOS_SIN_CONFIRMAR, con la lista actual): puede haber salido después de abrir la
 * pantalla. La ruta lo pasa SIEMPRE (lista vacía si no se confirma nada); sin el parámetro
 * (llamadas internas) no se pide. Los asumidos que siguen en pie quedan en el detalle del rastro.
 */
export async function ejecutarCierreEjercicio(
  companyId: string,
  ejercicio: number,
  opciones: { reemplazarApertura?: boolean; userId?: string; avisosConfirmados?: string[] } = {},
): Promise<ResultadoCierre> {
  const yaCerrado = await asientosDeCierre(companyId, ejercicio);
  if (yaCerrado.length) {
    throw conflict(mensajeYaCerrado(ejercicio, yaCerrado.map((a) => a.numeroAsiento)));
  }
  const vista = await previsualizarCierre(companyId, ejercicio, opciones);
  if (!vista.puedeCerrar) {
    // Otra peticion lo cerro entre la comprobacion de arriba y la vista (B7-E1-01).
    if (vista.cierreExistente.length) throw conflict(mensajeYaCerrado(ejercicio, vista.cierreExistente.map((a) => a.numero)));
    if (!vista.bancos.cuadra) throw conflict(vista.motivosBloqueo.join(' '), { bancos: vista.bancos });
    throw badRequest(vista.motivosBloqueo.join(' '));
  }
  // D10: antes de bloquear ningún mes. Un cierre rechazado por esto no deja nada tocado.
  const vistos = opciones.avisosConfirmados;
  if (vistos && vista.avisosAConfirmar.some((a) => !vistos.includes(a))) {
    const uno = vista.avisosAConfirmar.length === 1;
    throw badRequest(
      `Antes de cerrar, confirma que has visto ${uno ? 'este aviso' : 'estos avisos'} y que cierras igualmente: ${vista.avisosAConfirmar.join(' ')}`,
      { codigo: 'CIERRE_AVISOS_SIN_CONFIRMAR', campo: 'confirmoAvisos', avisos: vista.avisosAConfirmar },
    );
  }
  // Lo que se da por visto: los avisos con los que se cierra, todos ellos confirmados (arriba).
  const avisosConfirmados = vistos ? vista.avisosAConfirmar : [];

  for (const p of await listarPeriodos(companyId, ejercicio)) {
    if (p.estado === 'abierto') await cambiarEstadoPeriodo(companyId, ejercicio, p.mes, 'bloqueado');
  }

  const fin = `${ejercicio}-12-31`;
  const plazos = calcularPlazos(fin);
  const resultado = await prisma.$transaction(async (tx) => {
    // Dos cierres a la vez (B7-E1-01): se bloquea la fila del ejercicio y, con ella
    // bloqueada, se vuelve a mirar si ya hay asientos de cierre. Va con READ COMMITTED
    // (AISLAMIENTO_CIERRE): el que espera tiene que ver lo que el otro acaba de confirmar.
    const fy = await asegurarEjercicio(tx, companyId, ejercicio);
    await tx.$queryRaw`SELECT id FROM FiscalYear WHERE id = ${fy.id} FOR UPDATE`;
    const otra = await tx.journalEntry.findMany({
      where: { companyId, estado: 'POSTED', ...FILTRO_ASIENTOS_CIERRE, fecha: rangoEjercicio(ejercicio) },
      select: { numeroAsiento: true },
      orderBy: { numeroAsiento: 'asc' },
    });
    if (otra.length) throw conflict(mensajeYaCerrado(ejercicio, otra.map((a) => a.numeroAsiento)));
    // Pudo entrar un borrador (lector, amortizacion) entre la vista y el cierre.
    const pendientes = await tx.journalEntry.count({ where: { companyId, estado: { in: ESTADOS_BORRADOR }, fecha: rangoEjercicio(ejercicio) } });
    if (pendientes) throw conflict(`Hay ${pendientes} asiento(s) en borrador con fecha de ${ejercicio}: apruébalos en el Motor contable antes de cerrar.`);
    // Pudo emitirse una venta que no se contabilizo. Solo se cuenta (limite 0): una consulta de
    // las ventas del año y una por cada 500 de ellas. Los meses ya se han bloqueado arriba.
    const sinAsientoTx = await ventasEmitidasSinAsiento(companyId, fechasEjercicio(ejercicio), tx, 0);
    if (sinAsientoTx.total) {
      throw conflict(
        `Hay ${sinAsientoTx.total} factura(s) de venta de ${ejercicio} sin asiento: no se ha cerrado. Los meses de ${ejercicio} ya han quedado bloqueados; desbloquea el mes de cada factura en Configuración > Ejercicios y periodos, contabilízalas desde su ficha y vuelve a cerrar.`,
        { ventasSinAsiento: sinAsientoTx.total, enlace: ENLACE_VENTAS },
      );
    }

    // B9-2-01: la vista se calculo antes de bloquear los meses. Si entre tanto se contabilizo
    // algo del año (su comprobacion de fecha paso: el mes seguia abierto), los asientos de la
    // vista ya no saldan las cuentas: no se graban.
    const ahora = await calculoDentroDeTx(tx, companyId, ejercicio);
    const previsto = (tipo: AsientoCierrePrevisto['tipo']) => vista.asientos.find((a) => a.tipo === tipo)?.lineas;
    if (
      huellaLineas(previsto('REGULARIZACION')) !== huellaLineas(ahora.regularizacion) ||
      huellaLineas(previsto('CIERRE')) !== huellaLineas(ahora.cierre)
    ) {
      throw conflict(
        `Mientras se cerraba el ejercicio ${ejercicio} se ha contabilizado algún asiento que cambia sus saldos: no se ha cerrado, para no dejarlo fuera. Los meses de ${ejercicio} ya han quedado bloqueados. Vuelve a cerrar: el cierre recogerá los saldos actuales.`,
      );
    }

    if (opciones.reemplazarApertura) {
      const aperturas = await tx.journalEntry.findMany({
        where: { companyId, estado: 'POSTED', ...FILTRO_ASIENTOS_APERTURA, fecha: rangoEjercicio(ejercicio + 1) },
        select: { id: true },
      });
      await anularAsientos(tx, companyId, aperturas.map((a) => a.id));
    }

    const nuevos: AsientoNuevo[] = vista.asientos.map((a) => ({
      fecha: a.fecha,
      concepto: a.concepto,
      origen: a.tipo,
      lineas: a.lineas.map((l) => ({ ...l, referencia: `Cierre ${ejercicio}` })),
    }));
    const creados = await grabarAsientos(tx, companyId, nuevos);

    await tx.fiscalYear.update({
      where: { id: fy.id },
      data: {
        estado: 'CLOSED',
        closingDate: plazos.closingDate,
        legalizationDeadline: plazos.legalizationDeadline,
        // ARI-08: con la aprobacion de la junta ya anotada, el deposito es un mes despues.
        accountsDepositDeadline: calcularPlazos(plazos.closingDate, fy.fechaAprobacionJunta).accountsDepositDeadline,
        asientosBloqueados: true,
      },
    });
    await asegurarEjercicio(tx, companyId, ejercicio + 1);
    const asientos: Record<string, string> = {};
    vista.asientos.forEach((a, i) => (asientos[a.tipo] = creados[i].numero));
    await registrarAuditoriaEnTransaccion(tx, {
      userId: opciones.userId ?? 'SYSTEM',
      companyId,
      action: 'CIERRE_EJERCICIO',
      resourceType: 'EJERCICIO',
      resourceId: String(ejercicio),
      meta: { resultadoEjercicio: vista.resultado, asientos, ...(avisosConfirmados.length ? { confirmoAvisos: true, avisosConfirmados } : {}) },
    });
    return { creados, fyId: fy.id };
  }, AISLAMIENTO_CIERRE).catch(async (e: unknown) => {
    // Red por si el bloqueo no basta (el ejercicio se crea a la vez, otra base): el indice unico
    // del numero de asiento o del ejercicio corta al segundo. Es un 409, no un fallo de la base.
    if (!(e instanceof Prisma.PrismaClientKnownRequestError) || e.code !== 'P2002') throw e;
    const hechos = await asientosDeCierre(companyId, ejercicio);
    throw conflict(
      hechos.length
        ? mensajeYaCerrado(ejercicio, hechos.map((a) => a.numeroAsiento))
        : `No se ha cerrado el ejercicio ${ejercicio}: otra operación estaba grabando asientos a la vez. Vuelve a intentarlo.`,
    );
  });

  await crearLibrosPendientes(companyId, resultado.fyId);

  const id = (tipo: string, vacio: string) => {
    const i = vista.asientos.findIndex((a) => a.tipo === tipo);
    return i >= 0 ? resultado.creados[i].id : vacio;
  };
  const numeros: Record<string, string> = {};
  vista.asientos.forEach((a, i) => (numeros[a.tipo] = resultado.creados[i].numero));
  return {
    asientoRegularizacionId: id('REGULARIZACION', '(sin gastos ni ingresos que regularizar)'),
    asientoCierreId: id('CIERRE', '(sin saldos que cerrar)'),
    asientoAperturaId: id('APERTURA', '(sin saldos que traspasar)'),
    resultadoEjercicio: vista.resultado,
    numeros,
  };
}

/** Borradores de los libros obligatorios del ejercicio cerrado (PENDING, para Registro Mercantil). */
async function crearLibrosPendientes(companyId: string, fiscalYearId: string): Promise<void> {
  try {
    const cfg = await legalConfigService.obtener(companyId);
    const obligatorios: TipoLibro[] = ['DIARIO', 'INVENTARIOS_CUENTAS_ANUALES', 'ACTAS'];
    if (cfg.obligaLibroSocios) obligatorios.push('SOCIOS');
    if (cfg.obligaLibroContratos) obligatorios.push('CONTRATOS');
    for (const type of obligatorios) {
      const ya = await prisma.legalBook.findFirst({ where: { fiscalYearId, type } });
      if (!ya) await prisma.legalBook.create({ data: { companyId, fiscalYearId, type, filePath: '', hash: '', status: 'PENDING' } });
    }
  } catch {
    // Los libros se pueden generar despues desde Registro Mercantil.
  }
}

/** Bloqueo (no forzable) de unas cuentas anuales generadas antes de deshacer el cierre. */
export const BLOQUEO_CIERRE_DESHECHO =
  'Se deshizo el cierre del ejercicio después de generar esta versión: sus cifras pueden no ser ya las de la contabilidad. Cierra el ejercicio y genera una versión nueva.';

export interface CuentasAnualesRetiradas {
  id: string;
  version: number;
  estadoAnterior: string;
  forzada: boolean;
}

/**
 * B7-E1-02: las cuentas anuales en borrador o «listas» reflejan el cierre que se deshace, como
 * los libros generados. No hay estado OBSOLETO en AnnualAccounts: vuelven a DRAFT, pierden la
 * marca de forzada y ganan un bloqueo que no se puede forzar, para que no se presenten con
 * cifras viejas tras volver a cerrar. Lo que eran queda en dataJson.cierreDeshecho y en la
 * auditoria del deshacer. Las presentadas (FILED y posteriores) no se tocan.
 */
async function retirarCuentasAnuales(tx: Tx, fiscalYearId: string): Promise<CuentasAnualesRetiradas[]> {
  const vivas = await tx.annualAccounts.findMany({
    where: { fiscalYearId, status: { in: ['DRAFT', 'READY'] } },
    select: { id: true, version: true, status: true, dataJson: true },
    orderBy: { version: 'asc' },
  });
  const fecha = new Date().toISOString();
  const lista = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
  const retiradas: CuentasAnualesRetiradas[] = [];
  for (const c of vivas) {
    const datos = (c.dataJson && typeof c.dataJson === 'object' && !Array.isArray(c.dataJson) ? c.dataJson : {}) as Record<string, unknown>;
    if (datos.cierreDeshecho) continue; // ya se retiro al deshacer un cierre anterior
    const { forzadaLista, ...resto } = datos;
    const bloqueos = lista(datos.bloqueos);
    // Versiones de antes de guardar bloqueosNoForzables: todo lo que no sea la memoria.
    const noForzables = Array.isArray(datos.bloqueosNoForzables) ? lista(datos.bloqueosNoForzables) : bloqueos.filter((b) => !b.startsWith('La memoria tiene'));
    await tx.annualAccounts.update({
      where: { id: c.id },
      data: {
        status: 'DRAFT',
        dataJson: {
          ...resto,
          bloqueos: [...bloqueos, BLOQUEO_CIERRE_DESHECHO],
          bloqueosNoForzables: [...noForzables, BLOQUEO_CIERRE_DESHECHO],
          cierreDeshecho: { fecha, estadoAnterior: c.status, ...(forzadaLista ? { forzadaLista } : {}) },
        } as Prisma.InputJsonValue,
      },
    });
    retiradas.push({ id: c.id, version: c.version, estadoAnterior: c.status, forzada: !!forzadaLista });
  }
  return retiradas;
}

/**
 * B8-CIE-04: el PDF de una versión que estaba «lista» (sobre todo forzada, cuyo PDF se rehízo
 * sin portada) seguía descargándose como documento limpio con cifras que ya no valen. Se rehace
 * con la portada «BORRADOR: NO PRESENTAR» y sus bloqueos, y se guardan su ruta y su huella.
 * Va fuera de la transacción (escribe en el almacén) y no revierte el deshacer si falla.
 * B8-CIE-04-R1: tampoco va dentro del deshacer. Lo lanza el controlador después de anotar la
 * auditoría, en segundo plano: un PDF/A y una subida por versión no retrasan la respuesta.
 */
export async function ponerPortadaBorrador(retiradas: CuentasAnualesRetiradas[]): Promise<void> {
  for (const r of retiradas.filter((x) => x.estadoAnterior === 'READY')) {
    try {
      const c = await prisma.annualAccounts.findUnique({ where: { id: r.id } });
      if (!c || c.status !== 'DRAFT') continue;
      const bloqueos = (c.dataJson as { bloqueos?: unknown } | null)?.bloqueos;
      const fichero = await rehacerPdfCuentas(c, Array.isArray(bloqueos) ? bloqueos.filter((b): b is string => typeof b === 'string') : [BLOQUEO_CIERRE_DESHECHO]);
      if (!fichero) {
        logger.warn('cuentas anuales retiradas sin datos para rehacer su PDF con la portada de borrador', { annualAccountsId: r.id });
        continue;
      }
      // B8-CIE-04-R2: el fichero ya está sobrescrito. Si no se guarda su huella, la de la base es
      // la del PDF anterior: se reintenta una vez y, si no, queda anotado con la huella nueva.
      const guardar = () => prisma.annualAccounts.updateMany({ where: { id: r.id, status: 'DRAFT' }, data: fichero });
      await guardar().catch(guardar).catch((e) => {
        logger.error('el PDF de unas cuentas anuales retiradas se rehízo con la portada de borrador, pero no se pudo guardar su huella', {
          annualAccountsId: r.id,
          hashFichero: fichero.hash,
          hashGuardado: c.hash,
          error: e instanceof Error ? e.name : 'desconocido',
        });
      });
    } catch (e) {
      logger.warn('no se pudo rehacer el PDF de unas cuentas anuales retiradas al deshacer el cierre', { annualAccountsId: r.id, error: e instanceof Error ? e.name : 'desconocido' });
    }
  }
}

/**
 * Deshace el cierre: anula regularizacion, cierre y la apertura del siguiente,
 * y reabre el ejercicio. Solo si el siguiente no tiene mas asientos que la apertura.
 * Devuelve tambien las cuentas anuales que dejan de valer (va a la auditoria); el PDF de las
 * que estaban «listas» lo rehace despues ponerPortadaBorrador (lo llama quien deshace).
 * D37: el rastro (DESHACER_CIERRE_EJERCICIO, con `opciones.userId`) se graba dentro de la
 * transaccion: si no se puede grabar, el cierre no se deshace.
 */
export async function deshacerCierreEjercicio(
  companyId: string,
  ejercicio: number,
  opciones: { userId?: string } = {},
): Promise<{ anulados: number; mesesBloqueados: number; cuentasAnualesRetiradas: CuentasAnualesRetiradas[] }> {
  const vista = await previsualizarCierre(companyId, ejercicio);
  if (!vista.puedeDeshacer) throw badRequest(vista.motivoNoDeshacer ?? 'No se puede deshacer el cierre.');

  return prisma.$transaction(async (tx) => {
    // B8-CIE-14: como el cierre (B7-E1-01), se bloquea la fila del ejercicio y, con ella bloqueada,
    // se releen los asientos de cierre (READ COMMITTED: el que espera ve lo que el otro confirmó).
    // Dos deshacer a la vez, o un deshacer cruzado con un cierre, ya no pasan los dos.
    const fy = await tx.fiscalYear.findFirst({ where: { companyId, label: String(ejercicio) } });
    if (fy) await tx.$queryRaw`SELECT id FROM FiscalYear WHERE id = ${fy.id} FOR UPDATE`;
    const sig = await tx.journalEntry.count({
      where: { companyId, estado: 'POSTED', NOT: FILTRO_ASIENTOS_APERTURA, fecha: rangoEjercicio(ejercicio + 1) },
    });
    if (sig > 0) throw conflict(`El ejercicio ${ejercicio + 1} ya tiene asientos: no se puede deshacer el cierre.`);
    const delCierre = await tx.journalEntry.findMany({
      where: { companyId, estado: 'POSTED', ...FILTRO_ASIENTOS_CIERRE, fecha: rangoEjercicio(ejercicio) },
      select: { id: true },
    });
    if (delCierre.length === 0) throw badRequest('El ejercicio no está cerrado.');
    const aperturas = await tx.journalEntry.findMany({
      where: { companyId, estado: 'POSTED', ...FILTRO_ASIENTOS_APERTURA, fecha: rangoEjercicio(ejercicio + 1) },
      select: { id: true },
    });
    const anulados = await anularAsientos(tx, companyId, [...delCierre, ...aperturas].map((a) => a.id));

    let cuentasAnualesRetiradas: CuentasAnualesRetiradas[] = [];
    if (fy) {
      await tx.fiscalYear.update({
        where: { id: fy.id },
        data: { estado: 'OPEN', closingDate: null, legalizationDeadline: null, accountsDepositDeadline: null, asientosBloqueados: false },
      });
      await tx.legalBook.deleteMany({ where: { fiscalYearId: fy.id, status: { in: ['PENDING', 'SIN_DATOS', 'ERROR'] }, filePath: '' } });
      // Los libros ya generados reflejan el cierre deshecho: quedan OBSOLETO y no se
      // empaquetan hasta regenerarlos (ARI-V1). Los presentados o legalizados no se tocan.
      await tx.legalBook.updateMany({ where: { fiscalYearId: fy.id, status: { in: ['GENERATED', 'PACKAGE_READY'] } }, data: { status: 'OBSOLETO' } });
      cuentasAnualesRetiradas = await retirarCuentasAnuales(tx, fy.id);
    }
    // B8-CIE-05-R1: deshacer no desbloquea los meses. Se dice cuántos quedan bloqueados para que
    // la pantalla solo mande a desbloquearlos si los hay (un cierre importado no los bloqueó).
    const mesesBloqueados = await tx.periodo.count({ where: { companyId, ejercicio, estado: 'bloqueado' } });
    const hecho = { anulados, mesesBloqueados, cuentasAnualesRetiradas };
    await registrarAuditoriaEnTransaccion(tx, {
      userId: opciones.userId ?? 'SYSTEM',
      companyId,
      action: 'DESHACER_CIERRE_EJERCICIO',
      resourceType: 'EJERCICIO',
      resourceId: String(ejercicio),
      meta: hecho,
    });
    return hecho;
  }, AISLAMIENTO_CIERRE);
}
