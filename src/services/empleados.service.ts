/**
 * Trabajadores de la empresa (para las nominas). Alta, edicion, baja y borrado
 * (solo si no tienen nominas). El NIF/NIE se valida con su letra de control y
 * el numero de afiliacion (NAF) con sus digitos de control.
 */
import { Prisma } from '@prisma/client';
import { prisma, type TransaccionBD } from '../config/database';
import { badRequest, conflict, notFound } from '../utils/http-errors';
import type { EmpleadoDTO } from '../domain/nominas.model';
import { registrarAuditoriaEnTransaccion } from './auditoria.service';
import {
  bajaSchema,
  empleadoActualizarSchema,
  empleadoCrearSchema,
  parsear,
  type EmpleadoActualizar,
} from './nominas/esquemas';
import { datosCifradosEmpleado, leerDiscapacidad, leerNaf } from './nominas/cifradoEmpleado';

type FilaEmpleado = Awaited<ReturnType<typeof prisma.empleado.findFirstOrThrow>>;

/**
 * La ficha tal como sale por la API. `datoIlegible: true` (B7-E4-F1) marca la
 * ficha con un dato cifrado (NAF o discapacidad) que no se abre con la clave de
 * la aplicacion: ese dato sale a null. Aparece en el listado y en la respuesta de
 * la baja y la reactivacion (D24); ver o editar esa ficha responde 409 (exigirLegible).
 */
export type EmpleadoSalida = EmpleadoDTO & { datoIlegible?: true };

const CODIGO_ILEGIBLE = 'EMPLEADO_DATO_ILEGIBLE';
const NOMBRE_CAMPO = { naf: 'número de afiliación', discapacidad: 'discapacidad' } as const;
type CampoCifrado = keyof typeof NOMBRE_CAMPO;

/**
 * Descifra NAF y discapacidad sin dejar que un valor que no se abre (rotacion de
 * clave a medias, la API con otra clave o un dato estropeado) tumbe la peticion.
 * No registra ni devuelve nada del valor cifrado ni del error de descifrado.
 */
function leerCifrados(e: FilaEmpleado): { naf: string | null; discapacidad: number | null; ilegibles: CampoCifrado[] } {
  const ilegibles: CampoCifrado[] = [];
  let naf: string | null = null;
  let discapacidad: number | null = null;
  try {
    naf = leerNaf(e);
  } catch {
    ilegibles.push('naf');
  }
  try {
    discapacidad = leerDiscapacidad(e);
  } catch {
    ilegibles.push('discapacidad');
  }
  return { naf, discapacidad, ilegibles };
}

/**
 * 409 si algun dato cifrado de la ficha no se puede leer (como el certificado:
 * «No se puede leer el certificado guardado…»). Se llama ANTES de escribir.
 */
function exigirLegible(e: FilaEmpleado, alEditar: boolean): void {
  const { ilegibles } = leerCifrados(e);
  if (ilegibles.length === 0) return;
  const campos = ilegibles.map((c) => NOMBRE_CAMPO[c]).join(' y ');
  throw conflict(
    `No se pueden leer los datos protegidos de este trabajador (${campos}).${alEditar ? ' No se ha guardado ningún cambio.' : ''} Avisa a quien administra la aplicación.`,
    { codigo: CODIGO_ILEGIBLE, code: CODIGO_ILEGIBLE, campos: ilegibles },
  );
}

export const nombreCompleto = (e: { nombre: string; apellidos: string }): string => [e.nombre, e.apellidos].filter((s) => s?.trim()).join(' ').trim();

export function aEmpleadoDTO(e: FilaEmpleado): EmpleadoSalida {
  const cifrados = leerCifrados(e);
  return {
    id: e.id,
    companyId: e.companyId,
    nif: e.nif,
    nombre: e.nombre,
    apellidos: e.apellidos,
    nombreCompleto: nombreCompleto(e),
    // SEG-06: cifrados en reposo (o en claro si son anteriores).
    naf: cifrados.naf,
    fechaAlta: e.fechaAlta,
    fechaBaja: e.fechaBaja,
    tipoContrato: e.tipoContrato,
    jornadaParcial: e.jornadaParcial,
    grupoCotizacion: e.grupoCotizacion,
    porcentajeIrpfActual: e.porcentajeIrpfActual === null ? null : Number(e.porcentajeIrpfActual),
    clave190: e.clave190,
    subclave190: e.subclave190,
    provincia: e.provincia,
    anioNacimiento: e.anioNacimiento,
    situacionFamiliar: e.situacionFamiliar,
    nifConyuge: e.nifConyuge,
    discapacidad: cifrados.discapacidad,
    movilidadGeografica: e.movilidadGeografica,
    subcuenta465: e.subcuenta465,
    activo: e.activo,
    observaciones: e.observaciones,
    createdAt: e.createdAt,
    updatedAt: e.updatedAt,
    ...(cifrados.ilegibles.length > 0 ? { datoIlegible: true as const } : {}),
  };
}

