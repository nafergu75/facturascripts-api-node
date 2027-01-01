/**
 * Repetir la carga (otra provisional o la definitiva, cuando la gestoria
 * cierre de verdad): que cambia frente a la carga vigente y como se aplica.
 *
 *  - Comparacion por subcuenta de la apertura vigente con la nueva: lo que
 *    tenia, lo que trae y la diferencia, y si la subcuenta ya tiene apuntes de
 *    2027.
 *  - La apertura se REEMPLAZA (se anula y se pone la nueva) si enero de 2027
 *    esta abierto. Si esta bloqueado (por ejemplo, con el 303 del 1T ya
 *    presentado), va un asiento COMPLEMENTARIO de apertura (APAJ) solo con las
 *    diferencias, con un motivo; y no puede tocar el IVA (472 y 477).
 *  - Los bancos (572) no pueden cambiar: el saldo a 31-12 es un hecho.
 *  - Facturas pendientes con cobros o pagos de 2027, o con abonos del proveedor
 *    ya descontados: siguen si la nueva cartera las trae igual; si desaparecen
 *    o cambian, error con la lista. Si la carga no trae cartera, siguen (tambien
 *    las que ya estaban en Ventas o Compras, para no perder el enlace) y el
 *    «Saldo sin detalle» es solo lo que les falta hasta el saldo de la apertura.
 *  - Bienes con amortizacion apuntada en 2027, o dados de baja: igual.
 */
import { prisma, type TransaccionBD } from '../../config/database';
import { FILTRO_ASIENTOS_APERTURA } from '../../domain/asientosCierre';
import { aCentimos, importeTexto } from '../../utils/money';
import { rangoEjercicio } from '../puestaEnMarcha/asientosEnBloque';
import { partidasConMovimientos } from './partidas.service';

const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
export const lista = (xs: string[]) => (xs.length > 10 ? `${xs.slice(0, 10).join(', ')} y ${xs.length - 10} más` : xs.join(', '));

export type ModoApertura = 'NUEVA' | 'REEMPLAZAR' | 'COMPLEMENTARIO';

export interface DiferenciaSubcuenta {
  subcuenta: string;
  nombre: string;
  /** Saldo en la apertura vigente (deudor > 0). */
  anterior: number;
  nuevo: number;
  diferencia: number;
  /** Apuntes de 2027 en esa subcuenta, sin contar la apertura. */
  movimientos2027: number;
}

export interface AnalisisRepeticion {
  modo: ModoApertura;
  /** Solo las subcuentas que cambian. */
  comparacion: DiferenciaSubcuenta[];
  /** Lineas del asiento complementario (modo COMPLEMENTARIO). */
  ajuste: Array<{ cuenta: string; nombre: string; debe: number; haber: number }>;
  /** Partidas de la carga vigente con cobros o pagos que siguen (la nueva cartera las trae igual). */
  partidasMantenidas: Array<{ id: string; clave: string; subcuenta: string; documento: string; pendiente: number; moneda: string; sinDetalle: boolean }>;
  /** Bienes de la carga vigente con amortizacion apuntada, o ya dados de baja, que siguen igual. `fila`: cual es de los `activos` nuevos (null si no trae). */
  activosMantenidos: Array<{ id: string; fila: number | null }>;
  errores: string[];
}

export const clavePartida = (p: { tipo: string; subcuenta: string; documento: string }) => `${p.tipo}|${p.subcuenta}|${p.documento}`;
const claveActivo = (a: { descripcion: string; cuentaBien: string }) => `${a.descripcion.trim().toLowerCase()}|${a.cuentaBien}`;

/** Bienes de cargas anteriores que cuentan al repetirla: los que estan en uso y los dados de baja (no los que retiro otra carga). */
export const ACTIVOS_DE_ANTES = { OR: [{ activo: true }, { fechaBaja: { not: null } }] };
export const CAMPOS_ACTIVO_PREVIO = {
  id: true,
  cargaId: true,
  descripcion: true,
  subcuentaBien: true,
  fechaAlta: true,
  coste: true,
  amortAcumuladaInicial: true,
  coeficiente: true,
  fechaBaja: true,
  dotaciones: { where: { anulada: false }, select: { id: true }, take: 1 },
} as const;
interface ActivoNuevo {
  descripcion: string;
  cuentaBien: string;
  /** Si el fichero la trae. */
  fechaAlta?: string;
  coste: number;
  amortAcumulada: number;
}
interface ActivoPrevio {
  id: string;
  descripcion: string;
  subcuentaBien: string;
  fechaAlta: string;
  coste: unknown;
  amortAcumuladaInicial: unknown;
  fechaBaja: string | null;
  dotaciones: Array<{ id: string }>;
}
export const ARREGLAR_BIEN_DE_BAJA = 'En Contabilidad > Inmovilizado, marca «Ver también los dados de baja» y corrige su ficha para que coincida (o cámbiale el nombre, si el del fichero es otro bien)';

