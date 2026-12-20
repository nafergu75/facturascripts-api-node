import {
  AplicacionResultado,
  CuentasAnualesRM,
  EstadoFlujosEfectivo,
  LibroDiarioRM,
  LibroInventarios,
  PartidaFlujoEfectivo,
  PartidaInventario,
  SeccionFlujoEfectivo,
} from '../domain/cuentas-anuales.model';
import { calcularEstadosFinancieros } from './impuestoSociedadesCalculo.service';
import { AsientoSimple, obtenerAsientosEjercicio, obtenerAsientosHastaFinDe, saldosDelEjercicio } from './contabilidadDatos.service';
import { fuenteEjercicioAnterior } from './fuenteEjercicioAnterior';
import { nombresDeCuentas } from './cuentasLinea.service';
import { cuentaResultado } from './puestaEnMarcha/puestaEnMarcha.service';
import { PGC_BASE } from '../domain/pgc-model';
import { aCentimos } from '../utils/money';
import { getFsClientForCompany } from './facturascripts-client';
import { prisma } from '../config/database';
import type { DatosSociedad } from './memoria.service';
import type { SaldosEjercicio } from './contabilidadDatos.service';

const round2 = (n: number): number => Math.round((n + Number.EPSILON) * 100) / 100;

/** Cuentas anuales mas lo que necesita la memoria (saldos, asientos, datos de la sociedad). */
export interface CuentasAnualesDetalle {
  cuentas: CuentasAnualesRM;
  sociedad: DatosSociedad;
  saldos: SaldosEjercicio;
  saldosAnterior: SaldosEjercicio;
  asientos: AsientoSimple[];
}

/** Genera las Cuentas Anuales (RM) completas, incluyendo el EFE. */
export async function generarCuentasAnuales(companyId: string, ejercicio: number): Promise<CuentasAnualesRM> {
  return (await generarCuentasAnualesDetalle(companyId, ejercicio)).cuentas;
}

export async function generarCuentasAnualesDetalle(companyId: string, ejercicio: number): Promise<CuentasAnualesDetalle> {
  const estados = await calcularEstadosFinancieros(companyId, ejercicio);
  const { balance, pyg, ecpn, asientos, anterior, efectivoInicial, reservaLegal } = estados;

  const resultado = pyg.resultadoEjercicio;
  const aplicacionResultado = proponerAplicacion(resultado, ecpn.capital, reservaLegal);

  const efe = calcularEFEDesdeAsientos(asientos, efectivoInicial);

  const { legal, denominacion, nif } = await identificacionSociedad(companyId);

  const formaJuridica = FORMA_JURIDICA[legal?.tipoSociedad ?? ''] ?? legal?.tipoSociedad ?? '';
  const domicilio = legal?.domicilioSocial
    ? [legal.domicilioSocial, [legal.codigoPostal, legal.municipio].filter(Boolean).join(' '), legal.provincia ? `(${legal.provincia})` : '']
        .filter(Boolean)
        .join(', ')
    : '';

  const cuentas: CuentasAnualesRM = {
    sociedad: { denominacion, nif, domicilio, ejercicio, formaJuridica },
    balance,
    pyg,
    ecpn,
    anterior,
    efe,
    aplicacionResultado,
    notasMemoria: '',
  };

  return {
    cuentas,
    sociedad: { ...(legal ?? {}), denominacion, nif, formaJuridica },
    saldos: estados.saldos,
    saldosAnterior: estados.saldosAnterior,
    asientos,
  };
}

/** Fila de la configuracion legal (null si no hay o no se pudo leer). */
type LegalConfigFila = Awaited<ReturnType<typeof prisma.legalConfig.findUnique>>;

/**
 * Denominacion y NIF de la sociedad. Prioridad: lo que el contable puso en la
 * configuracion legal; si falta, FacturaScripts; si tampoco, el nombre de la
 * empresa en la aplicacion. No lanza: si algo no se puede leer, cadena vacia.
 */
