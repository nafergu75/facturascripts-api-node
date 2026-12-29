import { prisma, type TransaccionBD } from '../config/database';
import { badRequest, conflict, HttpError, notFound } from '../utils/http-errors';
import { crearZip, nombresZip, sha256, ZipEntry } from '../utils/zip';
import { guardarArtefacto, leerArtefacto } from './registroMercantil.helpers';
import { fiscalYearsService } from './fiscalYears.service';
import { EstadoPaquete, puedeTransicionarPaquete } from '../domain/registroMercantil.model';
import { comprobarFechaPresentacion } from '../domain/presentacionRegistro';
import { hoyEspana } from '../utils/fechas';
import { registrarAuditoriaEnTransaccion } from './auditoria.service';
import { borrarFicheroSuelto } from '../utils/fichero-suelto';
import { marcaSubida } from '../utils/nombre-seguro';
import { conReintentoConflicto } from '../utils/reintento';
import { AISLAMIENTO_LIBROS, bloquearEjercicioDeLibros } from './booksService';

export interface PresentacionInput {
  status?: string; // se espera 'FILED'
  filedAt?: string;
  registryOffice?: string;
  registryEntryNumber?: string;
  csvJustificante?: string;
}

const PREPARAR_SIN_CERRAR = 'No se puede preparar el expediente: el ejercicio no está cerrado.';
const PRESENTAR_SIN_CERRAR = 'No se puede anotar la presentación: el ejercicio no está cerrado. Ciérralo y prepara un expediente nuevo.';
const YA_NO_CORRESPONDE = 'El ZIP de este expediente ya no corresponde a los libros actuales: prepara uno nuevo.';
/** R1 y R2: con el ZIP ya montado se han regenerado o presentado los libros, o se ha deshecho el cierre. */
const LIBROS_CAMBIADOS = 'Los libros han cambiado mientras se preparaba el expediente: vuelve a prepararlo.';
/** ACE-3: otra petición a la vez ha cambiado antes el estado del expediente. */
const YA_CAMBIADO = 'El expediente ha cambiado mientras tanto: vuelve a cargar la página.';

/** Un expediente preparado después sustituye a este (sus libros son los del ZIP nuevo). */
async function tienePosterior(db: TransaccionBD | typeof prisma, p: { fiscalYearId: string; createdAt: Date }): Promise<boolean> {
  return !!(await db.legalizationPackage.findFirst({ where: { fiscalYearId: p.fiscalYearId, createdAt: { gt: p.createdAt } }, select: { id: true } }));
}

const enElZip = (type: string) => `libro-${type}.pdf`;

/** Libros con PDF que no están en el expediente preparado: regenerados después, o los que se legalizan por separado. */
async function librosFuera(db: TransaccionBD | typeof prisma, fiscalYearId: string): Promise<string[]> {
  return (await db.legalBook.findMany({ where: { fiscalYearId, filePath: { not: '' }, status: { not: 'PACKAGE_READY' } }, select: { type: true } })).map((l) => l.type);
}

/** Los ficheros que lleva el ZIP de un expediente. Sin poder leerlo no se da por bueno. */
async function ficherosDelZip(zipPath: string): Promise<Set<string>> {
  try {
    return new Set(nombresZip(await leerArtefacto(zipPath)));
  } catch {
    throw new HttpError(503, 'No se ha podido leer el ZIP del expediente para comprobar sus libros. Vuelve a intentarlo o prepara uno nuevo.');
  }
}

