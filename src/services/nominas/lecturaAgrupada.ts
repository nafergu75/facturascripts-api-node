/**
 * D22: lo que ve de las nóminas quien tiene Contabilidad en lectura y NO Nóminas.
 *
 * Cada nómina tiene su propio asiento, con el número de cuenta del trabajador
 * (465... y, en el diario de una gestoría, también 640... y 642...), así que el sueldo de una persona se podía seguir mes a mes en el
 * diario, el mayor, los apuntes y los asientos. A ese lector le llegan
 * agrupados: un asiento por mes con las nóminas y otro con sus pagos, sin
 * trabajador, y todas las 465 en una sola cuenta (y las 460, 640, 641 y 642).
 *
 * Reglas:
 *  - Debe y Haber se suman por separado y en céntimos: los totales de un mes,
 *    un trimestre o un año completos son los mismos que ve quien tiene Nóminas.
 *  - La excepción son los contraasientos (anular una nómina de un mes bloqueado):
 *    restan en la misma columna que el original. Sin eso, el Haber de la 640 de
 *    ese mes sería el sueldo de una persona. Los saldos y el resultado no
 *    cambian; las sumas de Debe y Haber son menores y el informe lo dice
 *    (notaDeAnuladas).
 *  - Un mes solo sale si el periodo llega a su último día. Si no, pidiendo día a
 *    día se aislaría un finiquito.
 *  - Por defecto NO se agrupa nada (cierre, cuentas anuales, impuestos): las
 *    RUTAS son las que tienen que pasar siempre el lector (LectorContable).
 *
 * Todo este fichero es cálculo puro: no lee la base. Las condiciones de Prisma
 * y SQL están aquí para que haya un solo criterio de «asiento de nómina».
 */
import { Prisma } from '@prisma/client';
import { PGC_OFICIAL } from '../../domain/pgc-oficial';
import { cuentaEnFiltro, type AsientoInforme, type FiltroCuentas, type LineaInforme } from '../informesContables.calculo';

/** Quien lee la contabilidad. Sin lector (usos internos) no se agrupa. */
export interface LectorContable {
  /** Tiene el permiso de Nóminas en lectura (o es administrador): lo ve todo. */
  verNominas: boolean;
}

/** Aviso de los informes cuando hay nóminas y quien lee no tiene el permiso. */
export const NOTA_NOMINAS_AGRUPADAS =
  'Las nóminas y sus pagos salen agrupados por mes, sin el detalle por trabajador (está en Nóminas), y solo cuentan los meses que el periodo incluye hasta su último día.';

/** Aviso cuando en lo que se enseña se ha compensado algún contraasiento de nómina (ver notaDeAnuladas). */
export const NOTA_NOMINAS_ANULADAS =
  'Hay nóminas o pagos anulados con un contraasiento en otro mes: aquí restan en la misma columna que el original, así que el Debe y el Haber suman menos que los asientos uno a uno. Los saldos y el resultado son los mismos.';

/** NOTA_NOMINAS_ANULADAS si en alguna de las cuentas que se enseñan (`entra`) se ha compensado algo; si no, nada. */
export const notaDeAnuladas = (asientos: AsientoInforme[], entra: (cuenta: string) => boolean = () => true): string[] =>
  asientos.some((a) => a.compensadas?.some(entra)) ? [NOTA_NOMINAS_ANULADAS] : [];

/** Aviso cuando un asiento de los que se agrupan lleva también cosas que no son de nómina (esAsientoMixto). */
export const NOTA_ASIENTOS_MIXTOS =
  'Hay asientos que juntan nóminas con otros movimientos (ventas, clientes, proveedores, IVA, capital...) y van enteros en el grupo de nóminas de su mes: si el periodo no incluye ese mes hasta su último día, esos otros movimientos también faltan aquí.';

export const TIPOS_ASIENTO_NOMINA = ['NOMINA', 'NOMINA_PAGO'] as const;
export type TipoAsientoNomina = (typeof TIPOS_ASIENTO_NOMINA)[number];

