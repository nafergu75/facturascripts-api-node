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
export const claveActivo = (a: { descripcion: string; cuentaBien: string }) => `${a.descripcion.trim().toLowerCase()}|${a.cuentaBien}`;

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
  valorResidual: true,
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
  coeficiente: unknown;
  valorResidual: unknown;
  fechaBaja: string | null;
  dotaciones: Array<{ id: string }>;
}
export const ARREGLAR_BIEN_DE_BAJA = 'En Contabilidad > Inmovilizado, marca «Ver también los dados de baja» y corrige su ficha para que coincida (o cámbiale el nombre, si el del fichero es otro bien)';

/**
 * Que fila del fichero es cada bien de antes, uno a uno (puede haber varios con el mismo nombre y la
 * misma cuenta: se distinguen por su fecha de alta). Ver `emparejarIguales`.
 *  - siguen: se quedan como estan, sin crear su fila;
 *  - rehechos: en uso; se crea su fila y ellos se retiran. `seguro`: si no hay duda de que es la suya; `perdidos`:
 *    si no la hay, que datos tenia alguno de los que se confunden;
 *  - cambian: tienen amortizacion y el fichero ya no los trae igual;
 *  - deBaja: de baja, y sobra una fila que puede ser suya: se crearia otra vez en uso.
 */
export function emparejarActivos<T extends ActivoPrevio>(previos: T[], filas: ActivoNuevo[] | null, ejercicio: number) {
  const r = { siguen: [] as Array<{ id: string; fila: number | null }>, rehechos: [] as Array<{ id: string; fila: number; seguro: boolean; perdidos: { coeficiente: boolean; valorResidual: boolean } }>, cambian: [] as T[], deBaja: [] as T[] };
  if (!filas) {
    r.siguen.push(...previos.filter(noSeRehace).map((a) => ({ id: a.id, fila: null })));
    return r;
  }
  const iguales = new Map<string, { bienes: T[]; filas: FilaActivo[] }>();
  for (const a of previos) {
    const clave = claveActivo({ descripcion: a.descripcion, cuentaBien: a.subcuentaBien });
    if (!iguales.has(clave)) iguales.set(clave, { bienes: [], filas: [] });
    iguales.get(clave)!.bienes.push(a);
  }
  filas.forEach((f, fila) => iguales.get(claveActivo(f))?.filas.push({ fila, alta: f.fechaAlta, coste: aCentimos(f.coste), amortizado: aCentimos(f.amortAcumulada) }));
  for (const g of iguales.values()) {
    const x = emparejarIguales(g.bienes, g.filas, ejercicio);
    r.siguen.push(...x.siguen);
    r.rehechos.push(...x.rehechos);
    r.cambian.push(...x.cambian);
    r.deBaja.push(...x.deBaja);
  }
  return r;
}

interface FilaActivo {
  fila: number;
  alta: string | undefined;
  coste: number;
  amortizado: number;
}
const noSeRehace = (a: ActivoPrevio) => a.dotaciones.length > 0 || !!a.fechaBaja;
function contar<X>(xs: Iterable<X>, de: (x: X) => string | undefined): Map<string | undefined, number> {
  const m = new Map<string | undefined, number>();
  for (const x of xs) m.set(de(x), (m.get(de(x)) ?? 0) + 1);
  return m;
}

/**
 * Los bienes y las filas de un mismo nombre y cuenta. Las filas con la fecha de alta de un bien son
 * suyas: si bastan, no mira otras. Si faltan (la gestoria corrigio la fecha, o el fichero no la trae),
 * puede ser una sin fecha, con una que no es de nadie o de las que le sobran a otra fecha.
 * Orden: primero, los que no se pueden rehacer, con amortizacion de este ejercicio o dados de baja
 * en el (el fichero a 31-12 los trae todavia). Despues, los que estan en uso: se retiran y se crean
 * otra vez, pero su fila es suya. Al final, los dados de baja antes.
 * Uno de baja sin amortizar solo coge fila si sobra, contando una para cada uno de los que siguen en uso: si no, es
 * la de uno en uso al que le ha cambiado la amortizacion. Al de baja en este ejercicio, que el fichero tiene que
 * traer, le basta con que sobre entre las de su mismo coste.
 */
