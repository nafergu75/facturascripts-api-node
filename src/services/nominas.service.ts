/**
 * Nominas (nivel A: registro contable; la gestoria las calcula).
 *
 *  - Una nomina por trabajador, mes y tipo (tabla Nomina), a mano o importada
 *    del Excel que manda la gestoria cada mes (services/nominas/lector.ts). La
 *    vista previa no guarda nada en el servidor: la confirmacion vuelve a
 *    recibir el fichero (o las filas ya revisadas) y lo valida todo otra vez.
 *  - Al importar se dan de alta los trabajadores nuevos (por NIF). Reimportar
 *    un mes sustituye las nominas en BORRADOR (o ANULADAS); las CONTABILIZADAS
 *    se rechazan: hay que anularlas antes.
 *  - Contabilizar crea UN ASIENTO POR NOMINA (por trabajador y mes), con la
 *    subcuenta 465 propia del trabajador para el liquido. Todo en una
 *    transaccion, con el periodo abierto y comprobando debe = haber.
 *  - Anular: si el periodo del asiento esta abierto, el asiento pasa a
 *    REVERSED; si esta cerrado, se hace un contraasiento con la fecha de
 *    anulacion (como los cobros). La nomina vuelve a BORRADOR (o queda ANULADA).
 *  - El resumen mensual antiguo (NominaResumen, solo totales) ya no se graba:
 *    GET /nominas/resumen se calcula con las nominas por trabajador.
 *  - Despues: pago de los liquidos (PAGADA), seguros sociales, 111 y 190 por
 *    fecha de pago, PDF e informes en services/nominas/ (tesoreria.ts,
 *    segurosSociales.ts, fiscal.ts, modelo190.ts, documentos.ts, informes.ts).
 *    Ver docs/ADR-004-nominas-fuente-fiscal.md.
 */
import { randomUUID } from 'crypto';
import * as XLSX from 'xlsx';
import { Prisma } from '@prisma/client';
import { prisma, type TransaccionBD } from '../config/database';
import { badRequest, conflict, notFound } from '../utils/http-errors';
import { aCentimos } from '../utils/money';
import { hoyEspana } from '../utils/fechas';
import {
  CAMPOS_IMPORTE,
  ESTADOS_CONTABILIZADOS,
  type CuadreNomina,
  type ImportesNomina,
  type NominaDTO,
  type NominaResumen,
} from '../domain/nominas.model';
import { crearAsientoConApuntes } from './asientos.service';
import { registrarAuditoriaEnTransaccion } from './auditoria.service';
import { comprobarFechaAbierta } from './cobrosPagos.service';
import { bloquearYComprobarFechaAbierta, estadoPeriodoEnFecha, fechaAbierta, prepararBloqueoFecha } from './periodos.service';
import { nombreCompleto } from './empleados.service';
import {
  conceptoAsientoNomina,
  cuadreNomina,
  fmtEuros,
  generarAsientoNomina,
  mensajeDescuadre,
  siguienteSubcuenta465,
  ultimoDiaMes,
} from './nominas/calculo';
import {
  ETIQUETAS_CAMPOS,
  marcarRepetidas,
  TITULOS_PLANTILLA,
  type FilaNomina,
  type LecturaNominas,
} from './nominas/lector';
import { nominaActualizarSchema, nominaCrearSchema, parsear, type NominaActualizar } from './nominas/esquemas';
import { cifrarNaf } from './nominas/cifradoEmpleado';
import { consultor111, textoTrimestre, trimestre111 } from './nominas/tesoreria';
import { coberturaSegurosSociales } from './nominas/segurosSociales';
import {
  asegurarCuentasNominas,
  asegurarSubcuenta465,
  cuentasNominasEmpresa,
  prepararPlanEmpresa,
  subcuentas465Ocupadas,
  type TrabajadorPlan,
} from './nominas/plan';

const round2 = (n: number): number => Math.round((n + Number.EPSILON) * 100) / 100;
const mm = (mes: number) => String(mes).padStart(2, '0');
const periodoTexto = (ejercicio: number, mes: number) => `${mm(mes)}/${ejercicio}`;

/** Tiempo maximo de las transacciones de nominas (un mes con muchos trabajadores son muchas escrituras). */
const OPCIONES_TX = { timeout: 120_000, maxWait: 15_000 };
/**
 * READ COMMITTED para la edicion, que bloquea la nomina y despues la relee: en TiDB, con el
 * aislamiento por defecto, leeria la foto del inicio de la transaccion y no lo que otra edicion
 * acaba de confirmar (mismo motivo que AISLAMIENTO_GASTO).
 */
const AISLAMIENTO_EDICION = { ...OPCIONES_TX, isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted };

/** Reintenta si dos procesos a la vez chocan en un indice unico (numero de asiento, subcuenta...). */
async function conReintento<T>(fn: () => Promise<T>): Promise<T> {
  for (let intento = 0; ; intento++) {
    try {
      return await fn();
    } catch (e) {
      const repetido = e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002';
      if (!repetido || intento >= 3) throw e;
    }
  }
}

// ---------------------------------------------------------------------------
// Rastro (auditoria)
// ---------------------------------------------------------------------------

/**
 * D37: quien hace la operacion. Con `userId`, el rastro se escribe DENTRO de la transaccion de la
 * operacion: si no se puede grabar, no queda hecha. Sin el (llamadas internas), no hay fila.
 */
export interface ActorNominas {
  userId?: string;
}

/**
 * Campos de una nomina cuyo cambio queda en la auditoria (importes y lo que decide el 111 y el 190).
 *
 * Se guardan CON SU VALOR (alta) y con antes y despues (edicion), a proposito: la finalidad es fiscal,
 * poder reconstruir lo que entro en el modelo 111 y en el 190 de cada periodo. Quitar solo el
 * porcentaje no protegeria nada (con el bruto y la retencion se calcula) y quitar los importes
 * dejaria sin rastro los cambios que mueven esos modelos. Decision del propietario (27-12-2026).
 *
 * No confundir con la ficha del trabajador (empleados.service.ts, SIN_DETALLE): alli el % de IRPF,
 * la situacion familiar y la discapacidad quedan solo por nombre de campo, porque un cambio en
 * ellos revela algo de la persona.
 *
 * Proteccion: estas filas no salen por la API (la consulta del administrador, GET /auditoria, exige
 * admin:empresa y devuelve las filas SIN el meta) y no hay exportacion del meta. Si algun dia se
 * anade una, tiene que seguir restringida por rol.
 *
 * Plazo de conservacion (criterio del propietario, pendiente de validar con la asesoria): cuatro
 * anos desde el fin del plazo de declaracion de cada ejercicio (el de prescripcion tributaria);
 * despues, borrado o anonimizacion del meta. Hoy NO hay ninguna tarea que lo haga: es un pendiente,
 * y cuando se haga sera un script que el propietario lanza en produccion, no algo automatico.
 */
const CAMPOS_AUDITADOS = [
  'ejercicio',
  'mes',
  'tipo',
  'ejercicioDevengo',
  'fechaPago',
  'brutoDinerario',
  'dietasExentas',
  'especieValoracion',
  'ingresoACuenta',
  'ingresoACuentaRepercutido',
  'indemnizacionExenta',
  'indemnizacionSujeta',
  'ssTrabajador',
  'irpf',
  'porcentajeIrpf',
  'anticipos',
  'embargos',
  'otrasDeducciones',
  'liquido',
  'ssEmpresa',
] as const;

/** Lo que cambia entre dos versiones de una nomina: { campo: { antes, despues } }. */
export function cambiosNomina(antes: Partial<NominaDTO>, despues: Partial<NominaDTO>): Record<string, { antes: unknown; despues: unknown }> {
  const out: Record<string, { antes: unknown; despues: unknown }> = {};
  for (const k of CAMPOS_AUDITADOS) {
    const a = antes[k] ?? null;
    const d = despues[k] ?? null;
    if (a !== d) out[k] = { antes: a, despues: d };
  }
  return out;
}

// ---------------------------------------------------------------------------
// DTO
// ---------------------------------------------------------------------------

type FilaNominaBD = Awaited<ReturnType<typeof prisma.nomina.findFirstOrThrow>>;
type EmpleadoBD = Awaited<ReturnType<typeof prisma.empleado.findFirstOrThrow>>;

function importesDe(n: Record<string, unknown>): ImportesNomina {
  const out = { ingresoACuentaRepercutido: n.ingresoACuentaRepercutido === true } as ImportesNomina;
  for (const k of CAMPOS_IMPORTE) (out as unknown as Record<string, number>)[k] = Number(n[k] ?? 0);
  return out;
}