/**
 * B9-5-14: lo que cambio en una edicion, para la auditoria. No va en la respuesta. Del numero
 * de afiliacion, la discapacidad (dato de salud), los datos familiares, las observaciones (texto
 * libre) y el % de IRPF (de su valor se deduce la situacion personal) solo queda el nombre del campo.
 */
interface CambiosEmpleado {
  cambios: Record<string, { antes: unknown; despues: unknown }>;
  camposSinDetalle?: string[];
}
const SIN_DETALLE = new Set(['naf', 'discapacidad', 'situacionFamiliar', 'nifConyuge', 'anioNacimiento', 'observaciones', 'porcentajeIrpfActual']);

/** Compara la ficha de antes con la guardada, solo en los campos escritos. Nunca lanza. */
function cambiosDeEmpleado(antes: EmpleadoSalida, escritos: string[], despues: EmpleadoSalida): CambiosEmpleado | undefined {
  try {
    const a = antes as unknown as Record<string, unknown>;
    const d = despues as unknown as Record<string, unknown>;
    const cambios: CambiosEmpleado['cambios'] = {};
    const sinDetalle: string[] = [];
    for (const campo of [...escritos].sort()) {
      const va = a[campo] ?? null;
      const vd = d[campo] ?? null;
      if (va === vd) continue;
      if (SIN_DETALLE.has(campo)) sinDetalle.push(campo);
      else cambios[campo] = { antes: va, despues: vd };
    }
    return sinDetalle.length ? { cambios, camposSinDetalle: sinDetalle } : { cambios };
  } catch {
    // Comparar no rompe la edicion: queda la fila sin el detalle.
    return undefined;
  }
}

/** D37: quien hace la operacion. Sin el (usos internos y pruebas) no se deja rastro. */
export interface ActorEmpleado {
  userId: string;
}

/**
 * D37: con `actor`, escribe y graba el rastro en la misma transaccion (o quedan las dos cosas o
 * ninguna). Sin el, solo escribe, como siempre. `rastro` da la accion, el trabajador y el detalle.
 * Ni `escribir` ni `rastro` pueden cifrar o descifrar (cifradoEmpleado): se hace antes o despues.
 */
async function escribirConRastro<T>(
  companyId: string,
  actor: ActorEmpleado | undefined,
  escribir: (db: TransaccionBD) => Promise<T>,
  rastro: (hecho: T) => { action: string; resourceId: string; meta?: Record<string, unknown> },
): Promise<T> {
  if (!actor) return escribir(prisma);
  return prisma.$transaction(async (tx) => {
    const hecho = await escribir(tx);
    await registrarAuditoriaEnTransaccion(tx, { userId: actor.userId, companyId, resourceType: 'EMPLEADO', ...rastro(hecho) });
    return hecho;
  });
}

const esDuplicado = (e: unknown) => e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002';

async function cargar(companyId: string, id: string): Promise<FilaEmpleado> {
  const e = await prisma.empleado.findFirst({ where: { id, companyId } });
  if (!e) throw notFound('Trabajador no encontrado.');
  return e;
}

function comprobarFechas(datos: { fechaAlta?: string | null; fechaBaja?: string | null }): void {
  if (datos.fechaAlta && datos.fechaBaja && datos.fechaBaja < datos.fechaAlta) {
    throw badRequest('La fecha de baja no puede ser anterior a la de alta.');
  }
}

export interface FiltroEmpleados {
  activos?: boolean;
  q?: string;
}