export const legalizationService = {
  /**
   * Empaqueta en un ZIP los PDF de los libros seleccionados (o todos los
   * GENERATED/PACKAGE_READY del ejercicio) para que el usuario los cargue en el
   * programa de legalizacion de los Registradores. NO es el fichero de envio al
   * Registro (no lleva DATOS.TXT ni NOMBRES.TXT de la Instruccion DGRN de
   * 12-02-2015) y la API no firma nada. Calcula el SHA-256 del ZIP, crea el
   * expediente (status CREATED), pasa los libros incluidos a PACKAGE_READY y
   * devuelve la huella SHA-256 de cada libro.
   * D37: el expediente, el estado de sus libros y el rastro (CREATE_LEGALIZATION_PACKAGE) van en una
   * transacción, con el ZIP ya subido (con nombre propio); si no se guarda, el ZIP se borra.
   * R1: dentro, con el ejercicio bloqueado, cada libro tiene que seguir siendo el que se ha metido en
   * el ZIP (mismo PDF y misma huella) y poder empaquetarse (R2: otra persona puede haberlo presentado
   * ya en otro expediente); si no, 409 y no se crea el expediente.
   */
  async crearPaquete(fyId: string, bookIds?: string[], userId?: string) {
    const fy = await fiscalYearsService.obtener(fyId);
    if (fy.estado !== 'CLOSED') throw badRequest(PREPARAR_SIN_CERRAR);

    // Ni pidiendolos por id entran los OBSOLETO (de antes de deshacer el cierre,
    // ARI-V1) ni los ya presentados o legalizados (FILED/ACCEPTED, ARI-04).
    const empaquetables = { in: ['GENERATED', 'PACKAGE_READY'] };
    const where = bookIds && bookIds.length
      ? { id: { in: bookIds }, fiscalYearId: fyId, status: empaquetables }
      : { fiscalYearId: fyId, status: empaquetables };
    const libros = await prisma.legalBook.findMany({ where });

    const conPdf = libros.filter((l) => l.filePath);
    if (conPdf.length === 0) throw badRequest('No hay libros generados (con PDF) para empaquetar.');

    const entries: ZipEntry[] = [];
    for (const l of conPdf) {
      entries.push({ name: enElZip(l.type), data: await leerArtefacto(l.filePath) });
    }

    const zip = crearZip(entries);
    const hash = sha256(zip);
    const zipPath = await guardarArtefacto(fy.companyId, fyId, `expediente-legalizacion-${marcaSubida()}.zip`, zip);

    const guardar = () =>
      prisma.$transaction(async (tx) => {
        // L3: se ha reabierto mientras se montaba el ZIP.
        if ((await bloquearEjercicioDeLibros(tx, fyId)) !== 'CLOSED') throw badRequest(PREPARAR_SIN_CERRAR);
        for (const l of conPdf) {
          const { count } = await tx.legalBook.updateMany({ where: { id: l.id, status: empaquetables, filePath: l.filePath, hash: l.hash }, data: { status: 'PACKAGE_READY' } });
          if (!count) throw conflict(LIBROS_CAMBIADOS);
        }
        const fila = await tx.legalizationPackage.create({
          data: { companyId: fy.companyId, fiscalYearId: fyId, zipPath, hash, size: zip.length, status: 'CREATED' },
        });
        await registrarAuditoriaEnTransaccion(tx, {
          userId: userId ?? 'SYSTEM',
          companyId: fy.companyId,
          action: 'CREATE_LEGALIZATION_PACKAGE',
          resourceType: 'LEGALIZATION_PACKAGE',
          resourceId: fila.id,
        });
        return fila;
      }, AISLAMIENTO_LIBROS);
    let paquete: Awaited<ReturnType<typeof guardar>>;
    try {
      // Dos expedientes a la vez con los mismos libros pueden chocar en la base: el que pierde repite.
      paquete = await conReintentoConflicto(guardar);
    } catch (e) {
      await borrarFicheroSuelto(zipPath, () => prisma.legalizationPackage.count({ where: { zipPath } }));
      throw e;
    }

    return {
      packageId: paquete.id,
      hash: paquete.hash,
      size: paquete.size,
      createdAt: paquete.createdAt,
      status: paquete.status,
      // Huella (hex SHA-256) de cada PDF, calculada al generarlo.
      libros: conPdf.map((l) => ({ bookId: l.id, type: l.type, hash: l.hash })),
    };
  },

  async listar(fyId: string) {
    return prisma.legalizationPackage.findMany({ where: { fiscalYearId: fyId }, orderBy: { createdAt: 'desc' } });
  },

  async obtener(packageId: string) {
    const p = await prisma.legalizationPackage.findUnique({ where: { id: packageId } });
    if (!p) throw notFound('Expediente de legalización no encontrado.');
    return p;
  },

  /**
   * PATCH: registra la presentación manual (status -> FILED) y sus datos de registro.
   * D37: el cambio, el estado de los libros y el rastro (FILE_LEGALIZATION_PACKAGE) van en una transacción.
   * ACE-3: solo si el expediente sigue en el estado leído; la que llega tarde recibe un 409.
   * L1: ninguno de los libros de su ZIP se ha regenerado después (los que no van en él dan igual).
   */
  async actualizarPresentacion(packageId: string, datos: PresentacionInput, userId?: string) {
    const p = await this.obtener(packageId);
    const nuevoEstado = (datos.status as EstadoPaquete) ?? 'FILED';
    if (!puedeTransicionarPaquete(p.status as EstadoPaquete, nuevoEstado)) {
      throw badRequest(`Transición de estado no válida: ${p.status} -> ${nuevoEstado}.`);
    }
    // B8-CIE-02: sin fecha se anota la de hoy (AAAA-MM-DD, hora de España), y esa también tiene
    // que ser válida: un ejercicio cerrado antes de su último día quedaba presentado con fecha
    // anterior a su fin. Mismo criterio que las cuentas anuales (B7-E2-F2).
    const hoy = hoyEspana();
    // Solo se lee el ZIP (fuera de la transacción) si hay algún libro que podría faltarle.
    let enZip: Set<string> | null = null;
    if (nuevoEstado === 'FILED') {
      // Solo se presenta un ZIP que sigue siendo el de los libros actuales: si se
      // deshizo el cierre o se regeneraron los libros, ya no hay ninguno en el
      // expediente (PACKAGE_READY) y los presentados quedarian sin poder regenerarse.
      const fy = await fiscalYearsService.obtener(p.fiscalYearId);
      if (fy.estado !== 'CLOSED') throw conflict(PRESENTAR_SIN_CERRAR);
      const enExpediente = await prisma.legalBook.findFirst({ where: { fiscalYearId: p.fiscalYearId, status: 'PACKAGE_READY' }, select: { id: true } });
      if (!enExpediente || (await tienePosterior(prisma, p))) {
        throw conflict(YA_NO_CORRESPONDE);
      }
      if (!datos.filedAt) comprobarFechaPresentacion(hoy, fy);
      if ((await librosFuera(prisma, p.fiscalYearId)).length) enZip = await ficherosDelZip(p.zipPath);
    }
    return prisma.$transaction(async (tx) => {
      let fuera: string[] = [];
      // ACE-4: con el ejercicio bloqueado, unos libros que se estén regenerando no se cruzan.
      if (nuevoEstado === 'FILED') {
        // L3: y si se ha reabierto entretanto, no se presenta.
        if ((await bloquearEjercicioDeLibros(tx, p.fiscalYearId)) !== 'CLOSED') throw conflict(PRESENTAR_SIN_CERRAR);
        // R1: se han regenerado los libros y preparado otro expediente después de comprobarlo arriba.
        if (await tienePosterior(tx, p)) throw conflict(YA_NO_CORRESPONDE);
        fuera = await librosFuera(tx, p.fiscalYearId);
        if (fuera.some((type) => enZip?.has(enElZip(type)))) throw conflict(YA_NO_CORRESPONDE);
      }
      const { count } = await tx.legalizationPackage.updateMany({
        where: { id: packageId, status: p.status },
        // La fecha y los datos de registro son los de la presentación: solo se escriben
        // al presentar. Anotar un rechazo cambia el estado y no pisa la fecha en que se presentó.
        data:
          nuevoEstado === 'FILED'
            ? {
                status: nuevoEstado,
                filedAt: datos.filedAt ?? hoy,
                registryOffice: datos.registryOffice,
                registryEntryNumber: datos.registryEntryNumber,
                csv: datos.csvJustificante,
              }
            : { status: nuevoEstado },
      });
      if (!count) throw conflict(YA_CAMBIADO);
      // Los libros del expediente siguen su estado (ARI-04). Sin guardar sus ids en
      // el paquete, se toman los del ejercicio en el paso anterior.
      if (nuevoEstado === 'FILED') {
        const libros = await tx.legalBook.updateMany({ where: { fiscalYearId: p.fiscalYearId, status: 'PACKAGE_READY' }, data: { status: 'FILED' } });
        // Se han regenerado (o se ha deshecho el cierre) después de comprobarlo arriba.
        if (!libros.count) throw conflict(YA_NO_CORRESPONDE);
        // Alguno se ha regenerado después de mirarlo arriba y el ZIP no se ha leído: al repetirlo se comprueba.
        if (fuera.length && !enZip) throw conflict(YA_CAMBIADO);
      } else if (nuevoEstado === 'REJECTED') {
        // Rechazado: vuelven a «Generado» para corregirlos y preparar otro expediente.
        await tx.legalBook.updateMany({ where: { fiscalYearId: p.fiscalYearId, status: 'FILED' }, data: { status: 'GENERATED' } });
      }
      const actualizado = await tx.legalizationPackage.findUniqueOrThrow({ where: { id: packageId } });
      await registrarAuditoriaEnTransaccion(tx, {
        userId: userId ?? 'SYSTEM',
        companyId: p.companyId,
        action: 'FILE_LEGALIZATION_PACKAGE',
        resourceType: 'LEGALIZATION_PACKAGE',
        resourceId: packageId,
        meta: { registryEntryNumber: actualizado.registryEntryNumber },
      });
      return actualizado;
    }, AISLAMIENTO_LIBROS);
  },

  /**
   * Sube el PDF de la diligencia emitida por el Registro y marca el expediente ACCEPTED.
   * D37: el cambio, el estado de los libros y el rastro (UPLOAD_DILIGENCE) van en una transacción,
   * con el PDF ya subido; si no se guarda, el PDF se borra. Cada subida tiene su propio nombre: así
   * la que se deshace no borra el PDF de otra que entra a la vez (ACE-1). Solo se acepta si el
   * expediente sigue en el estado leído (ACE-3): la que llega tarde recibe un 409 y su PDF se borra.
   */
  async guardarDiligencia(packageId: string, pdf: Buffer, userId?: string) {
    const p = await this.obtener(packageId);
    if (!puedeTransicionarPaquete(p.status as EstadoPaquete, 'ACCEPTED')) {
      throw badRequest(`No se puede aceptar el expediente desde el estado ${p.status} (debe estar FILED).`);
    }
    const diligencePath = await guardarArtefacto(p.companyId, p.fiscalYearId, `diligencia-${marcaSubida()}.pdf`, pdf);
    try {
      return await prisma.$transaction(async (tx) => {
        const { count } = await tx.legalizationPackage.updateMany({
          where: { id: packageId, status: p.status },
          data: { diligencePath, status: 'ACCEPTED' },
        });
        if (!count) throw conflict(YA_CAMBIADO);
        await tx.legalBook.updateMany({ where: { fiscalYearId: p.fiscalYearId, status: 'FILED' }, data: { status: 'ACCEPTED' } });
        await registrarAuditoriaEnTransaccion(tx, {
          userId: userId ?? 'SYSTEM',
          companyId: p.companyId,
          action: 'UPLOAD_DILIGENCE',
          resourceType: 'LEGALIZATION_PACKAGE',
          resourceId: packageId,
        });
        return tx.legalizationPackage.findUniqueOrThrow({ where: { id: packageId } });
      });
    } catch (e) {
      await borrarFicheroSuelto(diligencePath, () => prisma.legalizationPackage.count({ where: { diligencePath } }));
      throw e;
    }
  },
};