export function aNominaDTO(n: FilaNominaBD, empleado?: EmpleadoBD | null, asientoNumero?: string | null, asientoPagoNumero?: string | null): NominaDTO {
  const importes = importesDe(n as unknown as Record<string, unknown>);
  return {
    id: n.id,
    companyId: n.companyId,
    empleadoId: n.empleadoId,
    ...(empleado
      ? { empleado: { id: empleado.id, nif: empleado.nif, nombreCompleto: nombreCompleto(empleado), subcuenta465: empleado.subcuenta465, activo: empleado.activo } }
      : {}),
    ejercicio: n.ejercicio,
    mes: n.mes,
    tipo: n.tipo,
    ejercicioDevengo: n.ejercicioDevengo,
    fechaDevengo: n.fechaDevengo,
    fechaPago: n.fechaPago,
    ...importes,
    porcentajeIrpf: n.porcentajeIrpf === null ? null : Number(n.porcentajeIrpf),
    estado: n.estado,
    asientoId: n.asientoId,
    ...(asientoNumero !== undefined ? { asientoNumero } : {}),
    asientoAnulacionId: n.asientoAnulacionId,
    anuladaEn: n.anuladaEn,
    asientoPagoId: n.asientoPagoId,
    ...(asientoPagoNumero !== undefined ? { asientoPagoNumero } : {}),
    cuentaPago: n.cuentaPago,
    loteImportacionId: n.loteImportacionId,
    origen: n.origen,
    observaciones: n.observaciones,
    cuadre: cuadreNomina(importes),
    createdAt: n.createdAt,
    updatedAt: n.updatedAt,
  };
}

async function numerosAsiento(ids: Array<string | null>): Promise<Map<string, string>> {
  const validos = [...new Set(ids.filter((x): x is string => !!x))];
  if (!validos.length) return new Map();
  const filas = await prisma.journalEntry.findMany({ where: { id: { in: validos } }, select: { id: true, numeroAsiento: true } });
  return new Map(filas.map((a) => [a.id, a.numeroAsiento]));
}

// ---------------------------------------------------------------------------
// Consultas
// ---------------------------------------------------------------------------

export interface FiltroNominas {
  ejercicio?: number;
  mes?: number;
  empleadoId?: string;
  estado?: string;
}

export async function listarNominas(companyId: string, filtro: FiltroNominas = {}): Promise<NominaDTO[]> {
  const filas = await prisma.nomina.findMany({
    where: {
      companyId,
      ...(filtro.ejercicio ? { ejercicio: filtro.ejercicio } : {}),
      ...(filtro.mes ? { mes: filtro.mes } : {}),
      ...(filtro.empleadoId ? { empleadoId: filtro.empleadoId } : {}),
      ...(filtro.estado ? { estado: filtro.estado } : {}),
    },
    include: { empleado: true },
    orderBy: [{ ejercicio: 'desc' }, { mes: 'desc' }, { createdAt: 'asc' }],
    take: 5000,
  });
  const numeros = await numerosAsiento(filas.flatMap((f) => [f.asientoId, f.asientoPagoId]));
  const num = (id: string | null) => (id ? (numeros.get(id) ?? null) : null);
  return filas.map((f) => aNominaDTO(f, f.empleado, num(f.asientoId), num(f.asientoPagoId)));
}

export async function obtenerNomina(companyId: string, id: string): Promise<NominaDTO> {
  const n = await prisma.nomina.findFirst({ where: { id, companyId }, include: { empleado: true } });
  if (!n) throw notFound('Nómina no encontrada.');
  const numeros = await numerosAsiento([n.asientoId, n.asientoPagoId]);
  const num = (id: string | null) => (id ? (numeros.get(id) ?? null) : null);
  return aNominaDTO(n, n.empleado, num(n.asientoId), num(n.asientoPagoId));
}

export interface TotalesNominas {
  nominas: number;
  trabajadores: number;
  brutoDinerario: number;
  especieValoracion: number;
  ssTrabajador: number;
  irpf: number;
  embargos: number;
  anticipos: number;
  liquido: number;
  ssEmpresa: number;
  costeEmpresa: number;
}

export function totalizar(nominas: Array<ImportesNomina & { empleadoId?: string; nif?: string }>): TotalesNominas {
  const c = (f: (n: ImportesNomina) => number) => round2(nominas.reduce((a, n) => a + aCentimos(f(n)), 0) / 100);
  return {
    nominas: nominas.length,
    trabajadores: new Set(nominas.map((n) => n.empleadoId ?? n.nif)).size,
    brutoDinerario: c((n) => n.brutoDinerario),
    especieValoracion: c((n) => n.especieValoracion),
    ssTrabajador: c((n) => n.ssTrabajador),
    irpf: c((n) => n.irpf),
    embargos: c((n) => n.embargos),
    anticipos: c((n) => n.anticipos),
    liquido: c((n) => n.liquido),
    ssEmpresa: c((n) => n.ssEmpresa),
    costeEmpresa: c((n) => cuadreNomina(n).costeEmpresa),
  };
}

/** Mes de nominas: cada trabajador con su estado, cuadre y asiento, y los totales. */
export async function resumenPeriodo(companyId: string, ejercicio: number, mes: number) {
  const nominas = await listarNominas(companyId, { ejercicio, mes });
  nominas.sort((a, b) => (a.empleado?.nombreCompleto ?? '').localeCompare(b.empleado?.nombreCompleto ?? '', 'es'));
  const fechaDevengo = ultimoDiaMes(ejercicio, mes);
  const vivas = nominas.filter((n) => n.estado !== 'ANULADA');
  const estados = { BORRADOR: 0, CONTABILIZADA: 0, PAGADA: 0, ANULADA: 0 } as Record<string, number>;
  for (const n of nominas) estados[n.estado] = (estados[n.estado] ?? 0) + 1;
  const sinPagar = nominas.filter((n) => n.estado === 'CONTABILIZADA');
  return {
    ejercicio,
    mes,
    fechaDevengo,
    estadoPeriodo: (await estadoPeriodoEnFecha(companyId, fechaDevengo)) ?? 'abierto',
    nominas,
    totales: totalizar(vivas),
    estados,
    cuadran: vivas.every((n) => n.cuadre.cuadra),
    /** Liquidos contabilizados y aun sin pagar (lo que queda en las 465 de los trabajadores). */
    pendientePago: { nominas: sinPagar.length, liquido: totalizar(sinPagar).liquido },
  };
}

// ---------------------------------------------------------------------------
// Alta, edicion y borrado manual
// ---------------------------------------------------------------------------

function importesCompletos(d: Partial<ImportesNomina>, base?: ImportesNomina): ImportesNomina {
  const out = { ...(base ?? {}) } as ImportesNomina;
  for (const k of CAMPOS_IMPORTE) {
    const v = d[k];
    (out as unknown as Record<string, number>)[k] = v === undefined || v === null ? (base?.[k] ?? 0) : v;
  }
  out.ingresoACuentaRepercutido = d.ingresoACuentaRepercutido ?? base?.ingresoACuentaRepercutido ?? false;
  return out;
}

function exigirCuadre(importes: ImportesNomina): void {
  const msg = mensajeDescuadre(importes);
  if (msg) {
    const q = cuadreNomina(importes);
    throw badRequest(msg, { diferencia: q.diferencia, liquidoCalculado: q.liquidoCalculado, devengado: q.devengado, deducido: q.deducido });
  }
}

function avisosNomina(
  n: { ejercicio: number; mes: number; fechaPago: string; fechaDevengo: string; tipo?: string; ejercicioDevengo?: number | null },
  empleado: { fechaBaja: string | null; fechaAlta: string | null },
): string[] {
  const avisos: string[] = [];
  const inicioMes = `${n.ejercicio}-${mm(n.mes)}-01`;
  if (n.tipo === 'ATRASOS' && !n.ejercicioDevengo) {
    avisos.push('Son atrasos sin ejercicio de devengo: si son de un año anterior, indícalo (el 190 los declara aparte, con ese ejercicio).');
  }
  if (n.fechaPago < n.fechaDevengo.slice(0, 8) + '01') avisos.push('La fecha de pago es anterior al mes de devengo.');
  if (empleado.fechaBaja && empleado.fechaBaja < inicioMes) avisos.push(`El trabajador está de baja desde el ${empleado.fechaBaja}: ¿es un finiquito o unos atrasos?`);
  if (empleado.fechaAlta && empleado.fechaAlta > n.fechaDevengo) avisos.push(`El trabajador se da de alta el ${empleado.fechaAlta}, después de este mes.`);
  return avisos;
}

const textoTipo = (tipo: string) => tipo.toLowerCase();

/** El ejercicio de devengo de unos atrasos no puede ser posterior al de la nomina. */
function comprobarEjercicioDevengo(ejercicioDevengo: number | null | undefined, ejercicio: number): void {
  if (ejercicioDevengo && ejercicioDevengo > ejercicio) {
    throw badRequest(`El ejercicio de devengo (${ejercicioDevengo}) no puede ser posterior al de la nómina (${ejercicio}).`);
  }
}

