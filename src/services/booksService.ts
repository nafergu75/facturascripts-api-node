import { Prisma } from '@prisma/client';
import { prisma, type TransaccionBD } from '../config/database';
import { badRequest, conflict } from '../utils/http-errors';
import { generarPdfA, type FilaPdf } from '../utils/pdf-a';
import { sha256 } from '../utils/zip';
import { guardarArtefacto } from './registroMercantil.helpers';
import { fiscalYearsService } from './fiscalYears.service';
import { LIBROS_CON_DATOS, TipoLibro, TIPOS_LIBRO } from '../domain/registroMercantil.model';
import { generarLibroDiario, generarLibroInventarios, generarCuentasAnuales, identificacionSociedad } from './cuentasAnuales.service';
import { textoInscripcionRegistral } from './legalConfig.service';
import { anioEspana, formatearHusoMadrid } from '../utils/fechas';
import { filasCuentasAnuales, importe } from './cuentasAnualesPdf';
import { aCentimos } from '../utils/money';
import type { PartidaInventario } from '../domain/cuentas-anuales.model';
import { registrarAuditoriaEnTransaccion } from './auditoria.service';
import { borrarFicheroSuelto } from '../utils/fichero-suelto';
import { marcaSubida } from '../utils/nombre-seguro';
import { conReintentoConflicto } from '../utils/reintento';
import { OPCIONES_TX } from './puestaEnMarcha/asientosEnBloque';

const TITULO_LIBRO: Record<TipoLibro, string> = {
  DIARIO: 'Libro Diario',
  INVENTARIOS_CUENTAS_ANUALES: 'Libro de Inventarios y Cuentas Anuales',
  ACTAS: 'Libro de Actas',
  SOCIOS: 'Libro Registro de Socios / Acciones',
  CONTRATOS: 'Libro Registro de Contratos (sociedad unipersonal)',
};

/** Ejercicio (año) del fiscal year: label numérico, o el año de cierre/fin como respaldo. */
function ejercicioDe(fy: { label: string; closingDate: string | null; fechaFin?: string | null }): number {
  const n = Number(fy.label);
  if (Number.isFinite(n) && n > 1900) return n;
  const d = fy.closingDate ?? fy.fechaFin;
  // AAAA-MM-DD: el año son sus cuatro primeras cifras (sin pasar por Date ni husos).
  return d && /^\d{4}-/.test(d) ? Number(d.slice(0, 4)) : anioEspana();
}

const imp = (n: number): string => Number(n).toLocaleString('es-ES', { minimumFractionDigits: 2, maximumFractionDigits: 2, useGrouping: true });

/** Identificacion de la sociedad que encabeza cada libro (ver identificacionSociedad). */
export type IdentificacionSociedad = Awaited<ReturnType<typeof identificacionSociedad>>;

/** El libro no lo lleva la aplicacion (Actas, Socios, Contratos): no se genera. */
export class LibroSinDatos extends Error {
  constructor(public readonly type: TipoLibro) {
    super(`La aplicación no lleva el "${TITULO_LIBRO[type]}".`);
    this.name = 'LibroSinDatos';
  }
}

/** Cabecera: denominacion, NIF y datos registrales de la sociedad (nunca el id interno). */
function cabecera(
  fy: { label: string; closingDate: string | null; fechaFin?: string | null },
  ident: IdentificacionSociedad,
): string[] {
  const inscripcion = ident.legal ? textoInscripcionRegistral(ident.legal as unknown as Record<string, unknown>) : null;
  return [
    `Denominación social: ${ident.denominacion || '[PENDIENTE: complétala en Más > Datos de la empresa]'}`,
    `NIF: ${ident.nif || '[PENDIENTE: complétalo en Más > Datos de la empresa]'}`,
    ...(inscripcion ? [inscripcion] : []),
    `Ejercicio: ${fy.label}`,
    `Fecha de cierre: ${fy.closingDate ?? fy.fechaFin ?? '-'}`,
    `Generado: ${formatearHusoMadrid(new Date())}`,
    '',
  ];
}

