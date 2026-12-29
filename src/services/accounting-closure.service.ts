import { z } from 'zod';
import { badRequest, forbidden, notFound } from '../utils/http-errors';
import { prisma } from '../config/database';
import { getObject, putObject } from '../utils/storage';
import { borrarFicheroSuelto } from '../utils/fichero-suelto';
import { conReintento } from '../utils/reintento';
import { registrarAuditoriaEnTransaccion } from './auditoria.service';

// Reexportado para los tests y otros modulos que ya lo importaban de aqui.
export { nombreSeguro } from '../utils/nombre-seguro';
import { marcaSubida, nombreSeguro, recortarNombre } from '../utils/nombre-seguro';
import { MIME_XLSX, tipoPermitido } from '../utils/archivo-subido';
import { fundirFilas, type LectorContable } from './nominas/lecturaAgrupada';
import { leerDatosComparativo } from './puestaEnMarcha/puestaEnMarcha.service';

/** Tipos que admite un archivo de cierre (comprobados por el contenido). */
const TIPOS_CIERRE = ['application/pdf', MIME_XLSX, 'text/plain'];

/** Que documento es (AccountingClosureFile.tipoContenido). */
export const CONTENIDOS_CIERRE = ['BALANCE_GENERAL', 'CUENTA_RESULTADOS', 'MEMORIA', 'LIBROS_DIARIOS', 'LIBRO_MAYOR', 'OTRO'] as const;

/**
 * Los que llevan las cuentas una a una, con las de cada trabajador (D22). El balance también: es el
 * tipo que se pone si no se dice cuál, y puede ser un sumas y saldos.
 */
const CON_DETALLE_DE_NOMINAS: readonly string[] = ['BALANCE_GENERAL', 'LIBROS_DIARIOS', 'LIBRO_MAYOR'];

/** Lo que se devuelve de cada archivo: sin storagePath, que es interno. */
const CAMPOS_ARCHIVO = {
  id: true,
  ejercicio: true,
  nombre: true,
  tipoArchivo: true,
  mimeType: true,
  fileSize: true,
  tipoContenido: true,
  uploadedBy: true,
  uploadedAt: true,
} as const;
const CON_ARCHIVOS = { archivos: { select: CAMPOS_ARCHIVO, orderBy: { uploadedAt: 'desc' } } } as const;

/**
 * Crear un cierre de ejercicio contable.
 * D37: el cierre y su rastro (CREAR_CIERRE_PERIODO) van en una transacción.
 */
export async function crearCierrePeriodo(
  companyId: string,
  ejercicio: number,
  userId?: string,
): Promise<any> {
  // Validar que no existe cierre previo
  const existe = await prisma.accountingClosure.findFirst({
    where: { companyId, ejercicio },
  });

  if (existe) throw badRequest(`Ya existe cierre para el ejercicio ${ejercicio}.`);

  return prisma.$transaction(async (tx) => {
    const cierre = await tx.accountingClosure.create({
      data: {
        companyId,
        ejercicio,
        estado: 'ABIERTO',
      },
    });
    await registrarAuditoriaEnTransaccion(tx, {
      userId: userId ?? 'SYSTEM',
      companyId,
      action: 'CREAR_CIERRE_PERIODO',
      resourceType: 'ACCOUNTING_CLOSURE',
      resourceId: cierre.id,
      meta: { ejercicio },
    });
    return cierre;
  });
}

/**
 * Listar cierres contables de una empresa.
 */
export async function listarCierres(
  companyId: string,
  filtros?: { estado?: string; desde?: number; hasta?: number },
) {
  const where: any = { companyId };

  if (filtros?.estado) where.estado = filtros.estado;
  if (filtros?.desde || filtros?.hasta) {
    where.ejercicio = {};
    if (filtros.desde) where.ejercicio.gte = filtros.desde;
    if (filtros.hasta) where.ejercicio.lte = filtros.hasta;
  }

  const cierres = await prisma.accountingClosure.findMany({
    where,
    include: CON_ARCHIVOS,
    orderBy: { ejercicio: 'desc' },
  });

  return cierres;
}

/**
 * Obtener cierre por ejercicio.
 */
export async function obtenerCierre(
  companyId: string,
  ejercicio: number,
): Promise<any> {
  const cierre = await prisma.accountingClosure.findFirst({
    where: { companyId, ejercicio },
    include: CON_ARCHIVOS,
  });

  if (!cierre) throw notFound(`Cierre del ejercicio ${ejercicio} no encontrado.`);
  return cierre;
}

/** Estados del documento de cierre (no son el estado del ejercicio). */
export const ESTADOS_CIERRE = ['ABIERTO', 'EN_CIERRE', 'CERRADO', 'REABIERTO'] as const;