function emparejarIguales<T extends ActivoPrevio>(previos: T[], filas: FilaActivo[], ejercicio: number) {
  const delEjercicio = (a: T) => !!a.fechaBaja && a.fechaBaja >= `${ejercicio}-01-01`;
  const turno = (a: T) => (a.dotaciones.length ? 0 : !a.fechaBaja ? 2 : delEjercicio(a) ? 1 : 3);
  const bienes = [0, 1, 2, 3].flatMap((t) => previos.filter((x) => turno(x) === t));
  const libres = [...filas];
  const sinFila = new Set(bienes);
  const suFila = new Map<T, FilaActivo>();
  const coger = (a: T, n: FilaActivo) => {
    libres.splice(libres.indexOf(n), 1);
    sinFila.delete(a);
    suFila.set(a, n);
  };
  const mismoCoste = (a: T, n: FilaActivo) => n.coste === aCentimos(Number(a.coste));
  const exacta = (a: T, n: FilaActivo) => mismoCoste(a, n) && n.amortizado === aCentimos(Number(a.amortAcumuladaInicial));
  /** Las filas que pueden ser de ese bien, las de su fecha primero, y cuantas de ellas hacen falta para otros. */
  const posibles = (a: T) => {
    const piden = contar(sinFila, (x) => x.fechaAlta);
    const enUso = contar([...sinFila].filter((x) => !noSeRehace(x)), (x) => x.fechaAlta);
    const suyas = { filas: libres.filter((n) => n.alta === a.fechaAlta), ocupadas: enUso.get(a.fechaAlta) ?? 0 };
    if (suyas.filas.length >= piden.get(a.fechaAlta)!) return [suyas];
    const trae = contar(libres, (n) => n.alta);
    const sobran = (fecha: string | undefined) => fecha === undefined || trae.get(fecha)! > (piden.get(fecha) ?? 0);
    const sinLaSuya = [...enUso].reduce((s, [fecha, n]) => s + Math.max(0, n - (trae.get(fecha) ?? 0)), 0);
    const deOtraFecha = [...piden].reduce((s, [fecha, n]) => s + (trae.has(fecha) && sobran(fecha) ? n : 0), 0);
    return [suyas, { filas: libres.filter((n) => n.alta !== a.fechaAlta && sobran(n.alta)), ocupadas: sinLaSuya + deOtraFecha }];
  };
  const sobra = (g: { filas: FilaActivo[]; ocupadas: number }) => g.filas.length > g.ocupadas;

  /** Los que siguen en uso, aun sin fila, con su mismo coste. */
  const enUsoDeSuCoste = (a: T) => [...sinFila].filter((x) => !noSeRehace(x) && aCentimos(Number(x.coste)) === aCentimos(Number(a.coste))).length;
  /** De las filas que pueden ser suyas, hay mas con su coste que bienes en uso con ese coste: una es la suya, aunque falte la de otro. */
  const sobraDeSuCoste = (a: T, grupos = posibles(a)) => delEjercicio(a) && grupos.flatMap((g) => g.filas).filter((n) => mismoCoste(a, n)).length > enUsoDeSuCoste(a);

  // Las que coinciden en todo, tambien en la fecha, antes que las de otra fecha.
  for (const grupos of [1, 2]) {
    for (const a of bienes.filter((x) => sinFila.has(x))) {
      const soloSiSobra = !!a.fechaBaja && !a.dotaciones.length;
      const suyas = posibles(a);
      // Si a nadie mas le falta una con su coste, basta con que sobre alguna, aunque sea de otra fecha.
      const vale = !soloSiSobra || sobraDeSuCoste(a, suyas) || (suyas.some(sobra) && !enUsoDeSuCoste(a));
      const n = suyas.slice(0, grupos).filter((g) => vale || sobra(g)).flatMap((g) => g.filas).find((x) => exacta(a, x));
      if (n) coger(a, n);
    }
  }
  const cambian = bienes.filter((a) => sinFila.has(a) && a.dotaciones.length);
  // Si el fichero ya no lo trae, no hay nada que hacer.
  const deBaja = bienes.filter((a) => sinFila.has(a) && a.fechaBaja && !a.dotaciones.length && (posibles(a).some(sobra) || sobraDeSuCoste(a)));
  // Los que siguen en uso y llegan con otra amortizacion (lo normal en la definitiva). Por vueltas, no bien a
  // bien: el que coincide en fecha y coste elige antes que el que solo coincide en una de las dos cosas.
  const vueltas: Array<(a: T, n: FilaActivo) => boolean> = [(a, n) => n.alta === a.fechaAlta && mismoCoste(a, n), mismoCoste, (a, n) => n.alta === a.fechaAlta, () => true];
  for (const vale of vueltas) {
    for (const a of bienes.filter((x) => sinFila.has(x) && !noSeRehace(x))) {
      const n = posibles(a).flatMap((g) => g.filas).find((x) => vale(a, x));
      if (n) coger(a, n);
    }
  }

  // No hay duda de cual es cual si entre los que se parecen (misma fecha y coste; si no, mismo coste; misma fecha; o
  // los que quedan) no sobran filas entre las que elegir, y nadie cambia o todos llevan los mismos datos.
  const seguros = new Set<T>();
  const datos = (x: T) => `${Number(x.coeficiente)}|${Number(x.valorResidual)}`;
  const parecidos: Array<(fecha: string | undefined, coste: number) => string> = [(f, c) => `${f}|${c}`, (_, c) => `${c}`, (f) => `${f}`, () => ''];
  for (const [i, clase] of parecidos.entries()) {
    const deFila = (n: FilaActivo) => clase(n.alta, n.coste);
    const delGrupo = new Map<string, { bienes: T[]; filas: number }>();
    const deBien = (x: T) => clase(x.fechaAlta, aCentimos(Number(x.coste)));
    // Los de baja sin fila no cuentan (el fichero ya no los trae), salvo que uno sea igual a una de ellas. Los de baja
    // antes de este ejercicio, solo si esa fila la ha cogido uno de otro coste (las dos ultimas clases).
    const cuenta = (x: T) => suFila.has(x) || !x.fechaBaja || ((delEjercicio(x) || i >= 2) && filas.some((n) => exacta(x, n) && deFila(n) === deBien(x)));
    for (const x of bienes.filter((b) => !seguros.has(b) && cuenta(b))) {
      const c = deBien(x);
      if (!delGrupo.has(c)) delGrupo.set(c, { bienes: [], filas: 0 });
      delGrupo.get(c)!.bienes.push(x);
    }
    const yaClaras = new Set([...seguros].map((x) => suFila.get(x)!));
    for (const n of filas) if (!yaClaras.has(n) && delGrupo.has(deFila(n))) delGrupo.get(deFila(n))!.filas++;
    for (const [c, g] of delGrupo) {
      const suya = (x: T) => suFila.has(x) && deFila(suFila.get(x)!) === c;
      const nadieCambia = g.bienes.every((x) => suya(x) && exacta(x, suFila.get(x)!));
      if (g.filas <= g.bienes.length && (nadieCambia || g.bienes.every((x) => datos(x) === datos(g.bienes[0])))) g.bienes.filter(suya).forEach((x) => seguros.add(x));
    }
  }
  const dudosos = bienes.filter((x) => !noSeRehace(x) && !seguros.has(x));
  const perdidos = { coeficiente: dudosos.some((x) => Number(x.coeficiente) > 0), valorResidual: dudosos.some((x) => Number(x.valorResidual) > 0) };
  const parejas = bienes.filter((a) => suFila.has(a)).map((a) => ({ a, id: a.id, fila: suFila.get(a)!.fila }));
  return {
    siguen: parejas.filter(({ a }) => noSeRehace(a)).map(({ id, fila }) => ({ id, fila })),
    rehechos: parejas.filter(({ a }) => !noSeRehace(a)).map(({ a, id, fila }) => ({ id, fila, seguro: seguros.has(a), perdidos })),
    cambian,
    deBaja,
  };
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

    const activos = await prisma.activoFijo.findMany({ where: { companyId: e.companyId, cargaId: { in: cargas }, ...ACTIVOS_DE_ANTES }, select: CAMPOS_ACTIVO_PREVIO, orderBy: { id: 'asc' } });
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