export async function listarEmpleados(companyId: string, filtro: FiltroEmpleados = {}): Promise<EmpleadoSalida[]> {
  const q = filtro.q?.trim();
  const filas = await prisma.empleado.findMany({
    where: {
      companyId,
      ...(filtro.activos === undefined ? {} : { activo: filtro.activos }),
      ...(q ? { OR: [{ nombre: { contains: q } }, { apellidos: { contains: q } }, { nif: { contains: q.toUpperCase() } }] } : {}),
    },
    orderBy: [{ activo: 'desc' }, { apellidos: 'asc' }, { nombre: 'asc' }],
    take: 2000,
  });
  return filas.map(aEmpleadoDTO);
}

export async function obtenerEmpleado(companyId: string, id: string): Promise<EmpleadoDTO & { nominas: number }> {
  const e = await cargar(companyId, id);
  exigirLegible(e, false);
  const nominas = await prisma.nomina.count({ where: { companyId, empleadoId: id } });
  return { ...aEmpleadoDTO(e), nominas };
}

export async function crearEmpleado(companyId: string, body: unknown, actor?: ActorEmpleado): Promise<EmpleadoDTO> {
  const d = parsear(empleadoCrearSchema, body);
  comprobarFechas(d);
  const existente = await prisma.empleado.findFirst({ where: { companyId, nif: d.nif }, select: { id: true } });
  if (existente) throw conflict(`Ya hay un trabajador con el NIF ${d.nif}.`, { empleadoId: existente.id });
  try {
    const data = {
      companyId,
      nif: d.nif,
      nombre: d.nombre,
      apellidos: d.apellidos ?? '',
      fechaAlta: d.fechaAlta ?? null,
      fechaBaja: d.fechaBaja ?? null,
      tipoContrato: d.tipoContrato ?? 'INDEFINIDO',
      jornadaParcial: d.jornadaParcial ?? false,
      grupoCotizacion: d.grupoCotizacion ?? null,
      porcentajeIrpfActual: d.porcentajeIrpfActual ?? null,
      clave190: d.clave190 ?? 'A',
      subclave190: d.subclave190 ?? null,
      provincia: d.provincia ?? null,
      anioNacimiento: d.anioNacimiento ?? null,
      situacionFamiliar: d.situacionFamiliar ?? null,
      nifConyuge: d.nifConyuge ?? null,
      movilidadGeografica: d.movilidadGeografica ?? null,
      activo: d.activo ?? !d.fechaBaja,
      observaciones: d.observaciones ?? null,
      // SEG-06: NAF y discapacidad, solo cifrados (las columnas en claro a NULL).
      ...datosCifradosEmpleado(companyId, { naf: d.naf ?? null, discapacidad: d.discapacidad ?? null }),
    };
    const e = await escribirConRastro(
      companyId,
      actor,
      (db) => db.empleado.create({ data }),
      (fila) => ({ action: 'CREAR_EMPLEADO', resourceId: fila.id, meta: { nif: fila.nif, nombre: nombreCompleto(fila) } }),
    );
    return aEmpleadoDTO(e);
  } catch (e) {
    if (esDuplicado(e)) throw conflict(`Ya hay un trabajador con el NIF ${d.nif}.`);
    throw e;
  }
}