/** 'AAAA-MM-DD' -> 'DD/MM/AAAA' (sin pasar por Date). */
const fechaEs = (f: string): string => (/^\d{4}-\d{2}-\d{2}/.test(f) ? `${f.slice(8, 10)}/${f.slice(5, 7)}/${f.slice(0, 4)}` : f);

/**
 * DIARIO: todos los asientos POSTED del ejercicio, numerados 1..N en el orden
 * del libro (fecha y numero), con la referencia interna para cruzarlos con la
 * aplicacion, cada apunte con el nombre de la cuenta y el Debe y el Haber en
 * columnas, y los totales.
 */
async function contenidoDiario(companyId: string, ejercicio: number): Promise<Array<string | FilaPdf>> {
  const ld = await generarLibroDiario(companyId, ejercicio);
  if (ld.asientos.length === 0) return ['Sin asientos contabilizados en el ejercicio.'];

  const out: Array<string | FilaPdf> = [{ texto: 'Cuenta', sangria: 2, columnas: ['Debe', 'Haber'] }];
  ld.asientos.forEach((a, i) => {
    out.push(`Asiento nº ${a.orden ?? i + 1}   ${fechaEs(a.fecha)}   ${a.concepto}   (ref. ${a.numero})`);
    for (const l of a.lineas) {
      out.push({
        texto: `${l.subcuenta}  ${l.nombre ?? ''}`.trimEnd(),
        sangria: 2,
        columnas: [l.debe ? imp(l.debe) : '', l.haber ? imp(l.haber) : ''],
      });
    }
  });
  out.push({ texto: 'TOTALES', separador: true, columnas: [imp(ld.totalDebe), imp(ld.totalHaber)] });
  return out;
}

/**
 * INVENTARIOS Y CUENTAS ANUALES: balance inicial y de cierre por subcuenta, en
 * dos columnas (saldo deudor y saldo acreedor) con sus totales, y las cuentas
 * anuales.
 */
async function contenidoInventarios(companyId: string, ejercicio: number): Promise<Array<string | FilaPdf>> {
  const inv = await generarLibroInventarios(companyId, ejercicio);
  const out: Array<string | FilaPdf> = [];

  const bloque = (titulo: string, items: PartidaInventario[], vacio: string, nota?: string): void => {
    out.push(titulo);
    if (nota) out.push(`  ${nota}`);
    if (items.length === 0) {
      out.push(`  ${vacio}`, '');
      return;
    }
    out.push({ texto: 'Cuenta', sangria: 1, columnas: ['Saldo deudor', 'Saldo acreedor'] });
    let d = 0;
    let h = 0; // en centimos
    for (const s of items) {
      const c = aCentimos(s.importe);
      if (c > 0) d += c;
      else h -= c;
      out.push({ texto: `${s.codigo ?? ''}  ${s.descripcion ?? ''}`.trimEnd(), sangria: 1, columnas: [c > 0 ? importe(c / 100) : '', c < 0 ? importe(-c / 100) : ''] });
    }
    out.push({ texto: 'TOTALES', sangria: 1, separador: true, columnas: [importe(d / 100), importe(h / 100)] });
    if (d !== h) out.push(`  AVISO: el inventario no cuadra (diferencia ${importe(Math.abs(d - h) / 100)}). Revisa los asientos antes de legalizar el libro.`);
    out.push('');
  };
  bloque(
    `BALANCE DE APERTURA (balance inicial a 01/01/${ejercicio})`,
    inv.balanceApertura,
    inv.origenApertura === 'NINGUNA' ? '(sin saldos: no hay asiento de apertura ni balance del ejercicio anterior; primer ejercicio)' : '(sin saldos)',
    inv.origenApertura === 'CIERRE_ANTERIOR' ? `Sin asiento de apertura en ${ejercicio}: saldos de cierre de ${ejercicio - 1}.` : undefined,
  );
  bloque(`BALANCE DE CIERRE (inventario a 31/12/${ejercicio}, antes del asiento de cierre)`, inv.balanceCierre, '(sin saldos: el ejercicio no tiene asientos contabilizados)');

  try {
    const ca = await generarCuentasAnuales(companyId, ejercicio);
    out.push('CUENTAS ANUALES');
    if (ca.sociedad.denominacion || ca.sociedad.nif) out.push(`    ${ca.sociedad.denominacion} ${ca.sociedad.nif}`.trim());
    out.push(`    Resultado del ejercicio: ${imp(ca.aplicacionResultado.resultadoEjercicio)}`);
    out.push(`    Aplicación: a reservas ${imp(ca.aplicacionResultado.aReservas)} / a dividendos ${imp(ca.aplicacionResultado.aDividendos)}`);
    try {
      out.push('', ...filasCuentasAnuales(ca, 'PYME'));
    } catch {
      out.push('    Estados completos no disponibles: genera las cuentas anuales desde Registro Mercantil.');
    }
  } catch {
    out.push('CUENTAS ANUALES: no disponibles (no se pudieron calcular los estados financieros).');
  }
  return out;
}