/**
 * La fecha de pago decide el trimestre del 111. Si una nomina cambia de
 * trimestre y uno de los dos tiene el 111 presentado o pagado, su IRPF se
 * declararia dos veces o se quitaria de un 111 ya presentado: 409.
 */
async function comprobarCambioTrimestre(companyId: string, antes: string, despues: string): Promise<void> {
  const qa = trimestre111(antes);
  const qd = trimestre111(despues);
  if (qa.ejercicio === qd.ejercicio && qa.periodo === qd.periodo) return;
  const estadoDe = consultor111(companyId);
  for (const e of [await estadoDe(antes), await estadoDe(despues)]) {
    if (e.cerrado) {
      throw conflict(
        `El 111 del ${textoTrimestre(e)} ya está ${e.motivo}: cambiar la fecha de pago de ${antes} a ${despues} mueve el IRPF de esta nómina de trimestre y lo declararía dos veces (o lo quitaría de un 111 presentado). ` +
          'Deja la fecha como estaba o, si hay que corregirlo, marca antes el 111 como no presentado y presenta una complementaria.',
      );
    }
  }
}

/** Aviso si la nomina entra en un 111 que ya esta presentado o pagado. */
async function avisoTrimestreCerrado(companyId: string, fechaPago: string): Promise<string | null> {
  const e = await consultor111(companyId)(fechaPago);
  if (!e.cerrado) return null;
  return `El 111 del ${textoTrimestre(e)} ya está ${e.motivo} y esta nómina (pago el ${fechaPago}) cambia sus retenciones: presenta una complementaria o, si se pagó en otra fecha, pon la fecha de pago real.`;
}

export async function crearNomina(companyId: string, body: unknown, actor?: ActorNominas): Promise<NominaDTO & { avisos: string[] }> {
  const d = parsear(nominaCrearSchema, body);
  const empleado = await prisma.empleado.findFirst({ where: { id: d.empleadoId, companyId } });
  if (!empleado) throw badRequest('El trabajador no existe en esta empresa.');
  const importes = importesCompletos(d);
  exigirCuadre(importes);
  const fechaDevengo = ultimoDiaMes(d.ejercicio, d.mes);
  const fechaPago = d.fechaPago ?? fechaDevengo;
  const tipo = d.tipo ?? 'ORDINARIA';
  comprobarEjercicioDevengo(d.ejercicioDevengo, d.ejercicio);
  const avisoCerrado = await avisoTrimestreCerrado(companyId, fechaPago);
  try {
    const n = await prisma.$transaction(async (tx) => {
      const creada = await tx.nomina.create({
        data: {
          companyId,
          empleadoId: empleado.id,
          ejercicio: d.ejercicio,
          mes: d.mes,
          tipo,
          ejercicioDevengo: d.ejercicioDevengo ?? null,
          fechaDevengo,
          fechaPago,
          ...importes,
          porcentajeIrpf: d.porcentajeIrpf ?? null,
          origen: 'manual',
          observaciones: d.observaciones ?? null,
        },
      });
      if (actor?.userId) {
        const dto = aNominaDTO(creada);
        await registrarAuditoriaEnTransaccion(tx, {
          userId: actor.userId,
          companyId,
          action: 'CREAR_NOMINA',
          resourceType: 'NOMINA',
          resourceId: creada.id,
          meta: { empleadoId: creada.empleadoId, ...Object.fromEntries(CAMPOS_AUDITADOS.map((k) => [k, dto[k] ?? null])) },
        });
      }
      return creada;
    }, OPCIONES_TX);
    const avisos = avisosNomina({ ejercicio: d.ejercicio, mes: d.mes, fechaPago, fechaDevengo, tipo, ejercicioDevengo: d.ejercicioDevengo }, empleado);
    if (avisoCerrado) avisos.push(avisoCerrado);
    return { ...aNominaDTO(n, empleado, null), avisos };
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
      throw conflict(`${nombreCompleto(empleado)} ya tiene una nómina ${textoTipo(tipo)} de ${periodoTexto(d.ejercicio, d.mes)}.`);
    }
    throw e;
  }
}

function soloBorrador(n: { estado: string }, accion: string): void {
  if (n.estado === 'PAGADA') throw conflict(`La nómina está pagada: anula antes el pago y después la contabilización para ${accion}.`);
  if (n.estado === 'CONTABILIZADA') throw conflict(`La nómina está contabilizada: anúlala antes de ${accion}.`);
  if (n.estado !== 'BORRADOR') throw conflict(`La nómina está ${n.estado.toLowerCase()}: solo se puede ${accion} una nómina en borrador.`);
}

export async function actualizarNomina(companyId: string, id: string, body: unknown, actor?: ActorNominas): Promise<NominaDTO & { avisos: string[] }> {
  const actual = await prisma.nomina.findFirst({ where: { id, companyId }, include: { empleado: true } });
  if (!actual) throw notFound('Nómina no encontrada.');
  const d: NominaActualizar = parsear(nominaActualizarSchema, body);
  soloBorrador(actual, 'modificarla');
  const importes = importesCompletos(d, importesDe(actual as unknown as Record<string, unknown>));
  exigirCuadre(importes);
  const ejercicio = d.ejercicio ?? actual.ejercicio;
  const mes = d.mes ?? actual.mes;
  const fechaDevengo = ultimoDiaMes(ejercicio, mes);
  // Si la fecha de pago era la de devengo por defecto, se mueve con el mes.
  const fechaPago = d.fechaPago ?? (actual.fechaPago === actual.fechaDevengo ? fechaDevengo : actual.fechaPago);
  comprobarEjercicioDevengo(d.ejercicioDevengo !== undefined ? d.ejercicioDevengo : actual.ejercicioDevengo, ejercicio);
  // Un borrador ya cuenta en el 111 de su fecha de pago (con aviso).
  await comprobarCambioTrimestre(companyId, actual.fechaPago, fechaPago);
  try {
    await prisma.$transaction(async (tx) => {
      // G6-R2: lo de arriba se leyo sin bloqueo. Con la fila bloqueada se comprueba que nadie la ha
      // tocado entretanto: si no, esta edicion pisaria la otra sin avisar y el «antes» del rastro
      // seria falso.
      await tx.$queryRaw`SELECT id FROM Nomina WHERE id = ${actual.id} AND companyId = ${companyId} FOR UPDATE`;
      const antes = await tx.nomina.findFirst({ where: { id: actual.id, companyId } });
      if (!antes || antes.updatedAt.getTime() !== actual.updatedAt.getTime()) {
        throw conflict('La nómina ha cambiado mientras la editabas: vuelve a cargarla.');
      }
      const r = await tx.nomina.updateMany({
        where: { id: actual.id, estado: 'BORRADOR' },
        data: {
          ejercicio,
          mes,
          tipo: d.tipo ?? actual.tipo,
          ...(d.ejercicioDevengo !== undefined ? { ejercicioDevengo: d.ejercicioDevengo } : {}),
          fechaDevengo,
          fechaPago,
          ...importes,
          ...(d.porcentajeIrpf !== undefined ? { porcentajeIrpf: d.porcentajeIrpf } : {}),
          ...(d.observaciones !== undefined ? { observaciones: d.observaciones } : {}),
        },
      });
      if (r.count !== 1) throw conflict('La nómina ha cambiado de estado mientras se editaba: vuelve a cargarla.');
      if (actor?.userId) {
        const nueva = await tx.nomina.findUniqueOrThrow({ where: { id: actual.id } });
        await registrarAuditoriaEnTransaccion(tx, {
          userId: actor.userId,
          companyId,
          action: 'EDITAR_NOMINA',
          resourceType: 'NOMINA',
          resourceId: actual.id,
          meta: { empleadoId: actual.empleadoId, cambios: cambiosNomina(aNominaDTO(antes), aNominaDTO(nueva)) },
        });
      }
    }, AISLAMIENTO_EDICION);
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
      throw conflict(`${nombreCompleto(actual.empleado)} ya tiene una nómina ${textoTipo(d.tipo ?? actual.tipo)} de ${periodoTexto(ejercicio, mes)}.`);
    }
    throw e;
  }
  const n = await obtenerNomina(companyId, id);
  const avisos = avisosNomina(n, actual.empleado);
  const avisoCerrado = await avisoTrimestreCerrado(companyId, n.fechaPago);
  if (avisoCerrado) avisos.push(avisoCerrado);
  return { ...n, avisos };
}