/**
 * Sueldos, indemnizaciones y Seguridad Social de la empresa; y remuneraciones pendientes y anticipos.
 * Las mismas que en movimientosNomina (D23) más la 642: por persona, dice su sueldo. Allí no hace
 * falta: el banco paga la 476.
 */
const CUENTAS_DE_GASTO = ['640', '641', '642'];
/** Cada una puede tener una subcuenta por trabajador: para este lector se funden en la de tres dígitos. */
const CUENTAS_DE_SUELDOS = [...CUENTAS_DE_GASTO, '465', '460'];

/** El pago de los seguros sociales y su anulación, como los crea segurosSociales.ts. */
const ORIGEN_SEG_SOCIAL = 'SEG_SOCIAL';

const empiezaPor = (cuenta: string, prefijos: string[]) => prefijos.some((p) => cuenta.startsWith(p));

/** Las cuentas de sueldos (640, 641, 642, 465 y 460), en la de tres dígitos; las demás no cambian. */
export function cuentaAgregada(cuenta: string): string {
  return empiezaPor(cuenta, CUENTAS_DE_SUELDOS) ? cuenta.slice(0, 3) : cuenta;
}

/**
 * Cuánto coge un filtro de una cuenta de sueldos (465...), contando todas sus
 * subcuentas: de 46500000 a 46599999 (o de 4650 a 4659) es entera.
 */
function coberturaDelGrupo(grupo: string, f: FiltroCuentas): 'entera' | 'parte' | 'nada' {
  if (f.cuenta) return grupo.startsWith(f.cuenta) ? 'entera' : f.cuenta.startsWith(grupo) ? 'parte' : 'nada';
  const { desde = '', hasta = '' } = f;
  if (grupo.slice(0, desde.length) < desde.slice(0, 3) || grupo.slice(0, hasta.length) > hasta.slice(0, 3)) return 'nada';
  const cortada = (desde.startsWith(grupo) && /[^0]/.test(desde.slice(3))) || (hasta.startsWith(grupo) && /[^9]/.test(hasta.slice(3)));
  return cortada ? 'parte' : 'entera';
}

/**
 * cuentaEnFiltro para quien ve cada cuenta de sueldos en una sola fila: entran si el
 * filtro las coge enteras. Con una parte no: ni la de un trabajador ni un total
 * que no es el de esas cuentas (lo dice notaDeCuentasCortadas).
 */
export function cuentaAgregadaEnFiltro(cuenta: string, f: FiltroCuentas): boolean {
  if (f.lista || !empiezaPor(cuenta, CUENTAS_DE_SUELDOS)) return cuentaEnFiltro(cuenta, f);
  return coberturaDelGrupo(cuenta.slice(0, 3), f) === 'entera';
}

/** Aviso si el filtro coge solo una parte de una cuenta de sueldos. Depende del filtro, no de si hay movimientos. */
export function notaDeCuentasCortadas(f: FiltroCuentas | undefined): string | null {
  if (!f || f.lista) return null;
  const cortadas = CUENTAS_DE_SUELDOS.filter((g) => coberturaDelGrupo(g, f) === 'parte').sort();
  if (!cortadas.length) return null;
  const varias = cortadas.length > 1;
  return `Lo pedido coge solo una parte de la cuenta ${cortadas.join(' y de la ')}, que sin el permiso de Nóminas se ${varias ? 'ven' : 've'} en un solo total: no ${varias ? 'están incluidas' : 'está incluida'}. Para ${varias ? 'verlas, pídelas enteras' : `verla, pide la ${cortadas[0]} entera`}.`;
}

/**
 * ¿Es un asiento de nómina? Los que crea la app (NOMINA y NOMINA_PAGO, también
 * su contraasiento) y cualquier asiento normal con una cuenta de sueldos (a
 * mano, del diario de la gestoría o de conciliar el banco). La apertura, la
 * regularización y el cierre no: en ellos solo se funden las subcuentas.
 * Tampoco el pago de los seguros sociales que crea la app (SEG_SOCIAL): es un
 * total de la empresa, aunque lleve a la 642 unos céntimos de diferencia.
 */