/**
 * Contenido del libro según su tipo:
 *  - DIARIO / INVENTARIOS_CUENTAS_ANUALES -> datos contables reales (asientos
 *    POSTED, saldos por subcuenta, cuentas anuales), con la identificacion de
 *    la sociedad en la cabecera.
 *  - ACTAS / SOCIOS / CONTRATOS -> la aplicacion no los lleva: lanza
 *    LibroSinDatos (antes de pedir nada) en vez de devolver un libro vacio.
 * Si la carga de datos falla, el error sube: quien llama lo marca como ERROR
 * en vez de dar por bueno un libro con solo la cabecera.
 * `ident`: la identificacion ya calculada (generar() la pide una vez para todos
 * los libros); si falta, se pide aqui.
 */
export async function contenidoLibro(
  type: TipoLibro,
  fy: { companyId: string; label: string; closingDate: string | null; fechaFin?: string | null },
  ident?: IdentificacionSociedad,
): Promise<Array<string | FilaPdf>> {
  if (!LIBROS_CON_DATOS.includes(type)) throw new LibroSinDatos(type);
  const id = ident ?? (await identificacionSociedad(fy.companyId).catch(() => ({ legal: null, denominacion: '', nif: '' })));
  const head = cabecera(fy, id);
  if (type === 'DIARIO') return [...head, ...(await contenidoDiario(fy.companyId, ejercicioDe(fy)))];
  return [...head, ...(await contenidoInventarios(fy.companyId, ejercicioDe(fy)))];
}

const MOTIVO_SIN_DATOS = 'La aplicación no lleva este libro: redáctalo aparte y cárgalo en el programa de legalización.';
const AVISO_SIN_IDENTIFICACION = 'Falta la denominación o el NIF en Más > Datos de la empresa: el libro no identifica a la sociedad.';

export interface ResultadoLibro {
  bookId: string;
  type: string;
  status: 'GENERATED' | 'SIN_DATOS' | 'ERROR';
  filePath?: string;
  format?: string;
  hash?: string;
  /** Por que no se genero (SIN_DATOS / ERROR). */
  motivo?: string;
  /** El libro ya tenia PDF y no se ha tocado (el fallo no borra un libro bueno ni uno legalizado). */
  conservado?: boolean;
  avisos?: string[];
}

/**
 * READ COMMITTED: tras esperar el bloqueo de la fila del ejercicio, la transacción lee lo que la otra
 * acaba de confirmar (en TiDB, con el nivel por defecto, leería la foto de su inicio). Mismo motivo que
 * AISLAMIENTO_CIERRE.
 */
export const AISLAMIENTO_LIBROS = { ...OPCIONES_TX, isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted };

/**
 * ACE-4: generar los libros, preparar su expediente y anotar la presentación del mismo ejercicio van
 * una detrás de otra. Devuelve el estado que tiene el ejercicio ya bloqueado.
 */