/** Borra una nomina en borrador o anulada (las contabilizadas hay que anularlas antes). */
export async function borrarNomina(companyId: string, id: string, actor?: ActorNominas): Promise<void> {
  const actual = await prisma.nomina.findFirst({ where: { id, companyId } });
  if (!actual) throw notFound('Nómina no encontrada.');
  if (actual.estado === 'PAGADA') throw conflict('La nómina está pagada: anula antes el pago y después la contabilización.');
  if (actual.estado === 'CONTABILIZADA') throw conflict('La nómina está contabilizada: anúlala antes de borrarla.');
  await prisma.$transaction(async (tx) => {
    const r = await tx.nomina.deleteMany({ where: { id: actual.id, estado: { in: ['BORRADOR', 'ANULADA'] } } });
    if (r.count !== 1) throw conflict('La nómina ha cambiado de estado: vuelve a cargarla.');
    if (actor?.userId) {
      await registrarAuditoriaEnTransaccion(tx, { userId: actor.userId, companyId, action: 'BORRAR_NOMINA', resourceType: 'NOMINA', resourceId: actual.id });
    }
  }, OPCIONES_TX);
}

// ---------------------------------------------------------------------------
// Importacion
// ---------------------------------------------------------------------------

export interface FilaVistaPrevia extends FilaNomina {
  empleado: { id: string | null; nombreCompleto: string; nuevo: boolean; subcuenta465: string | null };
  /** crear | sustituir (una en borrador o anulada) | error */
  accion: 'crear' | 'sustituir' | 'error';
  nominaExistenteId: string | null;
}

export interface VistaPreviaImportacion {
  lectura: Omit<LecturaNominas, 'filas'> | null;
  campos: typeof ETIQUETAS_CAMPOS;
  filas: FilaVistaPrevia[];
  resumen: {
    filas: number;
    validas: number;
    conErrores: number;
    empleadosNuevos: number;
    empleadosExistentes: number;
    sustituyen: number;
    periodos: Array<{ ejercicio: number; mes: number; nominas: number; estadoPeriodo: string }>;
    totales: TotalesNominas;
  };
  puedeConfirmar: boolean;
  avisos: string[];
}

export interface EntradaImportacion {
  lectura?: LecturaNominas;
  filas?: FilaNomina[];
}

/**
 * Vista previa de una importacion: cuadre por trabajador, trabajadores nuevos
 * o existentes y nominas que se sustituyen. No guarda nada.
 */
export async function previsualizarImportacion(companyId: string, entrada: EntradaImportacion): Promise<VistaPreviaImportacion> {
  const filas = (entrada.lectura?.filas ?? entrada.filas ?? []).map((f) => ({ ...f, errores: [...f.errores], avisos: [...f.avisos] }));
  if (!filas.length) throw badRequest('El fichero no tiene ninguna nómina.');
  marcarRepetidas(filas);
  const avisos = [...(entrada.lectura?.avisos ?? [])];

  const nifs = [...new Set(filas.map((f) => f.nif).filter(Boolean))];
  const empleados = nifs.length ? await prisma.empleado.findMany({ where: { companyId, nif: { in: nifs } } }) : [];
  const porNif = new Map(empleados.map((e) => [e.nif, e]));

  const ejercicios = [...new Set(filas.map((f) => f.ejercicio).filter(Number.isInteger))];
  const existentes = empleados.length && ejercicios.length
    ? await prisma.nomina.findMany({
        where: { companyId, empleadoId: { in: empleados.map((e) => e.id) }, ejercicio: { in: ejercicios } },
        select: { id: true, empleadoId: true, ejercicio: true, mes: true, tipo: true, estado: true, asientoId: true },
      })
    : [];
  const clave = (empleadoId: string, ejercicio: number, mes: number, tipo: string) => `${empleadoId}|${ejercicio}|${mes}|${tipo}`;
  const nominaPorClave = new Map(existentes.map((n) => [clave(n.empleadoId, n.ejercicio, n.mes, n.tipo), n]));
  const numeros = await numerosAsiento(existentes.map((n) => n.asientoId));

  const salida: FilaVistaPrevia[] = filas.map((f) => {
    const e = porNif.get(f.nif);
    if (!e && !f.nombre.trim() && !f.apellidos.trim()) f.errores.push('Falta el nombre: el trabajador es nuevo y hay que darlo de alta con su nombre.');
    if (e) {
      const enFichero = [f.nombre, f.apellidos].filter(Boolean).join(' ').trim();
      const enFicha = nombreCompleto(e);
      const norm = (s: string) => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
      if (enFichero && norm(enFichero) !== norm(enFicha) && !norm(enFichero).split(' ').every((p) => norm(enFicha).includes(p))) {
        f.avisos.push(`En el fichero se llama "${enFichero}" y en su ficha "${enFicha}": se mantiene la ficha.`);
      }
      if (e.fechaBaja && Number.isInteger(f.mes) && e.fechaBaja < `${f.ejercicio}-${mm(f.mes)}-01`) {
        f.avisos.push(`El trabajador está de baja desde el ${e.fechaBaja}.`);
      }
    }
    let accion: FilaVistaPrevia['accion'] = 'crear';
    let nominaExistenteId: string | null = null;
    const previa = e && Number.isInteger(f.mes) ? nominaPorClave.get(clave(e.id, f.ejercicio, f.mes, f.tipo)) : undefined;
    if (previa) {
      nominaExistenteId = previa.id;
      if (ESTADOS_CONTABILIZADOS.includes(previa.estado)) {
        const num = previa.asientoId ? numeros.get(previa.asientoId) : null;
        const pagada = previa.estado === 'PAGADA';
        f.errores.push(
          `La nómina de ${periodoTexto(f.ejercicio, f.mes)} de este trabajador ya está ${pagada ? 'pagada' : 'contabilizada'}${num ? ` (asiento ${num})` : ''}: ${pagada ? 'anula el pago y la contabilización' : 'anúlala'} antes de volver a importarla.`,
        );
      } else {
        accion = 'sustituir';
        f.avisos.push(`Sustituye a la nómina ${previa.estado === 'ANULADA' ? 'anulada' : 'en borrador'} ya registrada.`);
      }
    }
    if (f.errores.length) accion = 'error';
    return {
      ...f,
      empleado: e
        ? { id: e.id, nombreCompleto: nombreCompleto(e), nuevo: false, subcuenta465: e.subcuenta465 }
        : { id: null, nombreCompleto: [f.nombre, f.apellidos].filter(Boolean).join(' ').trim(), nuevo: true, subcuenta465: null },
      accion,
      nominaExistenteId,
    };
  });

  const validas = salida.filter((f) => f.accion !== 'error');
  const periodos = new Map<string, { ejercicio: number; mes: number; nominas: number; estadoPeriodo: string }>();
  for (const f of salida) {
    if (!Number.isInteger(f.mes) || !Number.isInteger(f.ejercicio)) continue;
    const k = `${f.ejercicio}-${f.mes}`;
    const p = periodos.get(k) ?? { ejercicio: f.ejercicio, mes: f.mes, nominas: 0, estadoPeriodo: 'abierto' };
    p.nominas++;
    periodos.set(k, p);
  }
  for (const p of periodos.values()) {
    p.estadoPeriodo = (await estadoPeriodoEnFecha(companyId, ultimoDiaMes(p.ejercicio, p.mes))) ?? 'abierto';
    if (p.estadoPeriodo !== 'abierto') {
      avisos.push(`El periodo ${periodoTexto(p.ejercicio, p.mes)} está ${p.estadoPeriodo}: las nóminas se podrán registrar, pero no contabilizar.`);
    }
  }
  if (periodos.size > 1) avisos.push(`El fichero trae nóminas de ${periodos.size} meses distintos.`);
  const nuevos = new Set(salida.filter((f) => f.empleado.nuevo && f.nif).map((f) => f.nif));
  const existentesNif = new Set(salida.filter((f) => !f.empleado.nuevo).map((f) => f.nif));

  const info = entrada.lectura ? (({ filas: _f, ...resto }) => resto)(entrada.lectura) : null;
  return {
    lectura: info,
    campos: ETIQUETAS_CAMPOS,
    filas: salida,
    resumen: {
      filas: salida.length,
      validas: validas.length,
      conErrores: salida.length - validas.length,
      empleadosNuevos: nuevos.size,
      empleadosExistentes: existentesNif.size,
      sustituyen: salida.filter((f) => f.accion === 'sustituir').length,
      periodos: [...periodos.values()].sort((a, b) => a.ejercicio - b.ejercicio || a.mes - b.mes),
      totales: totalizar(validas),
    },
    puedeConfirmar: salida.length > 0 && validas.length === salida.length,
    avisos,
  };
}

export interface ResultadoImportacion {
  loteImportacionId: string;
  nominasCreadas: number;
  nominasSustituidas: number;
  empleadosCreados: number;
  periodos: Array<{ ejercicio: number; mes: number }>;
  nominaIds: string[];
  avisos: string[];
  contabilizacion?: ResultadoContabilizacion[];
}