export async function identificacionSociedad(companyId: string): Promise<{ legal: LegalConfigFila; denominacion: string; nif: string }> {
  // Datos de la empresa: si no se pueden leer, el resto se genera igual.
  const [legal, empresa] = await Promise.all([
    Promise.resolve()
      .then(() => prisma.legalConfig.findUnique({ where: { companyId } }))
      .catch(() => null),
    Promise.resolve()
      .then(() => prisma.company.findUnique({ where: { id: companyId }, select: { name: true } }))
      .catch(() => null),
  ]);

  let denominacion = legal?.denominacion ?? '';
  let nif = legal?.nif ?? '';
  if (!denominacion || !nif) {
    try {
      const fs = await getFsClientForCompany(companyId);
      const { items } = await fs.listWithMeta('empresas', { limit: 1 });
      const e = items[0] as Record<string, unknown> | undefined;
      denominacion = denominacion || String(e?.nombre ?? '');
      nif = nif || String(e?.cifnif ?? '');
    } catch {
      // Si FS no responde, se sigue con lo que haya.
    }
  }
  denominacion = denominacion || empresa?.name || '';
  return { legal: legal ?? null, denominacion, nif };
}

const FORMA_JURIDICA: Record<string, string> = {
  SA: 'Sociedad Anónima',
  SL: 'Sociedad de Responsabilidad Limitada',
  SLU: 'Sociedad de Responsabilidad Limitada Unipersonal',
  SCP: 'Sociedad Civil Particular',
};

/** Propuesta de aplicacion del resultado (ver AplicacionResultado). */
export function proponerAplicacion(resultado: number, capital: number, reservaLegalActual: number): AplicacionResultado {
  if (resultado <= 0) {
    return { resultadoEjercicio: resultado, aReservas: 0, aReservaLegal: 0, aReservasVoluntarias: 0, aDividendos: 0, aCompensacionPerdidas: round2(-resultado) };
  }
  const hastaVeintePorCiento = Math.max(0, round2(capital * 0.2 - reservaLegalActual));
  const aReservaLegal = round2(Math.min(resultado * 0.1, hastaVeintePorCiento));
  const aReservasVoluntarias = round2(resultado - aReservaLegal);
  return { resultadoEjercicio: resultado, aReservas: resultado, aReservaLegal, aReservasVoluntarias, aDividendos: 0, aCompensacionPerdidas: 0 };
}

/**
 * Orden de dos numeros de asiento del mismo dia: numerico si los dos lo son; si
 * no (AS-0010, FAC-ING-...), alfabetico con los numeros en orden natural. Agrupa
 * por prefijo: no es el orden de grabacion (AsientoSimple no lo lleva).
 */
function compararNumeroAsiento(a: string | number, b: string | number): number {
  const na = Number(a);
  const nb = Number(b);
  if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
  return String(a).localeCompare(String(b), 'es', { numeric: true });
}

/** Libro Diario: todos los asientos del ejercicio ordenados por fecha y numero, con el nombre de cada cuenta. */
export async function generarLibroDiario(companyId: string, ejercicio: number): Promise<LibroDiarioRM> {
  const asientos = await obtenerAsientosEjercicio(companyId, ejercicio);
  asientos.sort((a, b) => (a.fecha === b.fecha ? compararNumeroAsiento(a.numero, b.numero) : a.fecha.localeCompare(b.fecha)));
  const nombres = await nombresDeCuentas(prisma, companyId, asientos.flatMap((a) => a.lineas.map((l) => l.subcuenta)));
  const nombreDe = (sub: string): string => nombres.get(sub) ?? nombrePorPrefijo(sub) ?? `Subcuenta ${sub}`;

  let totalDebe = 0;
  let totalHaber = 0;
  for (const a of asientos) {
    for (const l of a.lineas) {
      totalDebe += l.debe;
      totalHaber += l.haber;
    }
  }

  return {
    ejercicio,
    asientos: asientos.map((a) => ({
      numero: a.numero,
      fecha: a.fecha,
      concepto: a.concepto,
      lineas: a.lineas.map((l) => ({ ...l, nombre: nombreDe(l.subcuenta) })),
    })),
    totalDebe: round2(totalDebe),
    totalHaber: round2(totalHaber),
  };
}

/**
 * Saldos de inventario de un ejercicio: las cuentas de balance, con el
 * resultado del año en la 129 y el de años anteriores sin regularizar en la
 * 120 (beneficio) o la 121 (perdida). Es la posicion que salda el asiento de
 * cierre y la que reabre la apertura siguiente (mismas reglas que
 * calcularAsientosCierre). Suma cero.
 */