export async function bloquearEjercicioDeLibros(tx: TransaccionBD, fyId: string): Promise<string | undefined> {
  const [fy] = await tx.$queryRaw<Array<{ estado: string }>>`SELECT estado FROM FiscalYear WHERE id = ${fyId} FOR UPDATE`;
  return fy?.estado;
}

const EJERCICIO_NO_CERRADO = 'No se pueden generar libros: el ejercicio no está cerrado.';

/**
 * Con un expediente presentado o legalizado, sus libros son los que constan en el Registro:
 * regenerarlos cambiaria el PDF y su huella (ARI-04).
 */
async function exigirSinPresentar(db: TransaccionBD | typeof prisma, fyId: string): Promise<void> {
  const presentado = await db.legalizationPackage.findFirst({
    where: { fiscalYearId: fyId, status: { in: ['FILED', 'ACCEPTED'] } },
    select: { id: true, status: true },
  });
  if (!presentado) return;
  throw conflict(
    presentado.status === 'ACCEPTED'
      ? 'Los libros de este ejercicio ya están legalizados: no se pueden regenerar.'
      : 'Los libros de este ejercicio ya se han presentado a legalizar: no se pueden regenerar.',
  );
}

/** Un libro ya calculado y, si tiene PDF, con el PDF subido: solo falta grabar su fila. */
type LibroPreparado =
  | { type: TipoLibro; status: 'GENERATED'; filePath: string; hash: string }
  | { type: TipoLibro; status: 'SIN_DATOS' | 'ERROR'; motivo: string };

/** Graba la fila de un libro: actualiza la que hubiera del ejercicio o la crea. */
async function grabarLibro(tx: TransaccionBD, de: { companyId: string; fiscalYearId: string }, p: LibroPreparado, avisos: string[]): Promise<ResultadoLibro> {
  const { type } = p;
  const existente = await tx.legalBook.findFirst({ where: { fiscalYearId: de.fiscalYearId, type } });
  if (p.status !== 'GENERATED') {
    const { status, motivo } = p;
    if (existente?.filePath) return { bookId: existente.id, type, status, motivo, conservado: true };
    const libro = existente
      ? await tx.legalBook.update({ where: { id: existente.id }, data: { filePath: '', hash: '', status } })
      : await tx.legalBook.create({ data: { ...de, type, filePath: '', hash: '', format: 'PDF/A', status } });
    return { bookId: libro.id, type, status, motivo };
  }
  const datos = { filePath: p.filePath, hash: p.hash, format: 'PDF/A', status: 'GENERATED' };
  const libro = existente
    ? await tx.legalBook.update({ where: { id: existente.id }, data: datos })
    : await tx.legalBook.create({ data: { ...de, type, ...datos } });
  return {
    bookId: libro.id,
    type: libro.type,
    status: 'GENERATED',
    filePath: libro.filePath,
    format: libro.format,
    hash: libro.hash,
    ...(avisos.length ? { avisos } : {}),
  };
}