/**
 * Confirma una importacion: vuelve a validarlo todo y, si no hay errores, da de
 * alta los trabajadores nuevos y crea (o sustituye) las nominas en BORRADOR.
 * Con `contabilizar`, a continuacion contabiliza los meses importados.
 *
 * D37: la importacion y la contabilizacion de cada mes son transacciones distintas y cada una deja
 * su propio rastro (IMPORTAR_NOMINAS y un CONTABILIZAR_NOMINAS por mes). Si la contabilizacion
 * falla, las nominas quedan en borrador y la importacion consta.
 */
export async function confirmarImportacion(
  companyId: string,
  entrada: EntradaImportacion,
  opciones: { contabilizar?: boolean } = {},
  actor?: ActorNominas,
): Promise<ResultadoImportacion> {
  const vista = await previsualizarImportacion(companyId, entrada);
  if (!vista.puedeConfirmar) {
    const conError = vista.filas.filter((f) => f.accion === 'error');
    throw badRequest(
      `Hay ${conError.length} fila(s) con errores: corrígelas (o quítalas) antes de importar. Primera: fila ${conError[0]?.fila}: ${conError[0]?.errores[0]}`,
      { filas: conError.map((f) => ({ fila: f.fila, nif: f.nif, errores: f.errores })) },
    );
  }
  const periodos = vista.resumen.periodos.map(({ ejercicio, mes }) => ({ ejercicio, mes }));
  if (opciones.contabilizar) {
    for (const p of periodos) await comprobarFechaAbierta(companyId, ultimoDiaMes(p.ejercicio, p.mes));
  }
  const filas = vista.filas;
  const loteImportacionId = randomUUID();
  // SEG-06: el NAF se guarda cifrado, y cifrarV1 no va dentro de la transaccion: se cifra antes.
  const nafEncDe = new Map(filas.map((f) => [f, cifrarNaf(companyId, f.naf)]));

  const r = await conReintento(() =>
    prisma.$transaction(async (tx) => {
      // Trabajadores: los que ya existen (releidos dentro de la transaccion) y los nuevos.
      const nifs = [...new Set(filas.map((f) => f.nif))];
      const existentes = await tx.empleado.findMany({ where: { companyId, nif: { in: nifs } }, select: { id: true, nif: true } });
      const idPorNif = new Map(existentes.map((e) => [e.nif, e.id]));
      const nuevos: Prisma.EmpleadoCreateManyInput[] = [];
      for (const f of filas) {
        if (idPorNif.has(f.nif)) continue;
        const id = randomUUID();
        idPorNif.set(f.nif, id);
        nuevos.push({
          id,
          companyId,
          nif: f.nif,
          nombre: (f.nombre || f.apellidos).slice(0, 120),
          apellidos: f.nombre ? f.apellidos.slice(0, 120) : '',
          nafEnc: nafEncDe.get(f) ?? null,
          porcentajeIrpfActual: f.porcentajeIrpf,
          observaciones: 'Dado de alta al importar las nóminas de la gestoría.',
        });
      }
      if (nuevos.length) await tx.empleado.createMany({ data: nuevos });
      // NAF y % de IRPF de los que ya existian y no los tenian.
      for (const f of filas) {
        if (!f.naf || nuevos.some((n) => n.nif === f.nif)) continue;
        await tx.empleado.updateMany({ where: { companyId, nif: f.nif, naf: null, nafEnc: null }, data: { nafEnc: nafEncDe.get(f)! } });
      }

      // Nominas que ya hay para esas claves (otra importacion pudo colarse entre la vista previa y esto).
      const empleadoIds = [...new Set(filas.map((f) => idPorNif.get(f.nif)!))];
      const previas = await tx.nomina.findMany({
        where: { companyId, empleadoId: { in: empleadoIds }, ejercicio: { in: [...new Set(filas.map((f) => f.ejercicio))] } },
        select: { id: true, empleadoId: true, ejercicio: true, mes: true, tipo: true, estado: true },
      });
      const previaPorClave = new Map(previas.map((n) => [`${n.empleadoId}|${n.ejercicio}|${n.mes}|${n.tipo}`, n]));
      const crear: Prisma.NominaCreateManyInput[] = [];
      const ids: string[] = [];
      let sustituidas = 0;
      for (const f of filas) {
        const empleadoId = idPorNif.get(f.nif)!;
        const fechaDevengo = ultimoDiaMes(f.ejercicio, f.mes);
        const datos = {
          ejercicio: f.ejercicio,
          mes: f.mes,
          tipo: f.tipo,
          // Siempre el del fichero (null si no viene): no se hereda el de la nomina sustituida.
          ejercicioDevengo: f.ejercicioDevengo ?? null,
          fechaDevengo,
          fechaPago: fechaDevengo,
          fechaPagoAnterior: null,
          ...importesDe(f as unknown as Record<string, unknown>),
          porcentajeIrpf: f.porcentajeIrpf,
          estado: 'BORRADOR',
          asientoId: null,
          asientoAnulacionId: null,
          anuladaEn: null,
          loteImportacionId,
          origen: 'importacion',
        };
        const previa = previaPorClave.get(`${empleadoId}|${f.ejercicio}|${f.mes}|${f.tipo}`);
        if (previa) {
          if (ESTADOS_CONTABILIZADOS.includes(previa.estado)) {
            throw conflict(`La nómina de ${periodoTexto(f.ejercicio, f.mes)} de ${f.nif} se ha contabilizado mientras tanto: anúlala antes de volver a importarla.`);
          }
          const u = await tx.nomina.updateMany({ where: { id: previa.id, estado: { in: ['BORRADOR', 'ANULADA'] } }, data: datos });
          if (u.count !== 1) throw conflict(`La nómina de ${periodoTexto(f.ejercicio, f.mes)} de ${f.nif} ha cambiado mientras tanto: vuelve a importar.`);
          sustituidas++;
          ids.push(previa.id);
        } else {
          const id = randomUUID();
          crear.push({ id, companyId, empleadoId, ...datos });
          ids.push(id);
        }
      }
      if (crear.length) await tx.nomina.createMany({ data: crear });
      if (actor?.userId) {
        await registrarAuditoriaEnTransaccion(tx, {
          userId: actor.userId,
          companyId,
          action: 'IMPORTAR_NOMINAS',
          resourceType: 'NOMINA',
          resourceId: loteImportacionId,
          meta: {
            nominasCreadas: crear.length,
            nominasSustituidas: sustituidas,
            empleadosCreados: nuevos.length,
            periodos,
            // Al importar aun no hay ninguna contabilizada: lo que se contabilice despues consta en CONTABILIZAR_NOMINAS.
            contabilizadas: 0,
            ...(opciones.contabilizar ? { contabilizar: true } : {}),
          },
        });
      }
      return { creadas: crear.length, sustituidas, empleadosCreados: nuevos.length, ids };
    }, OPCIONES_TX),
  );

  const avisos = [...vista.avisos];
  if (r.empleadosCreados) {
    avisos.push(
      `${r.empleadosCreados === 1 ? 'El trabajador nuevo no tiene' : `Los ${r.empleadosCreados} trabajadores nuevos no tienen`} provincia ni año de nacimiento: complétalos en Nóminas > Empleados (hacen falta para el modelo 190).`,
    );
  }
  const resultado: ResultadoImportacion = {
    loteImportacionId,
    nominasCreadas: r.creadas,
    nominasSustituidas: r.sustituidas,
    empleadosCreados: r.empleadosCreados,
    periodos,
    nominaIds: r.ids,
    avisos,
  };
  if (opciones.contabilizar) {
    resultado.contabilizacion = [];
    for (const p of periodos) {
      const idsDelMes = r.ids.filter((_, i) => filas[i].ejercicio === p.ejercicio && filas[i].mes === p.mes);
      resultado.contabilizacion.push(await contabilizarNominas(companyId, p.ejercicio, p.mes, idsDelMes, actor));
    }
  }
  return resultado;
}

// ---------------------------------------------------------------------------
// Contabilizacion
// ---------------------------------------------------------------------------

interface LineaPrevia {
  cuenta: string;
  nombre: string;
  debe: number;
  haber: number;
}

export interface AsientoPrevio {
  nominaId: string;
  empleadoId: string;
  trabajador: string;
  nif: string;
  estado: string;
  /** Numero del asiento si ya esta contabilizada. */
  numero: string | null;
  fecha: string;
  concepto: string;
  /** La subcuenta 465 del trabajador aun no existe: se creara al contabilizar. */
  subcuentaNueva: boolean;
  lineas: LineaPrevia[];
  debe: number;
  haber: number;
  cuadra: boolean;
  error: string | null;
}