export function saldosInventario(s: SaldosEjercicio): Map<string, number> {
  const m = new Map(s.balance);
  const c129 = cuentaResultado([...s.balance.keys(), ...s.pyg.keys()]);
  const sumar = (k: string, v: number) => m.set(k, round2((m.get(k) ?? 0) + v));
  const resultado = round2(-[...s.pyg.values()].reduce((a, v) => a + v, 0));
  if (aCentimos(resultado) !== 0) sumar(c129, -resultado);
  if (aCentimos(s.resultadoAnteriores) !== 0) {
    sumar((s.resultadoAnteriores > 0 ? '120' : '121').padEnd(Math.max(3, c129.length), '0'), -s.resultadoAnteriores);
  }
  return m;
}

/** Suma (debe - haber) por cuenta de los asientos de apertura con fecha del ejercicio; null si no hay ninguno. */
export function aperturaDelEjercicio(asientos: AsientoSimple[], ejercicio: number): Map<string, number> | null {
  const aperturas = asientos.filter((a) => a.tipo === 'APERTURA' && a.fecha.startsWith(`${ejercicio}-`));
  if (aperturas.length === 0) return null;
  const m = new Map<string, number>();
  for (const a of aperturas) for (const l of a.lineas) m.set(l.subcuenta, round2((m.get(l.subcuenta) ?? 0) + l.debe - l.haber));
  return m;
}

function nombrePorPrefijo(codigo: string): string | undefined {
  for (const largo of [4, 3, 2]) {
    const n = PGC_BASE.find((x) => x.code === codigo.slice(0, largo));
    if (n) return n.name;
  }
  return undefined;
}

function partidasInventario(m: Map<string, number>, nombres: Map<string, string>): PartidaInventario[] {
  return [...m.entries()]
    .filter(([, v]) => aCentimos(v) !== 0)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([codigo, v]) => ({ codigo, descripcion: nombres.get(codigo) ?? nombrePorPrefijo(codigo) ?? `Subcuenta ${codigo}`, importe: round2(v) }));
}

/**
 * Libro de Inventarios: balance inicial y balance de cierre por subcuenta
 * (importe = debe - haber). El de cierre es el inventario ANTES del asiento de
 * cierre: sin regularizacion ni cierre, que dejan todas las cuentas a cero. El
 * inicial sale del asiento de apertura del ejercicio; si no hay, del
 * inventario de cierre del año anterior.
 */
export async function generarLibroInventarios(companyId: string, ejercicio: number): Promise<LibroInventarios> {
  const todos = await obtenerAsientosHastaFinDe(companyId, ejercicio);
  const actual = await fuenteEjercicioAnterior(companyId, ejercicio, saldosDelEjercicio(todos, ejercicio));
  const cierre = saldosInventario(actual.saldos);
  let apertura = aperturaDelEjercicio(todos, ejercicio);
  let origenApertura: LibroInventarios['origenApertura'] = 'ASIENTO_APERTURA';
  if (!apertura) {
    const ant = await fuenteEjercicioAnterior(companyId, ejercicio - 1, saldosDelEjercicio(todos, ejercicio - 1));
    // Un comparativo importado solo con la cuenta de resultados no da un balance inicial.
    const sinBalance = ant.fuente === 'NINGUNA' || ant.saldos.balance.size === 0;
    apertura = sinBalance ? new Map() : saldosInventario(ant.saldos);
    origenApertura = sinBalance ? 'NINGUNA' : 'CIERRE_ANTERIOR';
  }
  const nombres = await nombresDeCuentas(prisma, companyId, [...new Set([...cierre.keys(), ...apertura.keys()])]);
  return { ejercicio, origenApertura, balanceApertura: partidasInventario(apertura, nombres), balanceCierre: partidasInventario(cierre, nombres) };
}

/** Punto de entrada publico del EFE (lee asientos y calcula). */
export async function generarEstadoFlujosEfectivo(companyId: string, ejercicio: number): Promise<EstadoFlujosEfectivo> {
  const { asientos, efectivoInicial } = await calcularEstadosFinancieros(companyId, ejercicio);
  return calcularEFEDesdeAsientos(asientos, efectivoInicial);
}

// ---------------------------------------------------------------------------
// EFE: clasificacion de movimientos que afectan a tesoreria (57x).
// ---------------------------------------------------------------------------

type Categoria = 'explotacion' | 'inversion' | 'financiacion';