export function esAsientoDeNomina(a: Pick<AsientoInforme, 'invoiceType' | 'origen' | 'tipo' | 'lineas'>): boolean {
  if (tipoPropio(a)) return true;
  return a.tipo === 'NORMAL' && a.origen !== ORIGEN_SEG_SOCIAL && a.lineas.some((l) => empiezaPor(l.cuenta, CUENTAS_DE_SUELDOS));
}

/** Cuentas que no lleva una nómina ni su pago: capital, inmovilizado, existencias, proveedores, clientes, IVA, compras y ventas. */
const CUENTAS_AJENAS = ['1', '2', '3', '40', '41', '43', '472', '477', '60', '70'];

/**
 * Un asiento normal que junta una cuenta de sueldos con algo ajeno a las nóminas. Pasa al importar
 * un diario sin número de asiento: todos los apuntes de un día van en uno. Se agrupa entero (sacar
 * solo lo ajeno dejaría ver los sueldos por diferencia) y se avisa: NOTA_ASIENTOS_MIXTOS.
 */
export const esAsientoMixto = (a: Pick<AsientoInforme, 'invoiceType' | 'origen' | 'tipo' | 'lineas'>): boolean =>
  !tipoPropio(a) && esAsientoDeNomina(a) && a.lineas.some((l) => empiezaPor(l.cuenta, CUENTAS_AJENAS));

const tipoPropio = (a: Pick<AsientoInforme, 'invoiceType' | 'origen'>): TipoAsientoNomina | undefined =>
  TIPOS_ASIENTO_NOMINA.find((t) => a.invoiceType === t) ?? TIPOS_ASIENTO_NOMINA.find((t) => a.origen === t);

/** Un asiento sin tipo propio va con las nóminas si lleva gasto (640, 641, 642); si no, con los pagos. */
const tipoDeGrupo = (a: AsientoInforme): TipoAsientoNomina =>
  tipoPropio(a) ?? (a.lineas.some((l) => empiezaPor(l.cuenta, CUENTAS_DE_GASTO)) ? 'NOMINA' : 'NOMINA_PAGO');

/**
 * ÚNICO SITIO para decidir si un mes agrupado se enseña. Recibe los asientos
 * reales del grupo, todos del mismo estado.
 *  - Los anulados (REVERSED), nunca: se corrigen de uno en uno, así que el grupo
 *    sería la nómina de una persona. No cuentan en ningún total.
 *  - Los demás, siempre, también con un solo trabajador (o una sola nómina) en
 *    el mes: lo decidió el propietario el 28-12-2026 («enséñalo, y que el panel
 *    y Carmen hagan lo mismo»).
 */
export function seEnsenaElGrupo(asientos: AsientoConEstado[]): boolean {
  return !asientos.some((a) => a.estado === 'REVERSED');
}

// ---------------------------------------------------------------------------
// Meses
// ---------------------------------------------------------------------------