/**
 * Asientos del mes: los de las nominas contabilizadas (tal como estan) y los
 * que se generarian para las que estan en borrador.
 */
export async function previsualizarAsientos(companyId: string, ejercicio: number, mes: number, nominaIds?: string[]): Promise<{ asientos: AsientoPrevio[]; cuadran: boolean }> {
  const nominas = await prisma.nomina.findMany({
    where: { companyId, ejercicio, mes, estado: { in: ['BORRADOR', ...ESTADOS_CONTABILIZADOS] }, ...(nominaIds?.length ? { id: { in: nominaIds } } : {}) },
    include: { empleado: true },
    orderBy: { createdAt: 'asc' },
  });
  const { cuentas, longitud } = await cuentasNominasEmpresa(companyId);
  const ocupadas = await subcuentas465Ocupadas(prisma, companyId);
  const asignadas = new Map<string, string>();
  const reales = await prisma.journalEntry.findMany({
    where: { id: { in: nominas.map((n) => n.asientoId).filter((x): x is string => !!x) } },
    include: { lineas: true },
  });
  const realPorId = new Map(reales.map((a) => [a.id, a]));

  const asientos: AsientoPrevio[] = nominas.map((n) => {
    const nombre = nombreCompleto(n.empleado);
    const base = { nominaId: n.id, empleadoId: n.empleadoId, trabajador: nombre, nif: n.empleado.nif, estado: n.estado };
    const real = n.asientoId ? realPorId.get(n.asientoId) : undefined;
    if (ESTADOS_CONTABILIZADOS.includes(n.estado) && real) {
      const lineas = real.lineas.map((l) => ({ cuenta: l.accountCode, nombre: l.accountName, debe: Number(l.debe), haber: Number(l.haber) }));
      const debe = round2(lineas.reduce((a, l) => a + l.debe, 0));
      const haber = round2(lineas.reduce((a, l) => a + l.haber, 0));
      return {
        ...base,
        numero: real.numeroAsiento,
        fecha: real.fecha.toISOString().slice(0, 10),
        concepto: real.descripcion,
        subcuentaNueva: false,
        lineas,
        debe,
        haber,
        cuadra: aCentimos(debe) === aCentimos(haber),
        error: null,
      };
    }
    let subcuenta = n.empleado.subcuenta465 ?? asignadas.get(n.empleadoId) ?? null;
    const subcuentaNueva = !n.empleado.subcuenta465;
    if (!subcuenta) {
      subcuenta = siguienteSubcuenta465(ocupadas, longitud, cuentas);
      ocupadas.add(subcuenta);
      asignadas.set(n.empleadoId, subcuenta);
    }
    try {
      const a = generarAsientoNomina(
        { ...importesDe(n as unknown as Record<string, unknown>), ejercicio: n.ejercicio, mes: n.mes, tipo: n.tipo, fechaDevengo: n.fechaDevengo },
        cuentas,
        { nombreCompleto: nombre, nif: n.empleado.nif, subcuenta465: subcuenta },
      );
      return {
        ...base,
        numero: null,
        fecha: a.fecha,
        concepto: a.descripcion,
        subcuentaNueva,
        lineas: a.lineas.map((l) => ({ cuenta: l.subcuenta, nombre: l.concepto, debe: l.debe, haber: l.haber })),
        debe: a.debeTotal,
        haber: a.haberTotal,
        cuadra: true,
        error: null,
      };
    } catch (e) {
      return {
        ...base,
        numero: null,
        fecha: n.fechaDevengo,
        concepto: conceptoAsientoNomina(n, subcuenta),
        subcuentaNueva,
        lineas: [],
        debe: 0,
        haber: 0,
        cuadra: false,
        error: (e as Error).message,
      };
    }
  });
  return { asientos, cuadran: asientos.every((a) => a.cuadra) };
}

export interface ResultadoContabilizacion {
  ejercicio: number;
  mes: number;
  contabilizadas: number;
  asientos: Array<{ nominaId: string; empleadoId: string; trabajador: string; asientoId: string; numero: string; subcuenta465: string; importe: number }>;
  subcuentasCreadas: string[];
  avisos: string[];
}

/**
 * Contabiliza las nominas en borrador de un mes (o las indicadas): un asiento
 * por nomina, con la subcuenta 465 del trabajador. Todo o nada.
 */
export async function contabilizarNominas(
  companyId: string,
  ejercicio: number,
  mes: number,
  nominaIds?: string[],
  actor?: ActorNominas,
): Promise<ResultadoContabilizacion> {
  const filtroIds = nominaIds?.length ? { id: { in: nominaIds } } : {};
  const nominas = await prisma.nomina.findMany({
    where: { companyId, ejercicio, mes, ...filtroIds },
    include: { empleado: true },
    orderBy: { createdAt: 'asc' },
  });
  if (nominaIds?.length) {
    const encontradas = new Set(nominas.map((n) => n.id));
    const faltan = nominaIds.filter((id) => !encontradas.has(id));
    if (faltan.length) throw badRequest(`Hay ${faltan.length} nómina(s) que no son de ${periodoTexto(ejercicio, mes)} en esta empresa.`);
    const yaHechas = nominas.filter((n) => n.estado !== 'BORRADOR');
    if (yaHechas.length) {
      throw conflict(`${yaHechas.length} de las nóminas indicadas no están en borrador (${yaHechas.map((n) => nombreCompleto(n.empleado)).slice(0, 3).join(', ')}).`);
    }
  }
  const pendientes = nominas.filter((n) => n.estado === 'BORRADOR');
  if (!pendientes.length) {
    const contabilizadas = nominas.filter((n) => ESTADOS_CONTABILIZADOS.includes(n.estado)).length;
    throw conflict(
      contabilizadas
        ? `Las nóminas de ${periodoTexto(ejercicio, mes)} ya están contabilizadas.`
        : `No hay nóminas en borrador en ${periodoTexto(ejercicio, mes)}.`,
    );
  }
  const descuadradas = pendientes.filter((n) => !cuadreNomina(importesDe(n as unknown as Record<string, unknown>)).cuadra);
  if (descuadradas.length) {
    throw badRequest(
      `${descuadradas.length} nómina(s) no cuadran (${descuadradas.map((n) => nombreCompleto(n.empleado)).slice(0, 3).join(', ')}): corrígelas antes de contabilizar.`,
    );
  }
  const fechasDevengo = [...new Set(pendientes.map((n) => n.fechaDevengo))].sort();
  for (const fecha of fechasDevengo) await comprobarFechaAbierta(companyId, fecha);
  for (const fecha of fechasDevengo) await prepararBloqueoFecha(companyId, fecha);
  const avisos: string[] = [];
  // Seguros sociales del mes ya pagados: la SS de estas nominas queda en la 476
  // hasta que se pague con el RLC complementario (que la saldara, no ira a la 642).
  const ss = await coberturaSegurosSociales(companyId, ejercicio, mes);
  if (ss.normalPagada) {
    const centimos = pendientes.reduce((a, n) => a + aCentimos(Number(n.ssTrabajador)) + aCentimos(Number(n.ssEmpresa)), 0);
    if (centimos) {
      avisos.push(
        `Los seguros sociales de ${periodoTexto(ejercicio, mes)} ya están pagados: la SS de estas nóminas (${fmtEuros(centimos / 100)}) queda en la 476 hasta que pagues el RLC complementario (en esta pantalla, en «Seguros sociales complementarios»).`,
      );
    }
  }

  const { cuentas, longitud } = await cuentasNominasEmpresa(companyId);
  await prepararPlanEmpresa(companyId);

  return conReintento(() =>
    prisma.$transaction(async (tx) => {
      // B9-2-02-R3: la fecha se comprobo arriba, fuera de la transaccion. Otra vez aqui, con el
      // ejercicio y el mes bloqueados: si los cerraron o bloquearon entretanto, no se graba.
      for (const fecha of fechasDevengo) await bloquearYComprobarFechaAbierta(tx, companyId, fecha);
      const ids = pendientes.map((n) => n.id);
      // C1-01: los importes se leyeron arriba, sin bloqueo. Con las nominas bloqueadas (en orden de id)
      // se comprueba que nadie las ha editado entretanto: si no, el asiento llevaria las cifras de antes.
      const ahora = await tx.$queryRaw<Array<{ id: string; updatedAt: Date }>>`SELECT id, updatedAt FROM Nomina WHERE id IN (${Prisma.join(ids)}) AND companyId = ${companyId} ORDER BY id FOR UPDATE`;
      const versiones = new Map(ahora.map((f) => [f.id, new Date(f.updatedAt).getTime()]));
      if (pendientes.some((n) => versiones.get(n.id) !== n.updatedAt.getTime())) {
        throw conflict('Alguna nómina ha cambiado mientras se contabilizaba: vuelve a cargar el mes.');
      }
      // Pasan a CONTABILIZADA primero: si otro proceso las coge a la vez, uno de los dos para aqui.
      const marcadas = await tx.nomina.updateMany({ where: { id: { in: ids }, estado: 'BORRADOR' }, data: { estado: 'CONTABILIZADA' } });
      if (marcadas.count !== ids.length) throw conflict('Alguna nómina ha cambiado de estado mientras tanto: vuelve a cargar el mes.');

      const ocupadas = await subcuentas465Ocupadas(tx, companyId);
      const fichas = await tx.empleado.findMany({ where: { companyId, id: { in: [...new Set(pendientes.map((n) => n.empleadoId))] } } });
      const trabajadores = new Map<string, TrabajadorPlan & { nif: string }>(
        fichas.map((e) => [e.id, { id: e.id, nombreCompleto: nombreCompleto(e), subcuenta465: e.subcuenta465, nif: e.nif }]),
      );
      const subcuentasCreadas: string[] = [];
      const usadas = new Set<string>();
      const generados: Array<{ n: (typeof pendientes)[number]; t: TrabajadorPlan & { nif: string }; subcuenta: string; asiento: ReturnType<typeof generarAsientoNomina> }> = [];
      for (const n of pendientes) {
        const t = trabajadores.get(n.empleadoId)!;
        const teniaSubcuenta = !!t.subcuenta465;
        const subcuenta = await asegurarSubcuenta465(tx, companyId, t, cuentas, longitud, ocupadas);
        if (!teniaSubcuenta) subcuentasCreadas.push(subcuenta);
        const asiento = generarAsientoNomina(
          { ...importesDe(n as unknown as Record<string, unknown>), ejercicio: n.ejercicio, mes: n.mes, tipo: n.tipo, fechaDevengo: n.fechaDevengo },
          cuentas,
          { nombreCompleto: t.nombreCompleto, nif: t.nif, subcuenta465: subcuenta },
        );
        for (const l of asiento.lineas) if (l.subcuenta !== subcuenta) usadas.add(l.subcuenta);
        generados.push({ n, t, subcuenta, asiento });
      }
      await asegurarCuentasNominas(tx, companyId, cuentas, usadas);

      const asientos: ResultadoContabilizacion['asientos'] = [];
      for (const { n, t, subcuenta, asiento } of generados) {
        const creado = await crearAsientoConApuntes(companyId, {
          tx,
          fecha: asiento.fecha,
          concepto: asiento.descripcion,
          apuntes: asiento.lineas,
          origen: 'NOMINA',
          invoiceId: n.id,
          invoiceType: 'NOMINA',
          // Sin el NIF ni el nombre: el diario lo ve quien tiene contabilidad:read.
          referencia: `NOM ${periodoTexto(n.ejercicio, n.mes)} ${subcuenta}`,
          exigirCuadre: true,
        });
        const asientoId = String(creado.asiento.idasiento);
        await tx.nomina.update({ where: { id: n.id }, data: { asientoId, asientoAnulacionId: null, anuladaEn: null } });
        asientos.push({
          nominaId: n.id,
          empleadoId: n.empleadoId,
          trabajador: t.nombreCompleto,
          asientoId,
          numero: String(creado.asiento.numero),
          subcuenta465: subcuenta,
          importe: asiento.debeTotal,
        });
      }
      if (actor?.userId) {
        await registrarAuditoriaEnTransaccion(tx, {
          userId: actor.userId,
          companyId,
          action: 'CONTABILIZAR_NOMINAS',
          resourceType: 'NOMINA',
          resourceId: `${ejercicio}-${mm(mes)}`,
          meta: { asientos: asientos.map((a) => a.numero), subcuentasCreadas },
        });
      }
      return { ejercicio, mes, contabilizadas: asientos.length, asientos, subcuentasCreadas, avisos };
    }, OPCIONES_TX),
  );
}