/** Clasifica la contrapartida (subcuenta no-57x) en una de las tres secciones. */
function categoriaContrapartida(subcuenta: string): { categoria: Categoria; descripcion: string } {
  const sg = subcuenta.substring(0, 2);
  if (subcuenta.startsWith('2')) return { categoria: 'inversion', descripcion: 'Inversiones/desinversiones en inmovilizado' };
  if (['17', '16', '15', '52'].includes(sg)) return { categoria: 'financiacion', descripcion: 'Cobros/pagos de deudas (prestamos)' };
  if (['10', '11', '55'].includes(sg)) return { categoria: 'financiacion', descripcion: 'Aportaciones de socios / dividendos' };
  if (['43', '44'].includes(sg)) return { categoria: 'explotacion', descripcion: 'Cobros de clientes' };
  if (['40', '41'].includes(sg)) return { categoria: 'explotacion', descripcion: 'Pagos a proveedores y acreedores' };
  if (['47'].includes(sg)) return { categoria: 'explotacion', descripcion: 'Cobros/pagos por impuestos' };
  // 60/62/64/63/65/70/75... y resto -> explotacion
  return { categoria: 'explotacion', descripcion: 'Otros cobros/pagos de explotación' };
}

/**
 * Calcula el EFE por el metodo directo simplificado: por cada asiento que mueve
 * tesoreria (57x), el delta de efectivo (debe-haber de las 57x) se asigna a la
 * seccion segun la contrapartida dominante.
 *
 * TODO: separar intereses (66/76) del principal en financiacion; distinguir
 * impuesto de explotacion vs IS; manejar asientos multi-contrapartida con varias
 * categorias (aqui se usa la contrapartida de mayor importe).
 */
export function calcularEFEDesdeAsientos(asientos: AsientoSimple[], efectivoInicial = 0): EstadoFlujosEfectivo {
  const agregados: Record<Categoria, Map<string, number>> = {
    explotacion: new Map(),
    inversion: new Map(),
    financiacion: new Map(),
  };

  for (const a of asientos) {
    // Apertura, regularizacion y cierre no mueven dinero: solo trasladan saldos.
    if (a.tipo && a.tipo !== 'NORMAL') continue;
    const lineas57 = a.lineas.filter((l) => l.subcuenta.startsWith('57'));
    if (lineas57.length === 0) continue;

    const deltaEfectivo = round2(lineas57.reduce((acc, l) => acc + (l.debe - l.haber), 0));
    if (deltaEfectivo === 0) continue;

    // contrapartida dominante (linea no-57x de mayor importe absoluto)
    const contrapartidas = a.lineas.filter((l) => !l.subcuenta.startsWith('57'));
    const dominante = contrapartidas.sort(
      (x, y) => Math.abs(y.debe - y.haber) - Math.abs(x.debe - x.haber),
    )[0];
    const clasif = dominante
      ? categoriaContrapartida(dominante.subcuenta)
      : { categoria: 'explotacion' as Categoria, descripcion: 'Otros cobros/pagos de explotación' };

    const mapa = agregados[clasif.categoria];
    mapa.set(clasif.descripcion, round2((mapa.get(clasif.descripcion) ?? 0) + deltaEfectivo));
  }

  const construirSeccion = (titulo: string, categoria: Categoria): SeccionFlujoEfectivo => {
    const partidas: PartidaFlujoEfectivo[] = [...agregados[categoria].entries()].map(([descripcion, importe]) => ({ descripcion, importe }));
    const subtotal = round2(partidas.reduce((acc, p) => acc + p.importe, 0));
    return { titulo, partidas, subtotal };
  };

  const flujosExplotacion = construirSeccion('Flujos de efectivo de las actividades de explotación', 'explotacion');
  const flujosInversion = construirSeccion('Flujos de efectivo de las actividades de inversión', 'inversion');
  const flujosFinanciacion = construirSeccion('Flujos de efectivo de las actividades de financiación', 'financiacion');

  const variacionNetaEfectivo = round2(flujosExplotacion.subtotal + flujosInversion.subtotal + flujosFinanciacion.subtotal);

  // Efectivo inicial = saldo de tesoreria al cierre del año anterior (antes
  // siempre 0). Final = inicial + variacion neta.
  const efectivoFinal = round2(efectivoInicial + variacionNetaEfectivo);

  return {
    flujosExplotacion,
    flujosInversion,
    flujosFinanciacion,
    variacionNetaEfectivo,
    efectivoInicial,
    efectivoFinal,
  };
}
