import { prisma } from '../config/database';
import { Prisma } from '@prisma/client';
import { badRequest, conflict, notFound } from '../utils/http-errors';
import { generarPdfA, type FilaPdf } from '../utils/pdf-a';
import { sha256 } from '../utils/zip';
import { guardarArtefacto } from './registroMercantil.helpers';
import { estadoEfectivoEjercicio, fiscalYearsService } from './fiscalYears.service';
import { generarCuentasAnualesDetalle } from './cuentasAnuales.service';
import { filasCuentasAnuales, filasMemoria } from './cuentasAnualesPdf';
import { generarMemoria, limpiarNotasMemoria, NotasMemoria } from './memoria.service';
import { generarXbrl } from './xbrl.service';
import { EstadoCuentas, ModeloCuentas, puedeTransicionarCuentas, RESOLUCIONES_CUENTAS } from '../domain/registroMercantil.model';
import { anioEspana, hoyEspana } from '../utils/fechas';
import { comprobarFechaPresentacion } from '../domain/presentacionRegistro';
import { validarCuentasAnuales } from '../domain/validacionCuentasAnuales';
import { FILTRO_ASIENTOS_CIERRE } from '../domain/asientosCierre';
import { avisosLiquidaciones } from './liquidaciones/avisosCierre';
import { registrarAuditoriaEnTransaccion } from './auditoria.service';
import { borrarFicheroSuelto } from '../utils/fichero-suelto';
import { marcaSubida } from '../utils/nombre-seguro';
import { conReintentoConflicto } from '../utils/reintento';

function ejercicioDe(fy: { label: string; fechaFin: string }): number {
  const n = Number(fy.label);
  if (Number.isFinite(n) && n > 1900) return n;
  return Number(fy.fechaFin.slice(0, 4)) || anioEspana();
}

type EjercicioFechas = { companyId: string; label: string; fechaInicio?: string | null; fechaFin: string; estado: string };
const FECHA_ISO = /^\d{4}-\d{2}-\d{2}$/;
const MM_DD = /^\d{2}-\d{2}$/;
const diaSiguiente = (iso: string) => new Date(Date.parse(`${iso}T00:00:00Z`) + 86_400_000);

/**
 * Fechas del ejercicio tal como esta configurado en la app: las suyas
 * (fechaInicio/fechaFin) o, si faltan, las de la configuracion legal
 * (ejercicioInicio/ejercicioFin, MM-DD) con el año de cierre del ejercicio.
 * Antes se usaba el año natural del label y un ejercicio partido (01-07 a 30-06)
 * contaba los asientos de cierre de otro ejercicio (ARI-05).
 */
export async function rangoFechasEjercicio(fy: EjercicioFechas): Promise<{ gte: Date; lt: Date }> {
  if (fy.fechaInicio && fy.fechaFin && FECHA_ISO.test(fy.fechaInicio) && FECHA_ISO.test(fy.fechaFin)) {
    return { gte: new Date(`${fy.fechaInicio}T00:00:00Z`), lt: diaSiguiente(fy.fechaFin) };
  }
  const legal = await prisma.legalConfig.findUnique({ where: { companyId: fy.companyId }, select: { ejercicioInicio: true, ejercicioFin: true } });
  const ini = legal?.ejercicioInicio && MM_DD.test(legal.ejercicioInicio) ? legal.ejercicioInicio : '01-01';
  const fin = legal?.ejercicioFin && MM_DD.test(legal.ejercicioFin) ? legal.ejercicioFin : '12-31';
  const anioFin = FECHA_ISO.test(fy.fechaFin ?? '') ? Number(fy.fechaFin.slice(0, 4)) : ejercicioDe(fy);
  // Si empieza despues de terminar en el calendario (07-01 > 06-30), empezo el año anterior.
  const anioIni = ini > fin ? anioFin - 1 : anioFin;
  return { gte: new Date(`${anioIni}-${ini}T00:00:00Z`), lt: diaSiguiente(`${anioFin}-${fin}`) };
}