// ---------------------------------------------------------------------------
// Anulacion
// ---------------------------------------------------------------------------

export interface OpcionesAnulacion extends ActorNominas {
  nominaIds?: string[];
  /** Fecha del contraasiento si el periodo del asiento esta cerrado (por defecto, hoy). */
  fecha?: string;
  /** true: las nominas quedan ANULADAS; si no, vuelven a BORRADOR para corregirlas. */
  dejarAnuladas?: boolean;
  /** Motivo de la anulacion (queda en el rastro). */
  motivo?: string | null;
}

export interface ResultadoAnulacion {
  ejercicio: number;
  mes: number;
  anuladas: number;
  estadoFinal: 'BORRADOR' | 'ANULADA';
  asientosRevertidos: string[];
  contraasientos: Array<{ nominaId: string; asientoId: string; numero: string }>;
}

/** Un fallo de la base de datos no es «periodo cerrado»: se relanza (fechaAbierta) y no se anula nada. */
async function periodoAbiertoEn(companyId: string, fecha: string): Promise<boolean> {
  return fechaAbierta(companyId, fecha);
}

/**
 * Anula las nominas contabilizadas de un mes (o las indicadas). Con
 * `dejarAnuladas`, las que estan en borrador indicadas tambien quedan anuladas.
 */
export async function anularNominas(companyId: string, ejercicio: number, mes: number, opciones: OpcionesAnulacion = {}): Promise<ResultadoAnulacion> {
  const estadoFinal = opciones.dejarAnuladas ? 'ANULADA' : 'BORRADOR';
  const nominas = await prisma.nomina.findMany({
    where: { companyId, ejercicio, mes, ...(opciones.nominaIds?.length ? { id: { in: opciones.nominaIds } } : {}) },
    include: { empleado: true },
  });
  if (opciones.nominaIds?.length && nominas.length !== new Set(opciones.nominaIds).size) {
    throw badRequest(`Alguna de las nóminas indicadas no es de ${periodoTexto(ejercicio, mes)} en esta empresa.`);
  }
  const pagadas = nominas.filter((n) => n.estado === 'PAGADA');
  if (pagadas.length) {
    throw conflict(
      `${pagadas.length} nómina(s) ya están pagadas (${pagadas.map((n) => nombreCompleto(n.empleado)).slice(0, 3).join(', ')}): anula antes el pago (POST .../pago/anular).`,
    );
  }
  const contabilizadas = nominas.filter((n) => n.estado === 'CONTABILIZADA');
  const borradores = opciones.dejarAnuladas && opciones.nominaIds?.length ? nominas.filter((n) => n.estado === 'BORRADOR') : [];
  if (!contabilizadas.length && !borradores.length) throw conflict(`No hay nóminas contabilizadas en ${periodoTexto(ejercicio, mes)}.`);
  // Si los seguros sociales pagados ya cubren la SS de estas nominas, anularlas
  // dejaria la 476 deudora: antes hay que anular ese pago (y volver a pagarlo).
  const ss = await coberturaSegurosSociales(companyId, ejercicio, mes);
  if (ss.cubierto > 0) {
    const quitar = contabilizadas.reduce((a, n) => a + aCentimos(Number(n.ssTrabajador)) + aCentimos(Number(n.ssEmpresa)), 0);
    if (quitar && aCentimos(ss.previsto) - quitar < aCentimos(ss.cubierto)) {
      throw conflict(
        `Los seguros sociales de ${periodoTexto(ejercicio, mes)} ya están pagados con la cuota de estas nóminas: anula antes el pago de los seguros sociales y vuelve a pagarlo después de corregirlas.`,
      );
    }
  }

  const originales = await prisma.journalEntry.findMany({
    where: { companyId, id: { in: contabilizadas.map((n) => n.asientoId).filter((x): x is string => !!x) } },
    include: { lineas: true },
  });
  const porId = new Map(originales.map((a) => [a.id, a]));
  const abiertoPorFecha = new Map<string, boolean>();
  for (const a of originales) {
    const f = a.fecha.toISOString().slice(0, 10);
    if (!abiertoPorFecha.has(f)) abiertoPorFecha.set(f, await periodoAbiertoEn(companyId, f));
  }
  const hayCerrados = [...abiertoPorFecha.values()].some((v) => !v);
  let fechaAnulacion = opciones.fecha ?? hoyEspana();
  if (hayCerrados) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(fechaAnulacion)) throw badRequest('La fecha de anulación no es válida (AAAA-MM-DD).');
    await comprobarFechaAbierta(companyId, fechaAnulacion);
  } else fechaAnulacion = '';
  // B9-2-02-R3: las fechas en las que se va a tocar el diario (la de cada asiento que pasa a
  // REVERSED y, si hay contraasientos, la de anulacion) se comprueban otra vez dentro de la
  // transaccion, bloqueadas: si entretanto bloquearon el mes o cerraron el ejercicio, no se
  // anula nada y al repetir ya sale por el otro camino.
  const fechasQueSeTocan = [...new Set([...[...abiertoPorFecha].filter(([, abierto]) => abierto).map(([f]) => f), ...(fechaAnulacion ? [fechaAnulacion] : [])])].sort();
  for (const fecha of fechasQueSeTocan) await prepararBloqueoFecha(companyId, fecha);

  return conReintento(() =>
    prisma.$transaction(async (tx) => {
      for (const fecha of fechasQueSeTocan) await bloquearYComprobarFechaAbierta(tx, companyId, fecha);
      const asientosRevertidos: string[] = [];
      const contraasientos: ResultadoAnulacion['contraasientos'] = [];
      for (const n of contabilizadas) {
        const original = n.asientoId ? porId.get(n.asientoId) : undefined;
        let asientoAnulacionId: string | null = null;
        if (original && original.estado !== 'REVERSED') {
          const abierto = abiertoPorFecha.get(original.fecha.toISOString().slice(0, 10)) ?? true;
          if (abierto) {
            await tx.journalEntry.update({ where: { id: original.id }, data: { estado: 'REVERSED' } });
            asientosRevertidos.push(original.numeroAsiento);
          } else {
            const contra = await crearAsientoConApuntes(companyId, {
              tx,
              fecha: fechaAnulacion,
              concepto: `Anulación ${original.descripcion} (${original.numeroAsiento})`.slice(0, 190),
              apuntes: original.lineas.map((l) => ({ subcuenta: l.accountCode, concepto: l.accountName, debe: Number(l.haber), haber: Number(l.debe) })),
              origen: 'NOMINA',
              invoiceId: n.id,
              invoiceType: 'NOMINA',
              referencia: `REV ${original.numeroAsiento}`,
              exigirCuadre: true,
              permitirInactivas: true,
            });
            asientoAnulacionId = String(contra.asiento.idasiento);
            contraasientos.push({ nominaId: n.id, asientoId: asientoAnulacionId, numero: String(contra.asiento.numero) });
          }
        }
        const r = await tx.nomina.updateMany({
          where: { id: n.id, estado: 'CONTABILIZADA' },
          data: {
            estado: estadoFinal,
            asientoId: estadoFinal === 'BORRADOR' ? null : n.asientoId,
            asientoAnulacionId,
            anuladaEn: new Date(),
          },
        });
        if (r.count !== 1) throw conflict('Alguna nómina ha cambiado de estado mientras tanto: vuelve a cargar el mes.');
      }
      if (borradores.length) {
        await tx.nomina.updateMany({ where: { id: { in: borradores.map((b) => b.id) }, estado: 'BORRADOR' }, data: { estado: 'ANULADA', anuladaEn: new Date() } });
      }
      if (opciones.userId) {
        await registrarAuditoriaEnTransaccion(tx, {
          userId: opciones.userId,
          companyId,
          action: 'ANULAR_NOMINAS',
          resourceType: 'NOMINA',
          resourceId: `${ejercicio}-${mm(mes)}`,
          meta: {
            motivo: opciones.motivo ?? null,
            anuladas: contabilizadas.length + borradores.length,
            estadoFinal,
            revertidos: asientosRevertidos,
            contraasientos: contraasientos.map((c) => c.numero),
          },
        });
      }
      return {
        ejercicio,
        mes,
        anuladas: contabilizadas.length + borradores.length,
        estadoFinal,
        asientosRevertidos,
        contraasientos,
      };
    }, OPCIONES_TX),
  );
}