export const booksService = {
  /**
   * Genera el PDF/A de cada libro solicitado. Exige que el ejercicio esté CERRADO.
   * Si ya existía una fila del libro (borrador PENDING creado al cerrar), la
   * actualiza a GENERATED; si no, la crea.
   * Un libro que la aplicacion no lleva queda SIN_DATOS y uno cuyos datos no se
   * pueden cargar, ERROR; ninguno tiene PDF (no entran en el ZIP). Si la fila ya
   * tenia un PDF (generado o legalizado) no se toca: solo se informa.
   * D37: las filas de todos los libros pedidos y el rastro (GENERATE_BOOKS) van en una transacción:
   * o quedan todos o ninguno. Si no se guarda, los PDF ya subidos se borran.
   * ACE-4: dentro, con la fila del ejercicio bloqueada, se vuelve a mirar si ya se ha presentado el
   * expediente (R3: y si el ejercicio sigue cerrado); y dos primeras generaciones a la vez no dejan el mismo libro repetido.
   */
  async generar(fyId: string, tipos: TipoLibro[], userId?: string): Promise<ResultadoLibro[]> {
    const fy = await fiscalYearsService.obtener(fyId);
    if (fy.estado !== 'CLOSED') throw badRequest(EJERCICIO_NO_CERRADO);
    if (!Array.isArray(tipos) || tipos.length === 0) throw badRequest('Indica al menos un tipo de libro.');

    const invalidos = tipos.filter((t) => !TIPOS_LIBRO.includes(t));
    if (invalidos.length) throw badRequest(`Tipos de libro no válidos: ${invalidos.join(', ')}.`);

    await exigirSinPresentar(prisma, fyId);

    // La identificacion de la sociedad se pide una vez (puede llamar a FacturaScripts).
    let ident: IdentificacionSociedad | undefined;
    if (tipos.some((t) => LIBROS_CON_DATOS.includes(t))) {
      ident = await identificacionSociedad(fy.companyId).catch(() => ({ legal: null, denominacion: '', nif: '' }));
    }
    const avisos = ident && (!ident.denominacion || !ident.nif) ? [AVISO_SIN_IDENTIFICACION] : [];

    // D37: primero se calculan todos y se suben sus PDF; las filas se graban al final, juntas.
    const preparados: LibroPreparado[] = [];
    const subidos: string[] = [];
    try {
      for (const type of tipos) {
        let contenido: Array<string | FilaPdf>;
        try {
          contenido = await contenidoLibro(type, fy, ident);
        } catch (e) {
          const estado = e instanceof LibroSinDatos ? 'SIN_DATOS' : 'ERROR';
          const motivo = estado === 'SIN_DATOS' ? MOTIVO_SIN_DATOS : ((e as Error)?.message ?? String(e));
          preparados.push({ type, status: estado, motivo });
          continue;
        }
        const pdf = await generarPdfA(TITULO_LIBRO[type], contenido);
        // Nombre nuevo en cada generacion: no se reescribe el PDF anterior, ni la que se deshace borra
        // el de otra a la vez.
        const filePath = await guardarArtefacto(fy.companyId, fyId, `libro-${type}-${marcaSubida()}.pdf`, pdf);
        subidos.push(filePath);
        preparados.push({ type, status: 'GENERATED', filePath, hash: sha256(pdf) });
      }

      // Dos generaciones a la vez pueden chocar en la base: la que pierde repite.
      return await conReintentoConflicto(() =>
        prisma.$transaction(async (tx) => {
          // R3: si entretanto se ha deshecho el cierre, los libros siguen OBSOLETO (ARI-V1).
          if ((await bloquearEjercicioDeLibros(tx, fyId)) !== 'CLOSED') throw badRequest(EJERCICIO_NO_CERRADO);
          await exigirSinPresentar(tx, fyId);
          const resultados: ResultadoLibro[] = [];
          for (const p of preparados) resultados.push(await grabarLibro(tx, { companyId: fy.companyId, fiscalYearId: fyId }, p, avisos));
          await registrarAuditoriaEnTransaccion(tx, {
            userId: userId ?? 'SYSTEM',
            companyId: fy.companyId,
            action: 'GENERATE_BOOKS',
            resourceType: 'LEGAL_BOOK',
            resourceId: fyId,
            meta: { tipos },
          });
          return resultados;
        }, AISLAMIENTO_LIBROS),
      );
    } catch (e) {
      for (const filePath of subidos) await borrarFicheroSuelto(filePath, () => prisma.legalBook.count({ where: { filePath } }));
      throw e;
    }
  },

  async listar(fyId: string) {
    return prisma.legalBook.findMany({ where: { fiscalYearId: fyId }, orderBy: { type: 'asc' } });
  },

  async obtener(bookId: string) {
    return prisma.legalBook.findUnique({ where: { id: bookId } });
  },
};