/**
 * Que fila del fichero es cada bien de antes, uno a uno (puede haber dos con el mismo nombre y la
 * misma cuenta). Una fila con la fecha de alta de uno es de ese, no de otro del mismo nombre; las que
 * no traen fecha, o traen una que no es de ninguno, pueden ser de cualquiera que no tenga la suya.
 * Orden: primero, los que no se pueden rehacer, con amortizacion de este ejercicio o dados de baja
 * en el (el fichero a 31-12 los trae todavia). Despues, los que estan en uso: se retiran y se crean
 * otra vez, pero su fila es suya. Al final, los dados de baja antes.
 * Uno de baja sin amortizar solo coge fila si sobra, contando una para cada uno de los que siguen
 * en uso: si no, es la de uno en uso al que le ha cambiado la amortizacion.
 *  - siguen: se quedan como estan, sin crear su fila;
 *  - rehechos: en uso; se crea su fila y ellos se retiran;
 *  - cambian: tienen amortizacion y el fichero ya no los trae igual;
 *  - deBaja: de baja, y sobra una fila que puede ser suya: se crearia otra vez en uso.
 */
export function emparejarActivos<T extends ActivoPrevio>(previos: T[], filas: ActivoNuevo[] | null, ejercicio: number) {
  const noSeRehace = (a: T) => a.dotaciones.length > 0 || !!a.fechaBaja;
  if (!filas) return { siguen: previos.filter(noSeRehace).map((a) => ({ id: a.id, fila: null as number | null })), rehechos: [], cambian: [] as T[], deBaja: [] as T[] };
  const libres = filas.map((f, fila) => ({ fila, clave: claveActivo(f), alta: f.fechaAlta, coste: aCentimos(f.coste), amortizado: aCentimos(f.amortAcumulada) }));
  type Fila = (typeof libres)[number];
  const clave = (a: T) => claveActivo({ descripcion: a.descripcion, cuentaBien: a.subcuentaBien });
  const sinFila = new Set(previos);
  const conSuFecha = (n: Fila, a: T) => n.clave === clave(a) && n.alta === a.fechaAlta;
  const suyas = (a: T) => libres.filter((n) => conSuFecha(n, a));
  /** Las filas que pueden ser de ese bien, las de su fecha primero, y cuantas hacen falta para los que siguen en uso. */
  const posibles = (a: T) => {
    const enUso = [...sinFila].filter((x) => !noSeRehace(x) && clave(x) === clave(a));
    const conFecha = (fecha: string) => enUso.filter((x) => x.fechaAlta === fecha);
    const sinLaSuya = [...new Set(enUso.map((x) => x.fechaAlta))].reduce((n, fecha) => n + Math.max(0, conFecha(fecha).length - suyas(conFecha(fecha)[0]).length), 0);
    return [
      { filas: suyas(a), ocupadas: conFecha(a.fechaAlta).length },
      { filas: libres.filter((n) => n.clave === clave(a) && ![...sinFila].some((x) => conSuFecha(n, x))), ocupadas: sinLaSuya },
    ];
  };
  const sobra = (g: { filas: Fila[]; ocupadas: number }) => g.filas.length > g.ocupadas;
  const turno = (a: T) => (a.dotaciones.length ? 0 : !a.fechaBaja ? 2 : a.fechaBaja >= `${ejercicio}-01-01` ? 1 : 3);
  const orden = [0, 1, 2, 3].flatMap((t) => previos.filter((x) => turno(x) === t));
  const siguen: Array<{ id: string; fila: number | null }> = [];
  const rehechos: Array<{ id: string; fila: number }> = [];
  const coger = (a: T, n: Fila) => {
    libres.splice(libres.indexOf(n), 1);
    sinFila.delete(a);
    (noSeRehace(a) ? siguen : rehechos).push({ id: a.id, fila: n.fila });
  };
  for (const a of orden) {
    const deBaja = !!a.fechaBaja && !a.dotaciones.length;
    const n = posibles(a)
      .filter((g) => !deBaja || sobra(g))
      .flatMap((g) => g.filas)
      .find((x) => x.coste === aCentimos(Number(a.coste)) && x.amortizado === aCentimos(Number(a.amortAcumuladaInicial)));
    if (n) coger(a, n);
  }
  const cambian = orden.filter((a) => sinFila.has(a) && a.dotaciones.length);
  // Si el fichero ya no lo trae, no hay nada que hacer.
  const deBaja = orden.filter((a) => sinFila.has(a) && a.fechaBaja && !a.dotaciones.length && posibles(a).some(sobra));
  // Los que siguen en uso y llegan con otra amortizacion (lo normal en la definitiva): su fila es la de su fecha o, si no, la de su coste.
  for (const a of orden.filter((x) => sinFila.has(x) && !noSeRehace(x))) {
    const filasDeA = posibles(a).flatMap((g) => g.filas);
    const n = filasDeA.find((x) => x.alta === a.fechaAlta && x.coste === aCentimos(Number(a.coste))) ?? filasDeA.find((x) => x.coste === aCentimos(Number(a.coste))) ?? filasDeA[0];
    if (n) coger(a, n);
  }
  return { siguen, rehechos, cambian, deBaja };
}