// ---------------------------------------------------------------------------
// Resumen mensual (GET /nominas/resumen; el 111 ya no lo usa: services/nominas/fiscal.ts)
// ---------------------------------------------------------------------------

/**
 * Totales por mes del ejercicio. Los meses con nominas por trabajador se
 * calculan con ellas (sin las anuladas); los demas usan el resumen antiguo
 * (NominaResumen), y si un mes tiene varios, el ultimo grabado (antes se podia
 * grabar dos veces el mismo mes y el 111 lo sumaba doble).
 * totalBruto = dinerario sujeto a retencion (bruto dinerario + indemnizacion sujeta).
 */
export async function listarResumenesNominas(companyId: string, ejercicio: number): Promise<NominaResumen[]> {
  const porMes = new Map<number, NominaResumen>();
  const db = prisma as unknown as { nomina?: { findMany?: unknown } };
  if (typeof db.nomina?.findMany === 'function') {
    const nominas = await prisma.nomina.findMany({ where: { companyId, ejercicio, estado: { not: 'ANULADA' } } });
    const grupos = new Map<number, typeof nominas>();
    for (const n of nominas) grupos.set(n.mes, [...(grupos.get(n.mes) ?? []), n]);
    for (const [mes, lista] of grupos) {
      const s = (f: (n: (typeof nominas)[number]) => unknown) => round2(lista.reduce((a, n) => a + aCentimos(Number(f(n) ?? 0)), 0) / 100);
      porMes.set(mes, {
        id: `nominas-${ejercicio}-${mes}`,
        companyId,
        mes,
        ejercicio,
        totalBruto: round2(s((n) => n.brutoDinerario) + s((n) => n.indemnizacionSujeta)),
        totalSeguridadSocialEmpresa: s((n) => n.ssEmpresa),
        totalSeguridadSocialTrabajador: s((n) => n.ssTrabajador),
        totalIRPF: s((n) => n.irpf),
        totalLiquido: s((n) => n.liquido),
        origen: 'nominas',
        perceptores: new Set(lista.map((n) => n.empleadoId)).size,
      });
    }
  }
  const antiguos = await prisma.nominaResumen.findMany({ where: { companyId, ejercicio }, orderBy: { createdAt: 'desc' } });
  const grabadosPorMes = new Map<number, number>();
  for (const r of antiguos) grabadosPorMes.set(r.mes, (grabadosPorMes.get(r.mes) ?? 0) + 1);
  for (const r of antiguos) {
    if (porMes.has(r.mes)) continue; // el mas reciente ya esta, o el mes tiene nominas por trabajador
    porMes.set(r.mes, {
      id: r.id,
      companyId: r.companyId,
      mes: r.mes,
      ejercicio: r.ejercicio,
      totalBruto: Number(r.totalBruto),
      totalSeguridadSocialEmpresa: Number(r.totalSeguridadSocialEmpresa),
      totalSeguridadSocialTrabajador: Number(r.totalSeguridadSocialTrabajador),
      totalIRPF: Number(r.totalIRPF),
      totalLiquido: Number(r.totalLiquido),
      origen: 'resumen',
      // Mas de uno: solo cuenta este (el ultimo), y el 111 avisa de los demas.
      ...((grabadosPorMes.get(r.mes) ?? 0) > 1 ? { resumenesGrabados: grabadosPorMes.get(r.mes) } : {}),
    });
  }
  return [...porMes.values()].sort((a, b) => a.mes - b.mes);
}

// ---------------------------------------------------------------------------
// Plantilla
// ---------------------------------------------------------------------------

/** Excel con las columnas que reconoce el importador (y una hoja de instrucciones). */
export function generarPlantillaNominas(): Buffer {
  const wb = XLSX.utils.book_new();
  const hoja = XLSX.utils.aoa_to_sheet([TITULOS_PLANTILLA.map(([, t]) => t)]);
  hoja['!cols'] = TITULOS_PLANTILLA.map(([, t]) => ({ wch: Math.max(12, t.length + 2) }));
  XLSX.utils.book_append_sheet(wb, hoja, 'Nóminas');
  const instrucciones = [
    ['Una fila por trabajador y nómina. Importes en euros, con coma o punto decimal.'],
    ['Obligatorias: NIF, Total devengado, Líquido a percibir, SS trabajador, IRPF y SS empresa (con 0 si no hay importe). Si falta otra columna de importe, se toma 0.'],
    ['Mes: 01/2026, 2026-01 o "enero 2026". Si no hay columna Mes, se indica al importar.'],
    ['Tipo: ordinaria (por defecto), extra, atrasos, finiquito o complementaria.'],
    ['Cuadre de cada fila: devengado (incluida la especie) - SS trabajador - IRPF - especie - embargos - anticipos - otras deducciones = líquido (1 céntimo de margen).'],
    ['Los títulos de A3, Nominasol o Sage también se reconocen ("Aportación trabajador", "Coste SS empresa"...). Si alguno no, se indica a mano en la vista previa.'],
    [],
    ['Columna', 'Dato'],
    ...TITULOS_PLANTILLA.map(([campo, t]) => [t, ETIQUETAS_CAMPOS[campo]]),
  ];
  const hojaInstr = XLSX.utils.aoa_to_sheet(instrucciones);
  hojaInstr['!cols'] = [{ wch: 28 }, { wch: 60 }];
  XLSX.utils.book_append_sheet(wb, hojaInstr, 'Instrucciones');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
}

export { fmtEuros };
export type { CuadreNomina };