const finDeMes = (mes: string): string => {
  const [y, m] = mes.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
};
const diaAnterior = (iso: string): string => new Date(Date.parse(`${iso}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);

/**
 * Fechas de los asientos de nómina que hay que leer para un periodo: desde el
 * día 1 del mes de `desde` (el mes sale entero o no sale: con desde=15 y
 * desde=16 el total es el mismo) hasta el final del último mes completo. null si
 * el periodo no llega al final de ningún mes.
 */
export function mesesCompletos(desde: string, hasta: string): { desde: string; hasta: string } | null {
  const inicio = `${desde.slice(0, 7)}-01`;
  const mes = hasta.slice(0, 7);
  const fin = finDeMes(mes) <= hasta ? hasta : diaAnterior(`${mes}-01`);
  return fin < inicio ? null : { desde: inicio, hasta: fin };
}

// ---------------------------------------------------------------------------
// Agrupar
// ---------------------------------------------------------------------------

export interface OpcionesAgrupar {
  /** Último día del periodo pedido (AAAA-MM-DD): un mes que termina después no sale. */
  hasta: string;
  /**
   * SOLO para informes que no enseñan cuentas (balance y PyG): agrupa por mes sin
   * fundir las subcuentas, porque el balance clasifica cada una por su signo y el
   * total tiene que ser el mismo. Nunca para algo que saque la cuenta.
   */
  conservarCuentas?: boolean;
}

/** Nombre del plan oficial: el del apunte puede llevar el nombre de una persona. */
export const nombreOficial = (cuenta: string): string => PGC_OFICIAL.get(cuenta.slice(0, 3))?.nombre ?? '';

const centimos = (n: number) => Math.round(n * 100);

/**
 * ¿Es el contraasiento de otro? Lo dicen el concepto y la referencia de sus
 * líneas, tal como los escriben anularNominas y revertirAsiento («Anulación ...»,
 * «REV NOM-...») y la reversión automática («Reversión: ...», «REV-...»). Se piden
 * las dos cosas: un ajuste a mano no se compensa.
 */
export const esContraasiento = (a: AsientoInforme): boolean =>
  /^(Anulación |Reversión: )/.test(a.concepto) && a.lineas.every((l) => /^REV[ -]/.test(l.referencia ?? ''));

/** Las líneas de un contraasiento, restando en la columna del original: su Haber es menos Debe, y al revés. */
const enSuColumna = (lineas: LineaInforme[]): LineaInforme[] => lineas.map((l) => ({ ...l, debe: -l.haber, haber: -l.debe }));

/** Una línea por cuenta, con Debe y Haber sumados por separado (sin compensar). */
function sumarPorCuenta(lineas: LineaInforme[], clave: (cuenta: string) => string): LineaInforme[] {
  const suma = new Map<string, { debe: number; haber: number }>();
  for (const l of lineas) {
    const cuenta = clave(l.cuenta);
    const s = suma.get(cuenta) ?? { debe: 0, haber: 0 };
    s.debe += centimos(l.debe);
    s.haber += centimos(l.haber);
    suma.set(cuenta, s);
  }
  return [...suma].map(([cuenta, s]) => ({ cuenta, nombre: nombreOficial(cuenta), debe: s.debe / 100, haber: s.haber / 100, referencia: null }));
}

/** Las cuentas de sueldos de un asiento que no es de nómina (apertura, regularización...), fundidas en el sitio de la primera; lo demás, intacto. */
function fundirSubcuentas(lineas: LineaInforme[]): LineaInforme[] {
  const fundidas = new Map(sumarPorCuenta(lineas.filter((l) => empiezaPor(l.cuenta, CUENTAS_DE_SUELDOS)), cuentaAgregada).map((l) => [l.cuenta, l]));
  if (!fundidas.size) return lineas;
  return lineas.flatMap((l) => {
    const cuenta = cuentaAgregada(l.cuenta);
    if (!empiezaPor(cuenta, CUENTAS_DE_SUELDOS)) return [l];
    const una = fundidas.get(cuenta);
    fundidas.delete(cuenta);
    return una ? [una] : [];
  });
}

/**
 * Lo mismo para las listas que no son asientos (vista previa del cierre, saldos
 * de otro año...): cada cuenta de sueldos en una fila, con el nombre oficial y los
 * importes sumados uno a uno; las demás filas, intactas.
 */
export function fundirFilas<T extends object>(filas: T[], campos: { cuenta: keyof T; nombre: keyof T; importes: Array<keyof T> }): T[] {
  const fundidas = new Map<string, Record<string, unknown>>();
  return filas.flatMap((f) => {
    const cuenta = cuentaAgregada(String(f[campos.cuenta]));
    if (!empiezaPor(cuenta, CUENTAS_DE_SUELDOS)) return [f];
    const una = fundidas.get(cuenta);
    const suma = Object.fromEntries(campos.importes.map((k) => [k, (centimos(Number(una?.[String(k)] ?? 0)) + centimos(Number(f[k] ?? 0))) / 100]));
    if (una) {
      Object.assign(una, suma);
      return [];
    }
    // Solo estos campos: cualquier otro de la fila podría ser de una persona.
    const nueva: Record<string, unknown> = { [campos.cuenta]: cuenta, [campos.nombre]: nombreOficial(cuenta), ...suma };
    fundidas.set(cuenta, nueva);
    return [nueva as T];
  });
}

/**
 * Un asiento agrupado en el que los contraasientos lo han dejado todo a cero: no lleva líneas y no se
 * enseña. agruparNominasParaLector lo devuelve igual para que los informes puedan avisar (notaDeAnuladas).
 */
export const grupoVacio = (a: AsientoInforme): boolean => !!a.compensadas && !a.lineas.length;

/** Asiento con su estado, donde se mezclan varios (apuntes y listado de asientos): sale un grupo por estado. */
export type AsientoConEstado = AsientoInforme & { estado?: string };

/**
 * Los asientos tal y como los ve quien no tiene Nóminas, por fecha: los de nómina
 * en un asiento por mes, tipo y (si lo llevan) estado, con fecha de fin de mes e
 * id «nominas-AAAA-MM-<tipo>[-<estado>]»; en los demás solo se funden las
 * subcuentas de sueldos.
 *
 * Los asientos de nómina de cada mes tienen que llegar TODOS (ver mesesCompletos).
 * Si hay una apertura a mitad de mes, lo anterior a ella va en un asiento aparte
 * con la fecha del día antes («...-hasta-AAAA-MM-DD»): los informes parten de la
 * apertura y no suman lo anterior.
 *
 * En un grupo con contraasientos no salen las cuentas que quedan a cero; si quedan
 * todas, el asiento va sin líneas y quien lista asientos lo quita (grupoVacio).
 */
export function agruparNominasParaLector(asientos: AsientoConEstado[], opciones: OpcionesAgrupar): AsientoConEstado[] {
  const clave = opciones.conservarCuentas ? (c: string) => c : cuentaAgregada;
  const aperturas = [...new Set(asientos.filter((a) => a.tipo === 'APERTURA').map((a) => a.fecha))].sort();
  const salida: AsientoConEstado[] = [];
  const grupos = new Map<string, AsientoConEstado[]>();
  for (const a of asientos) {
    if (!esAsientoDeNomina(a)) {
      salida.push(opciones.conservarCuentas ? a : { ...a, lineas: fundirSubcuentas(a.lineas) });
      continue;
    }
    const mes = a.fecha.slice(0, 7);
    if (finDeMes(mes) > opciones.hasta) continue;
    const apertura = aperturas.find((f) => f > a.fecha && f.startsWith(mes));
    const id = `nominas-${mes}-${tipoDeGrupo(a)}${a.estado ? `-${a.estado}` : ''}${apertura ? `-hasta-${diaAnterior(apertura)}` : ''}`;
    if (!grupos.has(id)) grupos.set(id, []);
    grupos.get(id)!.push(a);
  }
  for (const [id, reales] of [...grupos].sort(([a], [b]) => a.localeCompare(b))) {
    if (!seEnsenaElGrupo(reales)) continue;
    const { mes, tipo, estado, corte } = leerIdAgrupado(id)!;
    const [anio, m] = mes.split('-');
    const pago = tipo === 'NOMINA_PAGO';
    const anulaciones = reales.filter(esContraasiento);
    const lineas = sumarPorCuenta(reales.flatMap((a) => (anulaciones.includes(a) ? enSuColumna(a.lineas) : a.lineas)), clave);
    salida.push({
      id,
      fecha: corte ?? finDeMes(mes),
      numero: `${pago ? 'PAGO-NOMINAS' : 'NOMINAS'}-${mes}`,
      concepto: pago ? `Pago de nóminas ${m}/${anio} (agrupado)` : `Nóminas ${m}/${anio} (agrupadas)`,
      tipo: 'NORMAL',
      invoiceId: null,
      invoiceType: tipo,
      origen: tipo,
      ...(estado ? { estado } : {}),
      // Primero el Debe y después por cuenta, como un asiento cualquiera.
      lineas: (anulaciones.length ? lineas.filter((l) => l.debe || l.haber) : lineas).sort((a, b) => Number(!a.debe) - Number(!b.debe) || a.cuenta.localeCompare(b.cuenta)),
      ...(anulaciones.length ? { compensadas: [...new Set(anulaciones.flatMap((a) => a.lineas.map((l) => clave(l.cuenta))))] } : {}),
    });
  }
  return salida.sort((a, b) => a.fecha.localeCompare(b.fecha));
}

export interface IdAgrupado {
  mes: string; // AAAA-MM
  tipo: TipoAsientoNomina;
  estado: string | null;
  /** Último día que incluye, si hay una apertura a mitad de mes. */
  corte: string | null;
}

/** Lee el id de un asiento agrupado; null si no lo es. */
export function leerIdAgrupado(id: string): IdAgrupado | null {
  const m = /^nominas-(\d{4}-(?:0[1-9]|1[0-2]))-(NOMINA_PAGO|NOMINA)(?:-([A-Z_]+))?(?:-hasta-(\d{4}-\d{2}-\d{2}))?$/.exec(id);
  return m ? { mes: m[1], tipo: m[2] as TipoAsientoNomina, estado: m[3] ?? null, corte: m[4] ?? null } : null;
}

// ---------------------------------------------------------------------------
// El mismo criterio en la base (Prisma y SQL)
// ---------------------------------------------------------------------------

// Apertura, regularización y cierre, como tipoAsiento() de contabilidadDatos.service:
// por el origen o, en los asientos antiguos, por el principio del concepto.
const ORIGENES_ESPECIALES = ['APERTURA', 'APERTURA_AJUSTE', 'REGULARIZACION', 'CIERRE', 'CIERRE_AUTOMATICO', 'HISTORICO_APERTURA', 'HISTORICO_REGULARIZACION', 'HISTORICO_CIERRE'];
/** Los que no van en el grupo aunque lleven una cuenta de sueldos (como en esAsientoDeNomina). */
const ORIGENES_FUERA_DEL_GRUPO = [...ORIGENES_ESPECIALES, ORIGEN_SEG_SOCIAL];
const CONCEPTOS_ESPECIALES = ['apertura ejercicio', 'regularizacion ejercicio', 'regularización ejercicio', 'cierre ejercicio', 'cierre contable'];

const TIPOS = [...TIPOS_ASIENTO_NOMINA] as string[];

const lineaDe = (cuentas: string[]): Prisma.JournalEntryLineWhereInput => ({ OR: cuentas.map((c) => ({ accountCode: { startsWith: c } })) });
const lineaDeSueldosWhere = () => lineaDe(CUENTAS_DE_SUELDOS);

function fueraDelGrupoWhere(): Prisma.JournalEntryWhereInput {
  // En TiDB la comparación distingue mayúsculas: el concepto, en minúsculas, con la inicial mayúscula y en
  // MAYÚSCULAS. Y Prisma no tiene TRIM: cada uno, también con un espacio delante (con dos o más no se reconoce).
  const conceptos = CONCEPTOS_ESPECIALES.flatMap((c) => [c, c.charAt(0).toUpperCase() + c.slice(1), c.toUpperCase()]).flatMap((c) => [c, ` ${c}`]);
  return {
    OR: [
      { origen: { in: ORIGENES_FUERA_DEL_GRUPO } },
      { AND: [{ NOT: { origen: { startsWith: 'HISTORICO' } } }, { OR: conceptos.map((c) => ({ descripcion: { startsWith: c } })) }] },
    ],
  };
}

/** Condición de Prisma sobre JournalEntry: los asientos de nómina. */
export function whereAsientoDeNomina(): Prisma.JournalEntryWhereInput {
  return { OR: [{ invoiceType: { in: TIPOS } }, { origen: { in: TIPOS } }, { AND: [{ NOT: fueraDelGrupoWhere() }, { lineas: { some: lineaDeSueldosWhere() } }] }] };
}

/** Condición de Prisma sobre JournalEntry: esAsientoMixto(). */
export function whereAsientoMixto(): Prisma.JournalEntryWhereInput {
  return {
    AND: [
      { OR: [{ invoiceType: null }, { invoiceType: { notIn: TIPOS } }] },
      { origen: { notIn: TIPOS } },
      { NOT: fueraDelGrupoWhere() },
      { lineas: { some: lineaDeSueldosWhere() } },
      { lineas: { some: lineaDe(CUENTAS_AJENAS) } },
    ],
  };
}

/**
 * Condición de Prisma sobre JournalEntry: los que NO son de nómina. No vale
 * `NOT: whereAsientoDeNomina()`: con invoiceType a null la base responde null y
 * se perderían los asientos manuales y los de la gestoría.
 */
export function whereNoAsientoDeNomina(): Prisma.JournalEntryWhereInput {
  return {
    AND: [
      { OR: [{ invoiceType: null }, { invoiceType: { notIn: TIPOS } }] },
      { origen: { notIn: TIPOS } },
      { OR: [fueraDelGrupoWhere(), { lineas: { none: lineaDeSueldosWhere() } }] },
    ],
  };
}

/**
 * Lo que hay que leer para agrupar: los asientos de nómina (de esos estados, si
 * se dan) y las aperturas contabilizadas, que parten el mes. Sin ellas, el mismo
 * id «nominas-...» llevaría importes distintos según la pantalla. Las aperturas,
 * como en ultimaAperturaHasta (informesContables.service).
 */
export function whereParaAgrupar(estados?: string[]): Prisma.JournalEntryWhereInput {
  return {
    OR: [
      { AND: [whereAsientoDeNomina(), estados?.length ? { estado: { in: estados } } : {}] },
      { AND: [{ estado: 'POSTED', OR: [{ origen: { in: ['APERTURA', 'APERTURA_AJUSTE', 'HISTORICO_APERTURA'] } }, { descripcion: { contains: 'pertura' } }] }, whereNoAsientoDeNomina()] },
    ],
  };
}

/**
 * La misma condición en SQL, con el asiento en el alias `e`. Nunca da null: se
 * puede negar con NOT. Mira todas las líneas del asiento, no solo la de la fila.
 */
export function sqlAsientoDeNomina(): Prisma.Sql {
  const conceptos = Prisma.join(CONCEPTOS_ESPECIALES.map((c) => Prisma.sql`LOWER(TRIM(e.descripcion)) LIKE ${`${c}%`}`), ' OR ');
  const cuentas = Prisma.join(CUENTAS_DE_SUELDOS.map((c) => Prisma.sql`ls.accountCode LIKE ${`${c}%`}`), ' OR ');
  return Prisma.sql`(COALESCE(e.invoiceType, '') IN (${Prisma.join(TIPOS)}) OR COALESCE(e.origen, '') IN (${Prisma.join(TIPOS)})
    OR (NOT (COALESCE(e.origen, '') IN (${Prisma.join(ORIGENES_FUERA_DEL_GRUPO)}) OR (COALESCE(e.origen, '') NOT LIKE 'HISTORICO%' AND (${conceptos})))
      AND EXISTS (SELECT 1 FROM JournalEntryLine ls WHERE ls.entryId = e.id AND (${cuentas}))))`;
}

/** Las líneas de una cuenta de sueldos en SQL (alias `l`): las que cuentaAgregada() funde. */
export function sqlEsCuentaDeSueldos(): Prisma.Sql {
  return Prisma.sql`(${Prisma.join(CUENTAS_DE_SUELDOS.map((c) => Prisma.sql`l.accountCode LIKE ${`${c}%`}`), ' OR ')})`;
}

/** Su nombre oficial en SQL (nombreOficial). Solo vale en las líneas de sqlEsCuentaDeSueldos(). */
export function sqlNombreDeSueldos(): Prisma.Sql {
  return Prisma.sql`(CASE LEFT(l.accountCode, 3) ${Prisma.join(CUENTAS_DE_SUELDOS.map((c) => Prisma.sql`WHEN ${c} THEN ${nombreOficial(c)}`), ' ')} ELSE '' END)`;
}