/**
 * La carga vigente y las que sustituyo. Una carga sin saldos, sin cartera o sin
 * inmovilizado deja lo de la anterior como estaba y a su nombre: al repetir otra
 * vez hay que mirar todas, o esas facturas pendientes y esos bienes se duplican.
 */
export async function cargasAnteriores(db: TransaccionBD | typeof prisma, companyId: string, ejercicio: number): Promise<string[]> {
  const cargas = await db.cargaArranque.findMany({ where: { companyId, ejercicio, estado: { in: ['CONFIRMADA', 'SUSTITUIDA'] } }, select: { id: true } });
  return cargas.map((c) => c.id);
}

/** Lo que pasa a la carga nueva y no estaba en la vigente, por la carga en la que estaba (para deshacer). */
export function deOtrasCargas(filas: Array<{ id: string; cargaId: string | null }>, vigenteId: string): Array<{ cargaId: string; ids: string[] }> {
  const m = new Map<string, string[]>();
  for (const f of filas) if (f.cargaId && f.cargaId !== vigenteId) m.set(f.cargaId, [...(m.get(f.cargaId) ?? []), f.id]);
  return [...m].map(([cargaId, ids]) => ({ cargaId, ids }));
}

interface Entrada {
  companyId: string;
  ejercicio: number;
  vigente: { id: string; version: number } | null;
  /** Lineas de la apertura nueva (null si la carga no trae saldos). */
  apertura: Array<{ cuenta: string; nombre: string; debe: number; haber: number }> | null;
  /** Hay apertura del ejercicio ya puesta (de una carga o de la puesta en marcha). */
  hayAperturaPrevia: boolean;
  eneroNoAbierto: boolean;
  motivoAjuste: string | null;
  /** Partidas nuevas (null si la carga no trae cartera). */
  partidas: Array<{ tipo: string; subcuenta: string; documento: string; pendiente: number }> | null;
  /** Bienes nuevos (null si la carga no trae inmovilizado o se deja fuera). */
  activos: ActivoNuevo[] | null;
}