/**
 * Estado del ejercicio para las cuentas anuales: como en la pantalla de
 * ejercicios, con asientos de cierre DENTRO de sus fechas esta CERRADO aunque
 * fy.estado no diga CLOSED (mismos filtros que cierreEjercicio).
 */
export async function estadoEjercicioCuentas(fy: EjercicioFechas) {
  const asientosCierre = await prisma.journalEntry.count({
    where: { companyId: fy.companyId, estado: 'POSTED', ...FILTRO_ASIENTOS_CIERRE, fecha: await rangoFechasEjercicio(fy) },
  });
  return estadoEfectivoEjercicio(fy.estado, asientosCierre > 0);
}

/**
 * B7-E1-02: la version se genero antes del cierre vigente (se deshizo el cierre y se volvio a
 * cerrar despues de generarla): sus cifras pueden no ser ya las del libro. Lo es si hay asientos
 * de cierre contabilizados del ejercicio grabados despues que ella.
 */
async function anteriorAlCierreVigente(c: { createdAt: Date }, fy: EjercicioFechas): Promise<boolean> {
  const posteriores = await prisma.journalEntry.count({
    where: { companyId: fy.companyId, estado: 'POSTED', ...FILTRO_ASIENTOS_CIERRE, fecha: await rangoFechasEjercicio(fy), createdAt: { gt: c.createdAt } },
  });
  return posteriores > 0;
}
const cierreDeshecho = (dataJson: unknown): boolean => !!(dataJson as { cierreDeshecho?: unknown } | null)?.cierreDeshecho;
const VERSION_DE_OTRO_CIERRE = 'Esta versión se generó antes del cierre actual del ejercicio (el cierre se deshizo después): genera una versión nueva de las cuentas.';

/** Portada del PDF de una versión que no se puede presentar: el aviso y sus motivos. Sin bloqueos no hay portada. */
export function filasPortadaBorrador(bloqueos: string[]): FilaPdf[] {
  return bloqueos.length ? [{ texto: 'BORRADOR: NO PRESENTAR' }, ...bloqueos.map((b) => ({ texto: `- ${b}` })), { texto: '' }] : [];
}

/**
 * Rehace el PDF de una versión con lo guardado al generarla (cifras y memoria de esa versión) y lo
 * guarda en su mismo fichero (si es solo suyo: las más antiguas compartían uno por ejercicio, que no
 * se pisa). Con `bloqueosPortada` empieza por «BORRADOR: NO PRESENTAR» (versión
 * retirada al deshacer el cierre, B8-CIE-04); sin ellos sale limpio (al marcarla como lista).
 * Devuelve null si la versión no guarda lo necesario (las de antes de guardar estados y memoria).
 */
export async function rehacerPdfCuentas(
  c: { companyId: string; fiscalYearId: string; version: number; modelo: string; dataJson: unknown; filePath: string },
  bloqueosPortada: string[],
): Promise<{ filePath: string; hash: string } | null> {
  const d = (c.dataJson ?? {}) as { estados?: Parameters<typeof filasCuentasAnuales>[0]; memoria?: Parameters<typeof filasMemoria>[0]; ejercicio?: number };
  if (!d.estados || !d.memoria || !d.ejercicio) return null;
  const pdf = await generarPdfA(`Cuentas anuales ${d.ejercicio} - ${d.estados.sociedad?.denominacion || 'Empresa'}`, [
    ...filasPortadaBorrador(bloqueosPortada),
    ...filasCuentasAnuales(d.estados, c.modelo as ModeloCuentas),
    ...filasMemoria(d.memoria, d.ejercicio),
  ]);
  const nombre = /cuentas-anuales-\d+-v\d+(?:-[\w-]+)?\.pdf$/.exec(c.filePath)?.[0] ?? `cuentas-anuales-${d.ejercicio}-v${c.version}.pdf`;
  return { filePath: await guardarArtefacto(c.companyId, c.fiscalYearId, nombre, pdf), hash: sha256(pdf) };
}

/** D36: longitud del motivo al marcar como lista unas cuentas con la memoria incompleta (tras recortar espacios). */
const MOTIVO_FORZAR_MIN = 10;
const MOTIVO_FORZAR_MAX = 500;