export async function actualizarEmpleado(companyId: string, id: string, body: unknown, actor?: ActorEmpleado): Promise<EmpleadoDTO> {
  const d: EmpleadoActualizar = parsear(empleadoActualizarSchema, body);
  const actual = await cargar(companyId, id);
  // B7-E4-F1: antes de escribir nada (si no, se guardaba y despues se respondia 500).
  // D24: la reactivacion pura (lo que manda el boton «Reactivar»: activo y sin fecha de
  // baja, nada mas) pasa aunque la ficha tenga un dato protegido ilegible, porque no lee
  // ni escribe esos datos. Cualquier otra edicion de esa ficha sigue en 409.
  const escritos = Object.keys(d).filter((k) => (d as Record<string, unknown>)[k] !== undefined);
  const soloReactivar = d.activo === true && (d.fechaBaja === undefined || d.fechaBaja === null) && escritos.every((k) => k === 'activo' || k === 'fechaBaja');
  const reactivarIlegible = soloReactivar && leerCifrados(actual).ilegibles.length > 0;
  if (!reactivarIlegible) exigirLegible(actual, true);
  comprobarFechas({ fechaAlta: d.fechaAlta === undefined ? actual.fechaAlta : d.fechaAlta, fechaBaja: d.fechaBaja === undefined ? actual.fechaBaja : d.fechaBaja });
  if (d.nif && d.nif !== actual.nif) {
    // Las nominas ya registradas se declaran con este NIF (111, 190).
    const nominas = await prisma.nomina.count({ where: { companyId, empleadoId: id } });
    if (nominas > 0) throw conflict(`No se puede cambiar el NIF: el trabajador ya tiene ${nominas} nómina(s). Si el NIF estaba mal, anula y borra sus nóminas o crea otro trabajador.`);
  }
  const data: Prisma.EmpleadoUpdateInput = {};
  for (const [k, v] of Object.entries(d)) {
    if (v !== undefined) (data as Record<string, unknown>)[k] = k === 'apellidos' ? (v ?? '') : v;
  }
  // SEG-06: NAF y discapacidad, solo cifrados. Lo que siga en claro de antes se
  // cifra tambien en cualquier edicion (aunque no se toque ese campo). D24: salvo en la
  // reactivacion de una ficha ilegible, que no toca ni las columnas en claro ni las cifradas.
  if (!reactivarIlegible) {
    Object.assign(
      data,
      datosCifradosEmpleado(companyId, {
        naf: d.naf !== undefined ? d.naf : actual.naf !== null ? leerNaf(actual) : undefined,
        discapacidad: d.discapacidad !== undefined ? d.discapacidad : actual.discapacidad !== null ? leerDiscapacidad(actual) : undefined,
      }),
    );
  }
  // Para el rastro, que se compara dentro de la transaccion (donde no se puede descifrar): la ficha
  // de antes ya descifrada y, de la guardada, los datos protegidos tal como han llegado.
  const antes = aEmpleadoDTO(actual);
  const enClaro = { naf: d.naf || null, nafEnc: null, discapacidad: d.discapacidad ?? null, discapacidadEnc: null };
  try {
    // La subcuenta 465 no lleva el nombre (ver etiquetaTrabajador): no hay que renombrarla.
    const e = await escribirConRastro(
      companyId,
      actor,
      (db) => db.empleado.update({ where: { id: actual.id }, data }),
      (fila) => ({
        action: 'EDITAR_EMPLEADO',
        resourceId: fila.id,
        meta: cambiosDeEmpleado(antes, escritos, aEmpleadoDTO({ ...fila, ...enClaro })) as Record<string, unknown> | undefined,
      }),
    );
    return aEmpleadoDTO(e);
  } catch (e) {
    if (esDuplicado(e)) throw conflict(`Ya hay un trabajador con el NIF ${d.nif}.`);
    throw e;
  }
}

/** Baja del trabajador (deja de salir como activo; sus nominas siguen ahi). */
export async function darDeBajaEmpleado(companyId: string, id: string, body: unknown, actor?: ActorEmpleado): Promise<EmpleadoDTO> {
  const d = parsear(bajaSchema, body);
  const actual = await cargar(companyId, id);
  // D24: la baja no lee ni escribe los datos protegidos (solo fecha, activo y observaciones),
  // asi que una ficha con un dato ilegible tambien se puede dar de baja.
  comprobarFechas({ fechaAlta: actual.fechaAlta, fechaBaja: d.fechaBaja });
  const data = { fechaBaja: d.fechaBaja, activo: false, ...(d.observaciones !== undefined ? { observaciones: d.observaciones } : {}) };
  const e = await escribirConRastro(
    companyId,
    actor,
    (db) => db.empleado.update({ where: { id: actual.id }, data }),
    (fila) => ({ action: 'BAJA_EMPLEADO', resourceId: fila.id, meta: { fechaBaja: fila.fechaBaja } }),
  );
  return aEmpleadoDTO(e);
}

/** Borra un trabajador sin nominas (si tiene, hay que darlo de baja). */
export async function borrarEmpleado(companyId: string, id: string, actor?: ActorEmpleado): Promise<void> {
  const actual = await cargar(companyId, id);
  const nominas = await prisma.nomina.count({ where: { companyId, empleadoId: id } });
  if (nominas > 0) throw conflict(`El trabajador tiene ${nominas} nómina(s): no se puede borrar. Dale de baja.`);
  await escribirConRastro(
    companyId,
    actor,
    async (db) => {
      await db.empleado.delete({ where: { id: actual.id } });
    },
    // B9-5-14: a quien correspondia (tras el borrado ya no se puede leer).
    () => ({ action: 'BORRAR_EMPLEADO', resourceId: actual.id, meta: { nif: actual.nif, nombre: nombreCompleto(actual) } }),
  );
}