/**
 * Cambiar estado de un cierre.
 * D37: el cambio y su rastro (CAMBIAR_ESTADO_CIERRE, con el estado tal y como se pidió) van en una transacción.
 */
export async function cambiarEstadoCierre(
  companyId: string,
  ejercicio: number,
  nuevoEstado: string,
  datos?: any,
  userId?: string,
): Promise<any> {
  // Antes aceptaba cualquier texto como estado.
  const estado = String(nuevoEstado ?? '').trim().toUpperCase();
  if (!(ESTADOS_CIERRE as readonly string[]).includes(estado)) {
    throw badRequest(`Estado no válido: "${nuevoEstado}". Usa ${ESTADOS_CIERRE.join(', ')}.`, { campo: 'estado' });
  }
  const cierre = await obtenerCierre(companyId, ejercicio);

  return prisma.$transaction(async (tx) => {
    const actualizado = await tx.accountingClosure.update({
      where: { id: cierre.id },
      data: {
        estado,
        cierreContable: datos?.cierreContable,
        balanceGeneral: datos?.balanceGeneral,
        cuentaResultados: datos?.cuentaResultados,
        observaciones: datos?.observaciones,
        fechaCierre: estado === 'CERRADO' ? new Date() : null,
      },
    });
    await registrarAuditoriaEnTransaccion(tx, {
      userId: userId ?? 'SYSTEM',
      companyId,
      action: 'CAMBIAR_ESTADO_CIERRE',
      resourceType: 'ACCOUNTING_CLOSURE',
      resourceId: actualizado.id,
      meta: { estado: nuevoEstado },
    });
    return actualizado;
  });
}

/**
 * Subir archivo de cierre (PDF, Excel, etc.). El primero de un ejercicio crea
 * su archivo; si el fichero no vale, no se crea nada.
 * D37: el archivo del ejercicio, el documento y su rastro (SUBIR_ARCHIVO_CIERRE, a nombre de
 * `subidoPor`) van en una transacción, con el fichero ya subido; si no se guarda, se borra.
 */
export async function subirArchivoCierre(
  companyId: string,
  ejercicio: number,
  archivo: { buffer: Buffer; originalname: string; mimetype: string },
  tipoContenido: string,
  subidoPor?: string,
) {
  if (!(CONTENIDOS_CIERRE as readonly string[]).includes(tipoContenido)) {
    throw badRequest(`Tipo de documento no válido. Usa ${CONTENIDOS_CIERRE.join(', ')}.`, { campo: 'tipoContenido' });
  }

  // Determinar tipo de archivo por el contenido, no por el mime o el nombre
  // que manda el cliente (SEG-13): PDF, XLSX o texto plano.
  const mimeReal = tipoPermitido(archivo.buffer, TIPOS_CIERRE);
  if (!mimeReal) throw badRequest('El archivo de cierre tiene que ser un PDF, un Excel (.xlsx) o un texto (CSV, TXT).');
  const tipoArchivo = mimeReal === 'application/pdf' ? 'PDF' : mimeReal === MIME_XLSX ? 'EXCEL' : 'TXT';

  // Guardar archivo: Blob privado en Vercel, disco en local (utils/storage).
  // En Vercel no se puede escribir en el disco del proyecto.
  const nombre = nombreSeguro(archivo.originalname);
  const key = `accounting-closures/${companyId}/${ejercicio}/${marcaSubida()}-${recortarNombre(nombre, 58)}`;
  const storagePath = await putObject(key, archivo.buffer, mimeReal);

  // Crear registro de archivo
  const guardar = () =>
    prisma.$transaction(async (tx) => {
      const where = { companyId, ejercicio };
      const cierre = (await tx.accountingClosure.findFirst({ where })) ?? (await tx.accountingClosure.create({ data: { ...where, estado: 'ABIERTO' } }));
      const archivoRegistro = await tx.accountingClosureFile.create({
        select: CAMPOS_ARCHIVO,
        data: {
          closureId: cierre.id,
          companyId,
          nombre,
          tipoArchivo,
          mimeType: mimeReal,
          fileSize: archivo.buffer.length,
          storagePath,
          ejercicio,
          tipoContenido,
          uploadedBy: subidoPor ?? null,
        },
      });
      await registrarAuditoriaEnTransaccion(tx, {
        userId: subidoPor ?? 'SYSTEM',
        companyId,
        action: 'SUBIR_ARCHIVO_CIERRE',
        resourceType: 'ACCOUNTING_CLOSURE_FILE',
        resourceId: archivoRegistro.id,
        meta: { tipoArchivo: archivoRegistro.tipoArchivo, tipoContenido },
      });
      return archivoRegistro;
    });
  try {
    // Dos primeras subidas a la vez usan el mismo archivo: la que llega tarde repite y ya lo encuentra.
    return await conReintento(guardar);
  } catch (e) {
    await borrarFicheroSuelto(storagePath, () => prisma.accountingClosureFile.count({ where: { companyId, storagePath } }));
    throw e;
  }
}