export async function analizarRepeticion(e: Entrada): Promise<AnalisisRepeticion> {
  const errores: string[] = [];
  const out: AnalisisRepeticion = { modo: 'NUEVA', comparacion: [], ajuste: [], partidasMantenidas: [], activosMantenidos: [], errores };
  const anio = e.ejercicio - 1;

  // Apertura: reemplazar o complementario.
  if (e.apertura && e.eneroNoAbierto) {
    if (!e.vigente) {
      errores.push(`Enero de ${e.ejercicio} está bloqueado: la apertura del 1-1-${e.ejercicio} no se puede poner ni cambiar. Desbloquéalo en Configuración > Ejercicios y periodos.`);
    } else out.modo = 'COMPLEMENTARIO';
  } else if (e.apertura && e.hayAperturaPrevia) out.modo = 'REEMPLAZAR';

  if (e.vigente && e.apertura) {
    const previas = await prisma.journalEntryLine.findMany({
      where: { companyId: e.companyId, entry: { estado: 'POSTED', ...FILTRO_ASIENTOS_APERTURA, fecha: rangoEjercicio(e.ejercicio) } },
      select: { accountCode: true, accountName: true, debe: true, haber: true },
    });
    const antes = new Map<string, { saldo: number; nombre: string }>();
    for (const l of previas) {
      const x = antes.get(l.accountCode) ?? { saldo: 0, nombre: l.accountName };
      x.saldo = r2(x.saldo + Number(l.debe) - Number(l.haber));
      antes.set(l.accountCode, x);
    }
    const ahora = new Map<string, { saldo: number; nombre: string }>();
    for (const l of e.apertura) {
      const x = ahora.get(l.cuenta) ?? { saldo: 0, nombre: l.nombre };
      x.saldo = r2(x.saldo + l.debe - l.haber);
      ahora.set(l.cuenta, x);
    }
    const codigos = [...new Set([...antes.keys(), ...ahora.keys()])].sort();
    const cambian = codigos.filter((c) => aCentimos(antes.get(c)?.saldo ?? 0) !== aCentimos(ahora.get(c)?.saldo ?? 0));
    const usados = cambian.length
      ? await prisma.journalEntryLine.groupBy({
          by: ['accountCode'],
          where: { companyId: e.companyId, accountCode: { in: cambian }, entry: { estado: 'POSTED', fecha: rangoEjercicio(e.ejercicio), NOT: FILTRO_ASIENTOS_APERTURA } },
          _count: { _all: true },
        })
      : [];
    const movs = new Map(usados.map((u) => [u.accountCode, u._count._all]));
    out.comparacion = cambian.map((c) => {
      const anterior = antes.get(c)?.saldo ?? 0;
      const nuevo = ahora.get(c)?.saldo ?? 0;
      return { subcuenta: c, nombre: ahora.get(c)?.nombre || antes.get(c)?.nombre || '', anterior, nuevo, diferencia: r2(nuevo - anterior), movimientos2027: movs.get(c) ?? 0 };
    });
    const bancos = out.comparacion.filter((d) => d.subcuenta.startsWith('572'));
    if (bancos.length) {
      errores.push(
        `El saldo de los bancos a 31-12-${anio} no puede cambiar de una carga a otra (es lo que dice el banco): ${lista(bancos.map((d) => `${d.subcuenta} (${importeTexto(d.anterior)} y ahora ${importeTexto(d.nuevo)})`))}. Uno de los dos ficheros está mal: revísalo con la gestoría.`,
      );
    }
    if (out.modo === 'COMPLEMENTARIO') {
      const iva = out.comparacion.filter((d) => /^47[27]/.test(d.subcuenta));
      if (iva.length) {
        errores.push(
          `Enero de ${e.ejercicio} está bloqueado y la diferencia toca el IVA (${lista(iva.map((d) => d.subcuenta))}): no se puede ajustar sin cambiar el 303 ya presentado. Consúltalo con la gestoría.`,
        );
      }
      if (!e.motivoAjuste) {
        errores.push(`Enero de ${e.ejercicio} está bloqueado: la diferencia irá en un asiento de ajuste de la apertura (1-1-${e.ejercicio}). Escribe el motivo del ajuste (queda guardado).`);
      }
      out.ajuste = out.comparacion
        .filter((d) => aCentimos(d.diferencia) !== 0)
        .map((d) => ({ cuenta: d.subcuenta, nombre: d.nombre, debe: d.diferencia > 0 ? d.diferencia : 0, haber: d.diferencia < 0 ? -d.diferencia : 0 }));
    }
  }

  if (e.vigente) {
    const cargas = await cargasAnteriores(prisma, e.companyId, e.ejercicio);
    // Facturas pendientes de la carga vigente (o de una anterior que siguen) con cobros o pagos de 2027, o con abonos ya descontados.
    const partidas = await prisma.partidaPendiente.findMany({
      where: { companyId: e.companyId, cargaId: { in: cargas }, estado: { not: 'ANULADA' } },
      select: { id: true, tipo: true, subcuenta: true, numeroDocumento: true, importePendiente: true, moneda: true, sinDetalle: true, incomeInvoiceId: true, expenseInvoiceId: true },
    });
    const movimientos = await partidasConMovimientos(prisma, e.companyId, partidas.map((p) => p.id));
    const nuevas = new Map((e.partidas ?? []).map((p) => [clavePartida(p), p]));
    const problemas: string[] = [];
    const dobles: string[] = [];
    let conAbonos = false;
    // Sin cartera, las que ya estaban en Ventas o Compras siguen si su cuenta tiene saldo: sin el enlace se podrian pagar por los dos sitios.
    const conSaldo = new Map<string, number>();
    for (const l of e.apertura ?? []) conSaldo.set(l.cuenta, r2((conSaldo.get(l.cuenta) ?? 0) + l.debe - l.haber));
    const enlazadas = e.partidas ? [] : partidas.filter((x) => !movimientos.has(x.id) && (x.incomeInvoiceId || x.expenseInvoiceId) && aCentimos(conSaldo.get(x.subcuenta) ?? 0) !== 0);
    for (const p of [...partidas.filter((x) => movimientos.has(x.id)), ...enlazadas]) {
      const clave = clavePartida({ tipo: p.tipo, subcuenta: p.subcuenta, documento: p.numeroDocumento });
      const n = nuevas.get(clave);
      if (!e.partidas || (n && aCentimos(n.pendiente) === aCentimos(Number(p.importePendiente)))) {
        // Copias de una misma factura en dos cargas (fallo antiguo): solo puede seguir una.
        if (out.partidasMantenidas.some((x) => x.clave === clave)) {
          if (movimientos.has(p.id)) dobles.push(`${p.numeroDocumento} (${p.subcuenta})`);
          continue;
        }
        out.partidasMantenidas.push({ id: p.id, clave, subcuenta: p.subcuenta, documento: p.numeroDocumento, pendiente: Number(p.importePendiente), moneda: p.moneda, sinDetalle: p.sinDetalle });
        continue;
      }
      const abonos = movimientos.get(p.id)!.abonos;
      if (aCentimos(abonos) !== 0) conAbonos = true;
      const descontado = aCentimos(abonos) !== 0 ? `, con ${importeTexto(Math.abs(abonos))} descontados con abonos` : '';
      problemas.push(`${p.numeroDocumento} (${p.subcuenta})${n ? `: pendiente ${importeTexto(Number(p.importePendiente))} y ahora ${importeTexto(n.pendiente)}` : ': ya no está'}${descontado}`);
    }
    if (problemas.length) {
      const que = conAbonos ? 'cobros, pagos o abonos descontados' : 'cobros o pagos';
      const anular = conAbonos
        ? 'Anula antes esos cobros o pagos, y la aplicación de los abonos en su ficha de Compras («Aplicado a otras facturas»)'
        : 'Anula antes esos cobros o pagos';
      errores.push(
        `${problemas.length === 1 ? `Una factura pendiente que ya tiene ${que} de ${e.ejercicio} cambia` : `${problemas.length} facturas pendientes que ya tienen ${que} de ${e.ejercicio} cambian`} en la cartera nueva: ${lista(problemas)}. ${anular}, o pide a la gestoría que la cartera las traiga igual.`,
      );
    }

    if (dobles.length) {
      errores.push(
        `${lista(dobles)} ${dobles.length === 1 ? 'está' : 'están'} dos veces en las facturas pendientes, con cobros, pagos o abonos en las dos: anula los de una de ellas (Cobros y pagos) antes de repetir la carga.`,
      );
    }

    const activos = await prisma.activoFijo.findMany({ where: { companyId: e.companyId, cargaId: { in: cargas }, ...ACTIVOS_DE_ANTES }, select: CAMPOS_ACTIVO_PREVIO });
    const bienes = emparejarActivos(activos, e.activos, e.ejercicio);
    out.activosMantenidos.push(...bienes.siguen);
    const cambian = bienes.cambian.map((a) => a.descripcion);
    const deBaja = bienes.deBaja.map((a) => a.descripcion);
    if (deBaja.length) {
      errores.push(
        `${deBaja.length === 1 ? `Un bien que ya está de baja viene` : `${deBaja.length} bienes que ya están de baja vienen`} con otro coste u otra amortización en el inmovilizado nuevo: ${lista(deBaja)}. ${ARREGLAR_BIEN_DE_BAJA}, o pide a la gestoría que lo traiga igual.`,
      );
    }
    if (cambian.length) {
      errores.push(
        `${cambian.length === 1 ? 'Un bien que ya tiene amortización apuntada en ' + e.ejercicio + ' cambia' : `${cambian.length} bienes que ya tienen amortización apuntada en ${e.ejercicio} cambian`} en el inmovilizado nuevo: ${lista(cambian)}. Anula antes esa amortización (Contabilidad > Inmovilizado) o pide a la gestoría que los traiga igual.`,
      );
    }
  }
  return out;
}