export const annualAccountsService = {
  /**
   * Genera las cuentas anuales (balance, PyG, ECPN, EFE, aplicacion del
   * resultado y memoria) en JSON y en PDF/A. Las cifras salen de los asientos
   * POSTED; la memoria, ademas, de los datos de la empresa y de las notas del
   * ejercicio (ver memoria.service.ts).
   * D37: la versión, el relevo de la anterior y el rastro (GENERATE_ANNUAL_ACCOUNTS) van en una
   * transacción, con todo calculado y el PDF ya subido; si no se guarda, el PDF se borra.
   */
  async generar(fyId: string, modelo: ModeloCuentas = 'PYME', userId?: string) {
    if (!['PYME', 'ABREVIADO', 'NORMAL'].includes(modelo)) throw badRequest('modelo debe ser PYME, ABREVIADO o NORMAL.');
    const fy = await fiscalYearsService.obtener(fyId);
    const ejercicio = ejercicioDe(fy);

    // Si no se pueden calcular los estados, se para aqui: antes se generaba igual
    // un PDF sin cifras, que se podia presentar por error.
    const detalle = await generarCuentasAnualesDetalle(fy.companyId, ejercicio);
    const estados = detalle.cuentas;
    const notas = (fy.memoriaNotas ?? {}) as NotasMemoria;
    const memoria = generarMemoria({
      ejercicio,
      cuentas: estados,
      sociedad: detalle.sociedad,
      notas,
      saldos: detalle.saldos,
      saldosAnterior: detalle.saldosAnterior,
      asientos: detalle.asientos,
    });

    // Antes de darlas por «Lista para presentar» (ARI-05), con las fechas del
    // ejercicio configurado (no el año natural).
    const v = validarCuentasAnuales({
      modelo,
      ejercicio,
      estadoEjercicio: await estadoEjercicioCuentas(fy),
      descuadre: estados.balance.descuadre ?? 0,
      descuadreAnterior: estados.anterior?.balance.descuadre ?? 0,
      nif: estados.sociedad.nif,
      pendientesMemoria: memoria.pendientes,
      totalActivo: estados.balance.totalActivo,
      cifraNegocios: estados.pyg.importeNetoCifraNegocios,
      plantillaMedia: notas.plantillaMedia ?? null,
    });

    // XBRL para importar en D2 (taxonomia PGC2007 v1.6.0). El modelo normal pide
    // mas desglose del que hay aqui: para ese no se genera. Tampoco si D2 lo iba
    // a rechazar (balance descuadrado o NIF no valido).
    // Los contextos llevan las fechas del ejercicio configurado (ARI-06).
    let xbrl: ReturnType<typeof generarXbrl> | null = null;
    if (modelo !== 'NORMAL' && v.xbrlPermitido) {
      const rango = await rangoFechasEjercicio(fy);
      xbrl = generarXbrl({
        modelo,
        ejercicio,
        nif: estados.sociedad.nif,
        fechaInicio: rango.gte.toISOString().slice(0, 10),
        fechaFin: new Date(rango.lt.getTime() - 86_400_000).toISOString().slice(0, 10),
        saldos: detalle.saldos,
        saldosAnterior: detalle.saldosAnterior,
      });
    }
    // Con descuadre (B2/B3) no hay XBRL, asi que su aviso «no cuadra» no se repite aqui.
    // B8-CIE-18: el impuesto sin apuntar y el IVA sin liquidar solo se avisaban en la vista del
    // cierre, con el ejercicio abierto. Son avisos: no bloquean ni cambian el estado. Salen de los
    // saldos ya calculados para los estados (B8-CIE-18-R2), sin volver a leer el diario.
    const avisosFiscales = await avisosLiquidaciones(fy.companyId, ejercicio, detalle.saldos, estados.pyg.resultadoEjercicio, 'cuentas');
    const avisos = [...v.avisos, ...(xbrl?.avisos ?? []), ...avisosFiscales];
    const xbrlNoGenerado = modelo !== 'NORMAL' && !v.xbrlPermitido ? v.motivoSinXbrl : null;

    const dataJson = {
      modelo,
      ejercicio,
      estados,
      memoria,
      xbrl: xbrl?.xml ?? null,
      avisosXbrl: xbrl?.avisos ?? [],
      bloqueos: v.bloqueos,
      bloqueosNoForzables: v.bloqueosNoForzables,
      avisos,
      xbrlNoGenerado,
    };

    const borrador = filasPortadaBorrador(v.bloqueos);
    const pdf = await generarPdfA(`Cuentas anuales ${ejercicio} - ${estados.sociedad.denominacion || 'Empresa'}`, [
      ...borrador,
      ...filasCuentasAnuales(estados, modelo),
      ...filasMemoria(memoria, ejercicio),
    ]);
    const hash = sha256(pdf);

    // Cada generacion es una version nueva con su propio fichero: antes todas se
    // guardaban como cuentas-anuales-<ejercicio>.pdf y regenerar sobrescribia el
    // PDF de las versiones anteriores (incluso de una ya presentada).
    const anterior = await prisma.annualAccounts.findFirst({ where: { fiscalYearId: fyId }, orderBy: { version: 'desc' } });
    const version = (anterior?.version ?? 0) + 1;
    // Dos a la vez pueden sacar el mismo número de versión: el nombre es único, para que la que se
    // deshace borre solo su PDF y no el de la otra (ACE-1).
    const filePath = await guardarArtefacto(fy.companyId, fyId, `cuentas-anuales-${ejercicio}-v${version}-${marcaSubida()}.pdf`, pdf);
    const guardar = () =>
      prisma.$transaction(async (tx) => {
        await tx.annualAccounts.updateMany({ where: { fiscalYearId: fyId, isLatestVersion: true }, data: { isLatestVersion: false } });
        const fila = await tx.annualAccounts.create({
          data: {
            companyId: fy.companyId,
            fiscalYearId: fyId,
            version,
            isLatestVersion: true,
            modelo,
            filePath,
            dataJson: dataJson as unknown as Prisma.InputJsonValue,
            hash,
            // Con algun bloqueo se queda en borrador: no se puede anotar como presentada.
            status: v.bloqueos.length ? 'DRAFT' : 'READY',
          },
        });
        await registrarAuditoriaEnTransaccion(tx, {
          userId: userId ?? 'SYSTEM',
          companyId: fy.companyId,
          action: 'GENERATE_ANNUAL_ACCOUNTS',
          resourceType: 'ANNUAL_ACCOUNTS',
          resourceId: fila.id,
          meta: { modelo, status: fila.status, bloqueos: v.bloqueos.length },
        });
        return fila;
      });
    let cuenta: Awaited<ReturnType<typeof guardar>>;
    try {
      // Dos generaciones a la vez del mismo ejercicio pueden chocar en la base: la que pierde repite.
      cuenta = await conReintentoConflicto(guardar);
    } catch (e) {
      await borrarFicheroSuelto(filePath, () => prisma.annualAccounts.count({ where: { filePath } }));
      throw e;
    }

    return {
      accountId: cuenta.id,
      version: cuenta.version,
      bloqueos: v.bloqueos,
      avisos,
      avisosXbrl: xbrl?.avisos ?? [],
      format: cuenta.format,
      filePath: cuenta.filePath,
      hash: cuenta.hash,
      status: cuenta.status,
    };
  },

  /** Fichero XBRL guardado al generar esa version de las cuentas. */
  async obtenerXbrl(id: string): Promise<{ companyId: string; xml: string; nombre: string }> {
    const c = await this.obtener(id);
    // Retirada al deshacer el cierre (B7-E1-02): su XBRL lleva las cifras del cierre anterior
    // y es el fichero que se importa en D2 para presentar.
    if (cierreDeshecho(c.dataJson)) throw conflict('Esta versión dejó de valer al deshacerse el cierre: genera una versión nueva.');
    // D11: de ningún borrador. Es el fichero que se importa en el programa del Registro: con cifras
    // provisionales no debe poder acabar presentado. El PDF del borrador sí se descarga (lleva su portada).
    if (c.status === 'DRAFT') throw conflict('Estas cuentas están en borrador: el fichero XBRL se descarga cuando estén listas para presentar.');
    const datos = (c.dataJson ?? {}) as { xbrl?: string | null; ejercicio?: number; xbrlNoGenerado?: string | null };
    if (datos.xbrlNoGenerado) throw conflict(`No se generó el XBRL de esta versión: ${datos.xbrlNoGenerado}`);
    if (!datos.xbrl) {
      throw notFound(
        c.modelo === 'NORMAL'
          ? 'Para el modelo normal no se genera XBRL todavía.'
          : 'Esta versión se generó antes de que existiera el XBRL: genera una versión nueva.',
      );
    }
    return { companyId: c.companyId, xml: datos.xbrl, nombre: `cuentas-anuales-${datos.ejercicio ?? ''}-v${c.version}.xbrl` };
  },

  /** Notas de la memoria del ejercicio y lo que falta por completar. */
  async obtenerMemoria(fyId: string) {
    const fy = await fiscalYearsService.obtener(fyId);
    const ejercicio = ejercicioDe(fy);
    const notas = (fy.memoriaNotas ?? {}) as NotasMemoria;
    const detalle = await generarCuentasAnualesDetalle(fy.companyId, ejercicio);
    const memoria = generarMemoria({
      ejercicio,
      cuentas: detalle.cuentas,
      sociedad: detalle.sociedad,
      notas,
      saldos: detalle.saldos,
      saldosAnterior: detalle.saldosAnterior,
      asientos: detalle.asientos,
    });
    return { notas, pendientes: memoria.pendientes, memoria };
  },

  /** D37: las notas y su rastro (UPDATE_MEMORIA_NOTES, sin el texto) van en una transacción. */
  async guardarNotasMemoria(fyId: string, datos: Record<string, unknown>, userId?: string) {
    const notas = limpiarNotasMemoria(datos);
    await prisma.$transaction(async (tx) => {
      const fy = await tx.fiscalYear.update({ where: { id: fyId }, data: { memoriaNotas: notas as unknown as Prisma.InputJsonValue } });
      await registrarAuditoriaEnTransaccion(tx, { userId: userId ?? 'SYSTEM', companyId: fy.companyId, action: 'UPDATE_MEMORIA_NOTES', resourceType: 'FISCAL_YEAR', resourceId: fy.id });
    });
    return this.obtenerMemoria(fyId);
  },

  /**
   * Versiones de las cuentas del ejercicio. G5-R3 (D11): de un borrador no sale el XML del XBRL,
   * que tampoco se descarga; `dataJson.tieneXbrl` dice si lo tiene guardado (la pantalla lo avisa).
   */
  async listar(fyId: string) {
    const versiones = await prisma.annualAccounts.findMany({ where: { fiscalYearId: fyId }, orderBy: { version: 'desc' } });
    return versiones.map((c) => {
      const datos = c.dataJson as Prisma.JsonObject | null;
      return c.status === 'DRAFT' && datos ? { ...c, dataJson: { ...datos, xbrl: null, tieneXbrl: !!datos.xbrl } } : c;
    });
  },

  async obtener(id: string) {
    const c = await prisma.annualAccounts.findUnique({ where: { id } });
    if (!c) throw notFound('Cuentas anuales no encontradas.');
    return c;
  },

  /**
   * Registra la presentación en el Registro (status READY -> FILED).
   * D37: el cambio y su rastro (FILE_ANNUAL_ACCOUNTS) van en una transacción: sin rastro no queda presentada.
   */
  async registrarPresentacion(id: string, datos: { filedAt?: string; registryEntryNumber?: string; csv?: string }, userId?: string) {
    const c = await this.obtener(id);
    // Retirada al deshacer el cierre (B7-E1-02): se dice antes que «esta en borrador».
    if (cierreDeshecho(c.dataJson) && c.status === 'DRAFT') {
      throw conflict('Esta versión dejó de valer al deshacerse el cierre del ejercicio: con el ejercicio cerrado, genera una versión nueva de las cuentas.');
    }
    if (!puedeTransicionarCuentas(c.status as EstadoCuentas, 'FILED')) {
      throw badRequest(`No se puede presentar desde el estado ${c.status} (debe estar READY o tras DEFECTOS).`);
    }
    // Solo la ultima version y con el ejercicio cerrado (ARI-07). Cerrado como al
    // generarlas: con asientos de cierre lo esta aunque fy.estado no diga CLOSED.
    if (!c.isLatestVersion) {
      throw conflict(`Esta es la versión ${c.version} y hay una más reciente: presenta la última versión de las cuentas.`);
    }
    const fy = await fiscalYearsService.obtener(c.fiscalYearId);
    if ((await estadoEjercicioCuentas(fy)) === 'ABIERTO') {
      throw conflict('El ejercicio no está cerrado: ciérralo antes de anotar la presentación de las cuentas.');
    }
    if (await anteriorAlCierreVigente(c, fy)) throw conflict(VERSION_DE_OTRO_CIERRE);
    // B7-E2-F2: sin fecha se anota la de hoy, y esa tambien tiene que ser valida (un ejercicio
    // cerrado antes de su ultimo dia quedaba presentado con fecha anterior a su fin).
    const hoy = hoyEspana();
    if (!datos.filedAt) comprobarFechaPresentacion(hoy, fy);
    return prisma.$transaction(async (tx) => {
      const fila = await tx.annualAccounts.update({
        where: { id },
        data: {
          status: 'FILED',
          filedAt: datos.filedAt ?? hoy,
          registryEntryNumber: datos.registryEntryNumber,
          csv: datos.csv,
        },
      });
      await registrarAuditoriaEnTransaccion(tx, { userId: userId ?? 'SYSTEM', companyId: c.companyId, action: 'FILE_ANNUAL_ACCOUNTS', resourceType: 'ANNUAL_ACCOUNTS', resourceId: id });
      return fila;
    });
  },

  /**
   * El administrador de la empresa marca como «Lista para presentar» (DRAFT ->
   * READY) una version que la app deja en borrador SOLO por la memoria
   * incompleta: la app no sabe si lo que falta aplica a la sociedad, y lo asume
   * quien la marca. Lo demas no se fuerza: el ejercicio tiene que estar cerrado
   * (se mira ahora, con sus fechas), el balance cuadrar y el NIF ser valido.
   * Quien y cuando queda en dataJson.forzadaLista y en la auditoria (FORCE_READY_ANNUAL_ACCOUNTS),
   * que se graba en la misma transaccion que el cambio (D37): sin rastro no queda como lista.
   * D36: con la memoria incompleta hay que decir por qué se da por buena. `motivo` es el texto
   * que llega de la ruta (que lo pasa SIEMPRE, vacío si no vino): de 10 a 500 caracteres, o 400.
   * Con la memoria completa no se pide. Sin el parámetro (llamadas internas) tampoco. Queda en
   * forzadaLista y en el detalle del rastro.
   */
  async forzarLista(id: string, userId: string, motivo?: string) {
    const c = await this.obtener(id);
    if (c.status !== 'DRAFT') throw conflict('Solo se puede marcar como lista una versión en borrador.');
    if (!c.isLatestVersion) {
      throw conflict(`Esta es la versión ${c.version} y hay una más reciente: usa la última versión de las cuentas.`);
    }
    const fy = await fiscalYearsService.obtener(c.fiscalYearId);
    if ((await estadoEjercicioCuentas(fy)) === 'ABIERTO') {
      throw conflict('El ejercicio no está cerrado: ciérralo y genera una versión nueva. Esto no se puede saltar.');
    }
    const datos = (c.dataJson ?? {}) as { bloqueos?: string[]; bloqueosNoForzables?: string[] } & Record<string, unknown>;
    const bloqueos = datos.bloqueos ?? [];
    // Versiones de antes de guardar bloqueosNoForzables: todo lo que no sea la memoria.
    const noForzables = datos.bloqueosNoForzables ?? bloqueos.filter((b) => !b.startsWith('La memoria tiene'));
    if (noForzables.length) throw conflict(`No se puede marcar como lista: ${noForzables.join(' ')}`);
    // B8-X-03: como al presentar. Un borrador de antes del cierre vigente (se deshizo y se volvió
    // a cerrar) lleva cifras que pueden no ser ya las del libro: tampoco se marca como lista.
    // Va detrás de los bloqueos guardados (B8-X-03-R1): el borrador hecho con el ejercicio abierto
    // también es anterior al cierre, y su motivo es ese, no un cierre deshecho.
    if (await anteriorAlCierreVigente(c, fy)) throw conflict(VERSION_DE_OTRO_CIERRE);
    // D36: detrás de lo que no se fuerza (cada 409 conserva su motivo) y antes de tocar nada.
    const porQue = typeof motivo === 'string' ? motivo.trim() : '';
    const memoriaIncompleta = bloqueos.some((b) => b.startsWith('La memoria tiene'));
    const faltaMotivo = motivo !== undefined && memoriaIncompleta && porQue.length < MOTIVO_FORZAR_MIN;
    if (faltaMotivo || porQue.length > MOTIVO_FORZAR_MAX) {
      throw badRequest(`Escribe por qué das por buena la memoria incompleta (entre ${MOTIVO_FORZAR_MIN} y ${MOTIVO_FORZAR_MAX} caracteres). Quedará anotado.`, { campo: 'motivo' });
    }
    const forzadaLista = { userId, fecha: new Date().toISOString(), bloqueos, ...(porQue ? { motivo: porQue } : {}) };
    // El PDF del borrador empieza por «BORRADOR: NO PRESENTAR»: se rehace sin esa
    // portada con lo guardado al generar (cifras y memoria de esa version).
    const fichero = await rehacerPdfCuentas(c, []);
    // Solo si sigue en borrador (dos clics a la vez no hacen nada raro).
    await prisma.$transaction(async (tx) => {
      const r = await tx.annualAccounts.updateMany({
        where: { id, status: 'DRAFT' },
        data: { status: 'READY', ...(fichero ?? {}), dataJson: { ...datos, forzadaLista } as unknown as Prisma.InputJsonValue },
      });
      if (r.count !== 1) throw conflict('Esta versión ya no está en borrador.');
      await registrarAuditoriaEnTransaccion(tx, {
        userId,
        companyId: c.companyId,
        action: 'FORCE_READY_ANNUAL_ACCOUNTS',
        resourceType: 'ANNUAL_ACCOUNTS',
        resourceId: id,
        meta: { version: c.version, bloqueosAsumidos: bloqueos, ...(porQue ? { motivo: porQue } : {}) },
      });
    });
    return { cuentas: await this.obtener(id), bloqueos };
  },

  /**
   * Guarda la resolución del registrador (FILED -> APROBADO | DEFECTOS | RECHAZADO).
   * D37: el cambio y su rastro (RESOLVE_ANNUAL_ACCOUNTS) van en una transacción.
   */
  async registrarResolucion(id: string, status: string, userId?: string) {
    const c = await this.obtener(id);
    if (!RESOLUCIONES_CUENTAS.includes(status as EstadoCuentas)) {
      throw badRequest(`status debe ser uno de: ${RESOLUCIONES_CUENTAS.join(', ')}.`);
    }
    if (!puedeTransicionarCuentas(c.status as EstadoCuentas, status as EstadoCuentas)) {
      throw badRequest(`Transición no válida: ${c.status} -> ${status} (las cuentas deben estar FILED).`);
    }
    return prisma.$transaction(async (tx) => {
      const fila = await tx.annualAccounts.update({ where: { id }, data: { status } });
      await registrarAuditoriaEnTransaccion(tx, { userId: userId ?? 'SYSTEM', companyId: c.companyId, action: 'RESOLVE_ANNUAL_ACCOUNTS', resourceType: 'ANNUAL_ACCOUNTS', resourceId: id, meta: { status } });
      return fila;
    });
  },
};