/**
 * Un archivo del cierre, para descargarlo. Solo si es de esa empresa y ese ejercicio y, si puede
 * llevar el detalle de las nóminas, con ese permiso (como los libros oficiales: exigirNominasParaDescargar).
 */
export async function leerArchivoCierre(companyId: string, ejercicio: number, archivoId: string, lector: LectorContable) {
  const a = await prisma.accountingClosureFile.findFirst({ where: { id: archivoId, companyId, ejercicio } });
  if (!a) throw notFound('Ese documento no está en el archivo de cierres.');
  if (!lector.verNominas && CON_DETALLE_DE_NOMINAS.includes(a.tipoContenido)) {
    throw forbidden('Este documento puede incluir el detalle de las nóminas de cada trabajador: para descargarlo hace falta también el permiso de Nóminas.');
  }
  return { buffer: await getObject(a.storagePath), nombre: a.nombre, tipo: a.mimeType };
}

/**
 * Listar archivos de un cierre.
 */
export async function listarArchivosCierre(
  companyId: string,
  ejercicio: number,
): Promise<any> {
  const cierre = await obtenerCierre(companyId, ejercicio);

  const archivos = await prisma.accountingClosureFile.findMany({
    where: { closureId: cierre.id },
    select: CAMPOS_ARCHIVO,
    orderBy: { uploadedAt: 'desc' },
  });

  return archivos;
}

/** Estados que admite un ejercicio anterior. */
const ESTADOS_EJERCICIO_ANTERIOR = ['BORRADOR', 'CONFIRMADO', 'AUDITADO'] as const;
/** Importe que cabe en DECIMAL(14,2), redondeado a centimos. */
const importeEjercicioAnterior = z
  .number()
  .finite()
  .min(-999_999_999_999.99)
  .max(999_999_999_999.99)
  .transform((v) => Math.round(v * 100) / 100);
/** PriorYearData.datosJSON y observaciones son TEXT (64 KB). */
const textoEjercicioAnterior = z
  .string()
  .refine((s) => Buffer.byteLength(s, 'utf8') <= 65_000, 'Demasiado largo')
  .nullable();

/**
 * Lista blanca de lo que se puede guardar de un ejercicio anterior. `.strict()`:
 * cualquier otro campo (companyId, id, ejercicio, fechas...) es un 400. Antes el
 * cuerpo iba entero a Prisma y un `companyId` en el dejaba la fila en otra empresa.
 */
const esquemaEjercicioAnterior = z
  .object({
    estado: z.enum(ESTADOS_EJERCICIO_ANTERIOR),
    baseImponible: importeEjercicioAnterior,
    ivaDevengado: importeEjercicioAnterior,
    ivaRepercutido: importeEjercicioAnterior,
    irpfRetenido: importeEjercicioAnterior,
    gasto: importeEjercicioAnterior,
    ingresos: importeEjercicioAnterior,
    beneficio: importeEjercicioAnterior,
    datosJSON: textoEjercicioAnterior,
    observaciones: textoEjercicioAnterior,
  })
  .partial()
  .strict();

export type CamposEjercicioAnterior = z.infer<typeof esquemaEjercicioAnterior>;

/** Del cuerpo de la peticion, SOLO los campos permitidos y validados; si no, 400 con el campo. */
export function camposEjercicioAnterior(datos: unknown): CamposEjercicioAnterior {
  const r = esquemaEjercicioAnterior.safeParse(datos ?? {});
  if (r.success) return r.data;
  const fallo = r.error.issues[0];
  const campo = fallo.code === 'unrecognized_keys' ? fallo.keys[0] : String(fallo.path[0] ?? '');
  if (fallo.code === 'unrecognized_keys') {
    throw badRequest(`El campo «${campo}» no se puede enviar. La empresa y el ejercicio salen de la dirección, no del cuerpo.`, { campo });
  }
  throw badRequest(campo ? `El valor de «${campo}» no es válido.` : 'Los datos del ejercicio no son válidos.', campo ? { campo } : undefined);
}

/**
 * D22: la fila tal y como la ve el `lector`. Los saldos guardados llevan una 465
 * por trabajador, con el nombre que traía el fichero: sin permiso de Nóminas van
 * en una sola. Un datosJSON que no tiene la forma de la app no se puede fundir y
 * no sale. Sin lector (usos internos) no cambia: el CONTROLADOR lo pasa siempre.
 */
function paraLector<T extends { datosJSON: string | null }>(fila: T, lector?: LectorContable): T {
  if (lector?.verNominas !== false || !fila.datosJSON) return fila;
  const datos = leerDatosComparativo(fila.datosJSON);
  if (!datos) return { ...fila, datosJSON: null };
  const cuentas = fundirFilas(datos.cuentas, { cuenta: 'codigo', nombre: 'nombre', importes: ['saldo'] });
  return { ...fila, datosJSON: JSON.stringify({ formato: datos.formato, cuentas }) };
}

/**
 * Crear o actualizar datos de ejercicio anterior. La empresa y el ejercicio
 * salen de la ruta, nunca de `datos`.
 * D37: los datos y su rastro (GUARDAR_DATOS_EJERCICIO) van en una transacción.
 */
export async function guardarDatosEjercicioAnterior(companyId: string, ejercicio: number, datos: unknown, lector?: LectorContable, userId?: string) {
  const campos = camposEjercicioAnterior(datos);
  // upsert por la clave unica (empresa, ejercicio): si dos peticiones lo crean a la vez, la que
  // llega tarde repite y actualiza.
  const fila = await conReintento(() =>
    prisma.$transaction(async (tx) => {
      const guardada = await tx.priorYearData.upsert({
        where: { companyId_ejercicio: { companyId, ejercicio } },
        update: campos,
        create: { ...campos, estado: campos.estado ?? 'BORRADOR', companyId, ejercicio },
      });
      await registrarAuditoriaEnTransaccion(tx, {
        userId: userId ?? 'SYSTEM',
        companyId,
        action: 'GUARDAR_DATOS_EJERCICIO',
        resourceType: 'PRIOR_YEAR_DATA',
        resourceId: guardada.id,
        meta: { ejercicio },
      });
      return guardada;
    }),
  );
  return paraLector(fila, lector);
}

/**
 * Obtener datos de ejercicio anterior.
 */
export async function obtenerDatosEjercicioAnterior(
  companyId: string,
  ejercicio: number,
  lector?: LectorContable,
): Promise<any> {
  const datos = await prisma.priorYearData.findFirst({
    where: { companyId, ejercicio },
  });

  if (!datos) throw notFound(`Datos del ejercicio ${ejercicio} no encontrados.`);
  return paraLector(datos, lector);
}

/**
 * Listar ejercicios anteriores (con datos).
 */
export async function listarEjerciciosAnteriores(
  companyId: string,
  filtros?: { desde?: number; hasta?: number },
  lector?: LectorContable,
): Promise<any> {
  const where: any = { companyId };

  if (filtros?.desde || filtros?.hasta) {
    where.ejercicio = {};
    if (filtros.desde) where.ejercicio.gte = filtros.desde;
    if (filtros.hasta) where.ejercicio.lte = filtros.hasta;
  }

  const ejercicios = await prisma.priorYearData.findMany({
    where,
    orderBy: { ejercicio: 'desc' },
  });

  return ejercicios.map((e) => paraLector(e, lector));
}

/**
 * Obtener comparativa entre años (para análisis).
 */
export async function obtenerComparativa(
  companyId: string,
  ejercicio1: number,
  ejercicio2: number,
  lector?: LectorContable,
): Promise<any> {
  const datos1 = await obtenerDatosEjercicioAnterior(companyId, ejercicio1, lector);
  const datos2 = await obtenerDatosEjercicioAnterior(companyId, ejercicio2, lector);

  return {
    ejercicio1: datos1,
    ejercicio2: datos2,
    variaciones: {
      ivaDevengado: datos2.ivaDevengado - datos1.ivaDevengado,
      ivaRepercutido: datos2.ivaRepercutido - datos1.ivaRepercutido,
      irpfRetenido: datos2.irpfRetenido - datos1.irpfRetenido,
      gasto: datos2.gasto - datos1.gasto,
      ingresos: datos2.ingresos - datos1.ingresos,
      beneficio: datos2.beneficio - datos1.beneficio,
    },
  };
}

export const accountingClosureService = {
  crearCierrePeriodo,
  listarCierres,
  obtenerCierre,
  cambiarEstadoCierre,
  subirArchivoCierre,
  leerArchivoCierre,
  listarArchivosCierre,
  guardarDatosEjercicioAnterior,
  obtenerDatosEjercicioAnterior,
  listarEjerciciosAnteriores,
  obtenerComparativa,
};
