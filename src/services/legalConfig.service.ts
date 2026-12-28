import { conReintentoConflicto } from '../utils/reintento';
import { Prisma } from '@prisma/client';
import { prisma, type TransaccionBD } from '../config/database';
import { badRequest, conflict } from '../utils/http-errors';
import { normalizarNif, validarNifEspanol, type ResultadoNif } from '../utils/nif';
import { esCodigoPais, problemaCodigoPostal } from '../utils/geografia';
import { esPaisEspana } from '../domain/perfil-empresa.model';
import { esPaisUe } from '../domain/tipo-operacion.model';
import { monedasCuentaPermitidas, validarMonedaCuenta } from '../domain/divisas';
import { registrarAuditoriaEnTransaccion } from './auditoria.service';

export { esPaisEspana };
export { esEmpresaEspanola, monedaDeCuenta, perfilEmpresa } from './perfilEmpresa.service';

export interface LegalConfigInput {
  tipoSociedad?: string;
  ejercicioInicio?: string; // MM-DD
  ejercicioFin?: string; // MM-DD
  obligaLibroSocios?: boolean;
  obligaLibroContratos?: boolean;
  registroMercantilProvincia?: string | null;
  denominacion?: string | null;
  nif?: string | null;
  domicilioSocial?: string | null;
  codigoPostal?: string | null;
  municipio?: string | null;
  provincia?: string | null;
  actividad?: string | null;
  cnae?: string | null;
  datosRegistrales?: string | null;
  fechaConstitucion?: string | null;
  registroTomo?: string | null;
  registroFolio?: string | null;
  registroHoja?: string | null;
  registroInscripcion?: string | null;
  telefono?: string | null;
  email?: string | null;
  web?: string | null;
  /** Persona de contacto de los modelos informativos (apellidos y nombre). */
  personaContacto?: string | null;
  /** 390: clave de la actividad principal (A01, A03...). */
  claveActividad?: string | null;
  /** 390: epígrafe del IAE de la actividad principal, sin puntos. */
  epigrafeIae?: string | null;
  /** La empresa difiere el IVA de importacion (art. 74.1 RIVA): la app no deja registrar DUAs. */
  difiereIvaImportacion?: boolean;
  pais?: string;
  /** Moneda de la contabilidad (EUR o USD). Ver actualizar(). */
  monedaCuenta?: string;
}

const TEXTOS = [
  'registroMercantilProvincia',
  'denominacion',
  'nif',
  'domicilioSocial',
  'codigoPostal',
  'municipio',
  'provincia',
  'actividad',
  'cnae',
  'datosRegistrales',
  'fechaConstitucion',
  'registroTomo',
  'registroFolio',
  'registroHoja',
  'registroInscripcion',
  'telefono',
  'email',
  'web',
  'personaContacto',
  'claveActividad',
  'epigrafeIae',
] as const;
// AUTONOMO: empresario individual (no se inscribe en el Registro Mercantil).
const TIPOS_SOCIEDAD = ['SA', 'SL', 'SLU', 'SCP', 'AUTONOMO', 'OTRA'];
/** Formas que se inscriben en el Registro Mercantil (deben llevar los datos registrales). */
export const INSCRIBIBLES = ['SA', 'SL', 'SLU'];
/** Largo maximo de los campos de texto corto (VARCHAR(191) en MySQL). */
export const TEXTO_MAX = 191;

/** Campos que faltan para que la empresa pueda facturar con todos los datos. */
export function camposPendientesEmpresa(cfg: Record<string, unknown> | null): string[] {
  const vacio = (k: string) => !String(cfg?.[k] ?? '').trim();
  const espana = esPaisEspana(cfg?.pais as string | null | undefined);
  const faltan: string[] = [];
  for (const [k, nombre] of [
    ['denominacion', 'Denominación o nombre'],
    ['nif', espana ? 'NIF' : 'Identificación fiscal'],
    ['domicilioSocial', 'Domicilio'],
    ['codigoPostal', 'Código postal'],
    ['municipio', 'Municipio'],
    ...(espana ? ([['provincia', 'Provincia']] as const) : []),
  ] as const) {
    if (vacio(k)) faltan.push(nombre);
  }
  // El Registro Mercantil espanol solo se exige a sociedades espanolas.
  if (espana && INSCRIBIBLES.includes(String(cfg?.tipoSociedad ?? 'SL'))) {
    for (const [k, nombre] of [
      ['registroMercantilProvincia', 'Registro Mercantil (provincia)'],
      ['registroTomo', 'Tomo'],
      ['registroFolio', 'Folio'],
      ['registroHoja', 'Hoja'],
      ['registroInscripcion', 'Inscripción'],
    ] as const) {
      if (vacio(k)) faltan.push(nombre);
    }
  }
  return faltan;
}

/** "Inscrita en el Registro Mercantil de X, Tomo T, Folio F, Hoja H, Inscripción I" o null. */
export function textoInscripcionRegistral(cfg: Record<string, unknown> | null): string | null {
  if (!cfg) return null;
  const v = (k: string) => String(cfg[k] ?? '').trim();
  // Fuera de Espana: el texto libre de datos registrales, tal cual.
  if (String(cfg.pais ?? 'ES').toUpperCase() !== 'ES') return v('datosRegistrales') || null;
  if (!INSCRIBIBLES.includes(String(cfg.tipoSociedad ?? ''))) return null;
  const partes = [
    v('registroTomo') && `Tomo ${v('registroTomo')}`,
    v('registroFolio') && `Folio ${v('registroFolio')}`,
    v('registroHoja') && `Hoja ${v('registroHoja')}`,
    v('registroInscripcion') && `Inscripción ${v('registroInscripcion')}`,
  ].filter(Boolean);
  if (!partes.length) return v('datosRegistrales') ? `Datos registrales: ${v('datosRegistrales')}` : null;
  const reg = v('registroMercantilProvincia');
  return `Inscrita en el Registro Mercantil${reg ? ` de ${reg}` : ''}, ${partes.join(', ')}.`;
}

/**
 * Solo los campos de la configuracion legal. Antes se guardaba el cuerpo tal
 * cual (incluidos id o companyId).
 */
export function limpiarLegalConfig(datos: Record<string, unknown>, paisActual = 'ES'): LegalConfigInput {
  const limpio: Record<string, unknown> = {};
  for (const campo of TEXTOS) {
    if (datos[campo] === undefined) continue;
    const v = datos[campo] === null ? '' : String(datos[campo]).trim();
    // Las columnas de texto son VARCHAR(191) (lo que Prisma pone por defecto en
    // MySQL); antes se cortaba a 300 y un texto largo acababa en un error 500.
    limpio[campo] = v === '' ? null : v.slice(0, campo === 'actividad' ? 2000 : campo === 'personaContacto' ? 80 : TEXTO_MAX);
  }
  if (datos.tipoSociedad !== undefined) {
    const t = String(datos.tipoSociedad).toUpperCase();
    if (!TIPOS_SOCIEDAD.includes(t)) {
      throw badRequest(`tipoSociedad debe ser uno de: ${TIPOS_SOCIEDAD.join(', ')}.`, { campo: 'tipoSociedad' });
    }
    limpio.tipoSociedad = t;
  }
  for (const campo of ['ejercicioInicio', 'ejercicioFin'] as const) {
    if (datos[campo] === undefined) continue;
    const v = String(datos[campo]);
    if (!/^\d{2}-\d{2}$/.test(v)) throw badRequest(`${campo} tiene que tener el formato MM-DD.`, { campo });
    limpio[campo] = v;
  }
  for (const campo of ['obligaLibroSocios', 'obligaLibroContratos', 'difiereIvaImportacion'] as const) {
    if (datos[campo] !== undefined) limpio[campo] = Boolean(datos[campo]);
  }
  // CNAE-2025 (obligatorio en los depositos desde el 29/05/2026): codigo de 2 a
  // 4 cifras, con o sin punto (47.11 o 4711). Se guarda sin punto.
  if (typeof limpio.cnae === 'string') {
    const cnae = (limpio.cnae as string).replace(/\./g, '');
    if (!/^\d{2,4}$/.test(cnae)) {
      throw badRequest('El CNAE tiene que ser un código CNAE-2025 de 2 a 4 cifras (por ejemplo 4711).', { campo: 'cnae' });
    }
    limpio.cnae = cnae;
  }
  // Datos estadísticos del 390: clave de actividad (A01, A03, B01...) y
  // epígrafe del IAE de hasta 4 caracteres (615.1 se guarda como 6151).
  if (typeof limpio.claveActividad === 'string') {
    const clave = (limpio.claveActividad as string).toUpperCase().replace(/\s/g, '');
    if (!/^[AB]\d{2}$/.test(clave)) {
      throw badRequest('La clave de actividad del 390 es una letra y dos cifras: A01 si arrienda inmuebles, A03 para el resto de actividades empresariales...', { campo: 'claveActividad' });
    }
    limpio.claveActividad = clave;
  }
  if (typeof limpio.epigrafeIae === 'string') {
    const epigrafe = (limpio.epigrafeIae as string).toUpperCase().replace(/[\s.]/g, '');
    if (!/^[0-9A-Z]{1,4}$/.test(epigrafe)) {
      throw badRequest('El epígrafe del IAE tiene como mucho 4 cifras (por ejemplo 615.1 o 6151).', { campo: 'epigrafeIae' });
    }
    limpio.epigrafeIae = epigrafe;
  }
  if (typeof limpio.email === 'string' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(limpio.email as string)) {
    throw badRequest('El email de la empresa no es válido.', { campo: 'email' });
  }
  if (datos.pais !== undefined) {
    const pais = String(datos.pais).trim().toUpperCase();
    if (!/^[A-Z]{2}$/.test(pais)) throw badRequest('El país tiene que ser un código de dos letras (ES, MA, US...).', { campo: 'pais' });
    // Solo codigos ISO que existen: un "SP" pensando en Espana convertia la
    // empresa en extranjera (sin comprobar el NIF ni pedir provincia).
    if (!esCodigoPais(pais)) {
      throw badRequest(`«${pais}» no es un código de país. Usa el código ISO de dos letras (por ejemplo ES para España, BE para Bélgica o GB para el Reino Unido).`, {
        campo: 'pais',
      });
    }
    limpio.pais = pais;
  }
  const espana = (limpio.pais ?? paisActual) === 'ES';
  if (espana && typeof limpio.codigoPostal === 'string' && !/^\d{5}$/.test(limpio.codigoPostal as string)) {
    throw badRequest('El código postal tiene que tener 5 cifras.', { campo: 'codigoPostal' });
  }
  if (typeof limpio.nif === 'string') limpio.nif = (limpio.nif as string).toUpperCase().replace(/[\s-]/g, '');
  if (typeof limpio.fechaConstitucion === 'string' && !/^\d{4}-\d{2}-\d{2}$/.test(limpio.fechaConstitucion as string)) {
    throw badRequest('fechaConstitucion tiene que tener el formato AAAA-MM-DD.', { campo: 'fechaConstitucion' });
  }
  if (datos.monedaCuenta !== undefined && datos.monedaCuenta !== null && datos.monedaCuenta !== '') {
    limpio.monedaCuenta = validarMonedaCuenta(datos.monedaCuenta, String(limpio.pais ?? paisActual));
  }
  return limpio as LegalConfigInput;
}

/**
 * Libros que se legalizan en el Registro Mercantil segun la forma juridica: el
 * registro de socios (o de acciones nominativas) en las sociedades de capital
 * espanolas y el de contratos con el socio unico en las unipersonales. Se usa
 * en el alta y cada vez que cambian la forma o el pais en "Datos de la
 * empresa" (lo leen el cierre del ejercicio y la legalizacion de libros).
 */
export function librosObligatorios(tipoSociedad: string, pais: string): { obligaLibroSocios: boolean; obligaLibroContratos: boolean } {
  const espana = String(pais ?? 'ES').toUpperCase() === 'ES';
  const tipo = String(tipoSociedad ?? '').toUpperCase();
  return { obligaLibroSocios: espana && INSCRIBIBLES.includes(tipo), obligaLibroContratos: espana && tipo === 'SLU' };
}

/**
 * El NIF espanol tiene que cuadrar con la forma juridica: las S.A. llevan A,
 * las S.L. (tambien las unipersonales) llevan B, y un autonomo usa su NIF
 * personal. Asi no se cuela una empresa con la forma o el NIF cambiados.
 * `campo` es el que se senala en el formulario (el que se acaba de cambiar).
 */
export function comprobarNifSegunForma(tipoSociedad: string, nif: ResultadoNif, campo: 'nif' | 'tipoSociedad' = 'nif'): void {
  const inicial = nif.normalizado[0];
  if (tipoSociedad === 'SA' && inicial !== 'A') {
    throw badRequest(`El NIF de una sociedad anónima empieza por A y ${nif.normalizado} no. Revisa el NIF o la forma jurídica.`, { campo });
  }
  if ((tipoSociedad === 'SL' || tipoSociedad === 'SLU') && inicial !== 'B') {
    throw badRequest(`El NIF de una sociedad limitada empieza por B y ${nif.normalizado} no. Revisa el NIF o la forma jurídica.`, { campo });
  }
  if (tipoSociedad === 'AUTONOMO' && nif.tipo === 'CIF') {
    throw badRequest('Un autónomo factura con su NIF personal (DNI o NIE), no con un CIF de sociedad. Revisa el NIF o la forma jurídica.', {
      campo,
    });
  }
}

/**
 * Ninguna otra empresa puede tener ya ese NIF. LegalConfig.nif no es unico en
 * el esquema, asi que se comprueba aqui, DENTRO de la transaccion que guarda y
 * con FOR UPDATE. En MySQL/MariaDB (InnoDB, donde corren los tests) la consulta
 * recorre la tabla entera (compara el NIF normalizado, sin indice) y bloquea lo
 * que recorre, huecos incluidos: dos altas o ediciones a la vez con el mismo
 * NIF no pasan las dos (la segunda espera y ve la primera, o se aborta una por
 * interbloqueo y se repite, ver conReintentoConflicto).
 * OJO: en TiDB (produccion) no hay bloqueos de hueco y FOR UPDATE solo bloquea
 * las filas que devuelve; con un NIF nuevo no devuelve ninguna. Dos
 * operaciones con el mismo NIF en el mismo instante podrian pasar las dos. Para
 * cerrarlo del todo hace falta un indice unico (p. ej. una columna nifClave
 * normalizada con @unique), que es un cambio de esquema pendiente.
 * Se compara sin espacios, guiones ni puntos y con o sin el prefijo ES. Los
 * datos legales que hayan quedado de una empresa que ya no existe no cuentan.
 *
 * `excluirCompanyId`: al editar los datos de una empresa, ella misma no cuenta.
 *
 * Empresas de pruebas de VERI*FACTU (Company.pruebasVerifactuDe): usan el NIF
 * de su empresa real. Solo esa pareja puede repetir NIF: al editar una de las
 * dos no cuenta la otra, y al crear la de pruebas (`opciones.pruebasDe`, el id
 * de la real) no cuenta la real. Cualquier otra empresa con el NIF sigue dando 409.
 *
 * El nombre y el estado de la otra empresa solo van en el 409 con
 * `opciones.detalle` (admin global): sin el, el texto es generico para que
 * nadie con permiso en una sola empresa pueda sondear NIFs ajenos (AUTZB-02).
 */
export async function comprobarNifLibre(
  tx: TransaccionBD,
  nif: string,
  excluirCompanyId?: string,
  opciones: { pruebasDe?: string; detalle?: boolean } = {},
): Promise<void> {
  const clave = nif.toUpperCase().replace(/[\s.-]/g, '');
  const filas = await tx.$queryRaw<Array<{ companyId: string }>>`
    SELECT companyId FROM LegalConfig
    WHERE UPPER(REPLACE(REPLACE(REPLACE(nif, ' ', ''), '-', ''), '.', '')) IN (${clave}, ${`ES${clave}`})
    FOR UPDATE`;
  const ignorar = new Set([excluirCompanyId, opciones.pruebasDe].filter((x): x is string => !!x));
  let otras = filas.map((f) => f.companyId).filter((id) => !ignorar.has(id));
  if (!otras.length) return;
  if (excluirCompanyId) {
    // La pareja de la empresa que se guarda: su empresa de pruebas, o su real si ella es la de pruebas.
    const pareja = await tx.company.findMany({
      where: { OR: [{ pruebasVerifactuDe: excluirCompanyId }, { id: excluirCompanyId }] },
      select: { id: true, pruebasVerifactuDe: true },
    });
    for (const c of pareja) ignorar.add(c.id === excluirCompanyId ? (c.pruebasVerifactuDe ?? c.id) : c.id);
    otras = otras.filter((id) => !ignorar.has(id));
    if (!otras.length) return;
  }
  const otra = await tx.company.findFirst({
    where: { id: { in: otras } },
    select: { name: true, isActive: true },
  });
  if (!otra) return;
  if (!opciones.detalle) {
    throw conflict(
      `Otra empresa de la plataforma ya tiene el NIF ${nif}. Revisa el NIF: dos empresas no pueden facturar con el mismo. Si es correcto, habla con el administrador.`,
      { campo: 'nif' },
    );
  }
  const quien = `«${otra.name}»${otra.isActive ? '' : ' (desactivada)'}`;
  throw conflict(
    excluirCompanyId
      ? `Otra empresa ya tiene el NIF ${nif}: ${quien}. Revisa el NIF: dos empresas no pueden facturar con el mismo.`
      : `Ya existe una empresa con el NIF ${nif}: ${quien}. Si es la misma, entra en ella desde la lista en lugar de darla de alta otra vez.`,
    { campo: 'nif' },
  );
}

/**
 * Moneda de cuenta por defecto segun el pais: euros en Espana y en la UE; en el
 * resto (EE. UU., Hong Kong...), dolares.
 */
export function monedaCuentaPorPais(pais: string): string {
  return esPaisEspana(pais) || esPaisUe(pais) ? 'EUR' : 'USD';
}

/**
 * Decide la moneda de cuenta tras guardar la configuracion:
 *  - con facturas, asientos o nominas, el pais no pasa de Espana a otro ni al reves: el
 *    IVA, el idioma y los modelos de lo ya emitido dependen de ello;
 *  - sin cambiar el pais ni la moneda, se deja como esta;
 *  - la indicada o, si cambia el pais, la de su pais (USD fuera de la UE); con
 *    documentos, la que ya habia. Tiene que valer para el pais: Espana y la UE,
 *    EUR; EE. UU. y Hong Kong, USD;
 *  - no cambia si la empresa ya tiene facturas, asientos o nominas.
 */
export function decidirMonedaCuenta(opc: {
  indicada?: string;
  paisAnterior: string;
  paisNuevo: string;
  monedaActual: string;
  tieneDocumentos: boolean;
}): string {
  const { indicada, paisAnterior, paisNuevo, monedaActual, tieneDocumentos } = opc;
  const cambiaPais = paisNuevo !== paisAnterior;
  if (tieneDocumentos && cambiaPais && esPaisEspana(paisAnterior) !== esPaisEspana(paisNuevo)) {
    throw badRequest(
      esPaisEspana(paisAnterior)
        ? 'La empresa ya tiene facturas, asientos o nóminas como empresa establecida en España: no se puede cambiar a otro país (sus facturas llevan IVA español y se declaran a la AEAT). Si va a operar desde otro país, dala de alta como empresa nueva.'
        : 'La empresa ya tiene facturas, asientos o nóminas como empresa no establecida en España: no se puede cambiar a España. Si tiene establecimiento permanente en España, dala de alta como empresa nueva con país España.',
    );
  }
  if (!cambiaPais && (indicada === undefined || indicada === monedaActual)) return monedaActual;
  // Sin indicarla: un cambio de pais no reescribe una contabilidad con documentos.
  const nueva = indicada ?? (tieneDocumentos ? monedaActual : monedaCuentaPorPais(paisNuevo));
  if (!monedasCuentaPermitidas(paisNuevo).includes(nueva) && tieneDocumentos && nueva === monedaActual) {
    throw badRequest(
      `La contabilidad está en ${monedaActual} y la empresa ya tiene facturas, asientos o nóminas: no se puede cambiar a un país que la lleva en otra moneda.`,
    );
  }
  validarMonedaCuenta(nueva, paisNuevo);
  if (nueva === monedaActual) return monedaActual;
  if (tieneDocumentos) {
    throw badRequest(
      `No se puede cambiar la moneda de la contabilidad (${monedaActual}): la empresa ya tiene facturas, asientos o nóminas.`,
    );
  }
  return nueva;
}

/** La config sin los bytes del logo (no viajan en el JSON): solo si hay logo. */
function sinLogo<T extends { logo?: unknown; logoMime?: string | null }>(cfg: T) {
  const { logo, logoMime, ...resto } = cfg;
  void logoMime;
  const pendientes = camposPendientesEmpresa(resto as Record<string, unknown>);
  // `completo`: la app pide estos datos al entrar en la empresa hasta que esten.
  return { ...resto, tieneLogo: !!logo, completo: pendientes.length === 0, pendientes };
}

/**
 * B9-5-06: lo que cambio en una actualizacion, para la auditoria (no va en la respuesta: no es
 * un campo de la configuracion).
 */
interface CambiosLegalConfig {
  cambios: Record<string, { antes: unknown; despues: unknown }>;
  /** Telefono, correo, persona de contacto y direccion: solo el nombre del campo, nunca el valor. */
  camposSinDetalle?: string[];
}
/** Los campos de la fila que se comparan: todos menos los bytes del logo. */
const FILA_SIN_LOGO = Object.fromEntries(
  Prisma.dmmf.datamodel.models
    .find((m) => m.name === 'LegalConfig')!
    .fields.filter((c) => c.kind === 'scalar' && c.name !== 'logo' && c.name !== 'logoMime')
    .map((c) => [c.name, true]),
) as Record<Exclude<keyof Prisma.LegalConfigSelect, 'logo' | 'logoMime'>, true>;
const SIN_DETALLE = new Set(['telefono', 'email', 'personaContacto', 'domicilioSocial', 'codigoPostal']);

/** Compara lo guardado con lo que habia, solo en los campos que se han escrito. Nunca lanza. */
function compararLegalConfig(antes: Record<string, unknown> | null, escrito: Record<string, unknown>, despues: Record<string, unknown>): CambiosLegalConfig | undefined {
  try {
    const cambios: CambiosLegalConfig['cambios'] = {};
    const sinDetalle: string[] = [];
    for (const campo of Object.keys(escrito).sort()) {
      const a = antes?.[campo] ?? null;
      const d = despues[campo] ?? null;
      if (a === d) continue;
      if (SIN_DETALLE.has(campo)) sinDetalle.push(campo);
      else cambios[campo] = { antes: a, despues: d };
    }
    return sinDetalle.length ? { cambios, camposSinDetalle: sinDetalle } : { cambios };
  } catch {
    return undefined;
  }
}

const LOGO_MAX = 1024 * 1024;

/** Tipo real del fichero por su cabecera (no fiarse de la extension ni del navegador). */
export function tipoImagen(buf: Buffer): 'image/png' | 'image/jpeg' | null {
  if (buf.length > 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  return null;
}

/**
 * La empresa ya tiene facturas, asientos o nominas: ni su pais (Espana u otro)
 * ni su moneda de cuenta se pueden cambiar. Cuentan tambien las nominas en
 * borrador (sin asiento todavia) y los seguros sociales guardados: son importes
 * en euros de la Seguridad Social y del IRPF espanoles.
 */
async function tieneDocumentos(companyId: string): Promise<boolean> {
  const [factura, gasto, asiento, nomina, segurosSociales] = await Promise.all([
    prisma.incomeInvoice.findFirst({ where: { companyId }, select: { id: true } }),
    prisma.expenseInvoice.findFirst({ where: { companyId }, select: { id: true } }),
    prisma.journalEntry.findFirst({ where: { companyId }, select: { id: true } }),
    prisma.nomina.findFirst({ where: { companyId, estado: { not: 'ANULADA' } }, select: { id: true } }),
    prisma.liquidacionSS.findFirst({ where: { companyId }, select: { id: true } }),
  ]);
  return !!(factura || gasto || asiento || nomina || segurosSociales);
}

export const legalConfigService = {
  /**
   * Devuelve la config legal de la empresa, creándola con valores por defecto si
   * no existe. `monedaCuentaEditable`: false si ya hay facturas o asientos (la
   * moneda de la contabilidad ya no se puede cambiar).
   */
  async obtener(companyId: string) {
    const existente =
      (await prisma.legalConfig.findUnique({ where: { companyId } })) ?? (await prisma.legalConfig.create({ data: { companyId } }));
    return { ...sinLogo(existente), monedaCuentaEditable: !(await tieneDocumentos(companyId)) };
  },

  /**
   * Guarda los datos de la empresa ("Datos de la empresa"). Ademas de
   * limpiarLegalConfig, cuando cambia lo que les afecta:
   * - forma juridica o pais: se recalculan los libros obligatorios (salvo que
   *   el cuerpo los traiga), igual que en el alta;
   * - NIF (o el pais pasa a Espana): en Espana, su caracter de control; y
   *   ninguna otra empresa puede tenerlo ya (409, como en el alta);
   * - NIF o forma juridica en Espana: que cuadren (S.A. con A, S.L. con B...);
   * - codigo postal, provincia o pais en Espana: que el CP exista y sea de esa
   *   provincia.
   * - moneda de la contabilidad (EUR o USD): ver decidirMonedaCuenta; con
   *   facturas o asientos no cambia, y si cambia, las cuentas bancarias pasan
   *   a la nueva en la misma transaccion.
   * Lo que ya estaba guardado y no se toca no se vuelve a comprobar: una
   * empresa antigua puede seguir guardando el resto de sus datos.
   *
   * D37: con `quien.userId`, el rastro (UPDATE_LEGAL_CONFIG, con lo que cambio) se graba en la
   * misma transaccion: si no se puede grabar, los datos se quedan como estaban.
   */
  async actualizar(
    companyId: string,
    datos: Record<string, unknown>,
    /** Quien guarda, si es administrador de la empresa y si es admin global (lo decide el controlador, nunca el cuerpo). */
    quien: { userId?: string; esAdministrador?: boolean; esAdminGlobal?: boolean } = {},
  ) {
    // Toda la fila menos el logo (B9-5-06: el «antes» de la auditoria sale de esta misma lectura).
    const actual = await prisma.legalConfig.findUnique({ where: { companyId }, select: FILA_SIN_LOGO });
    // Sin fila todavia: los valores por defecto del esquema.
    const antes = {
      pais: actual?.pais ?? 'ES',
      tipoSociedad: actual?.tipoSociedad ?? 'SL',
      nif: actual?.nif ?? null,
      codigoPostal: actual?.codigoPostal ?? null,
      provincia: actual?.provincia ?? null,
    };
    const monedaActual = actual?.monedaCuenta ?? 'EUR';
    const limpio = limpiarLegalConfig(datos ?? {}, antes.pais);
    delete (limpio as Record<string, unknown>).logo;
    delete (limpio as Record<string, unknown>).logoMime;

    const despues = {
      pais: limpio.pais ?? antes.pais,
      tipoSociedad: limpio.tipoSociedad ?? antes.tipoSociedad,
      nif: limpio.nif !== undefined ? limpio.nif : antes.nif,
      codigoPostal: limpio.codigoPostal !== undefined ? limpio.codigoPostal : antes.codigoPostal,
      provincia: limpio.provincia !== undefined ? limpio.provincia : antes.provincia,
    };
    const cambiaPais = despues.pais !== antes.pais;
    const cambiaForma = despues.tipoSociedad !== antes.tipoSociedad;
    const cambiaNif = normalizarNif(despues.nif) !== normalizarNif(antes.nif);
    const cambiaCp = (despues.codigoPostal ?? '') !== (antes.codigoPostal ?? '');
    const cambiaProvincia = (despues.provincia ?? '') !== (antes.provincia ?? '');
    const espana = despues.pais === 'ES';

    // P10 (spec verifactu): con VERI*FACTU en marcha los registros van encadenados
    // al NIF de la empresa, que no puede cambiar. La denominacion si: solo afecta
    // a las facturas nuevas. (En F1 tambien se mirara si ya hay registros.)
    const cambiaNifGuardado = cambiaNif && !!normalizarNif(antes.nif);
    // Empresas de pruebas de VERI*FACTU: la de pruebas usa el NIF de su real, asi
    // que ni una ni otra pueden cambiarlo (la cadena de pruebas va con ese NIF).
    if (cambiaNif) {
      const yo = await prisma.company.findUnique({ where: { id: companyId }, select: { pruebasVerifactuDe: true } });
      if (yo?.pruebasVerifactuDe) {
        throw conflict('Esta es una empresa de pruebas de VERI*FACTU y usa el NIF de su empresa real: no se puede cambiar.', {
          campo: 'nif',
          codigo: 'VERIFACTU_EMPRESA_PRUEBAS_NIF',
          code: 'VERIFACTU_EMPRESA_PRUEBAS_NIF',
        });
      }
      const pruebas = await prisma.company.findUnique({ where: { pruebasVerifactuDe: companyId }, select: { name: true } });
      if (pruebas) {
        throw conflict(
          `Esta empresa tiene una empresa de pruebas de VERI*FACTU («${pruebas.name}») con su mismo NIF, así que el NIF no se puede cambiar. Si está mal, habla con el administrador.`,
          { campo: 'nif', codigo: 'VERIFACTU_TIENE_EMPRESA_PRUEBAS', code: 'VERIFACTU_TIENE_EMPRESA_PRUEBAS' },
        );
      }
    }
    if (cambiaNifGuardado) {
      const vf = await prisma.verifactuConfig.findUnique({ where: { companyId }, select: { estado: true } });
      if (vf && vf.estado !== 'DESACTIVADO') {
        throw conflict(
          'Esta empresa tiene VERI*FACTU en marcha y sus registros van ligados a este NIF, así que no se puede cambiar. ' +
            'Si el NIF está mal, habla con el administrador antes de seguir facturando.',
          { campo: 'nif' },
        );
      }
    }
    // Con facturas ya emitidas, el NIF (y pasar a autonomo o dejar de serlo, que
    // cambia la fecha de VERI*FACTU) solo lo cambia un administrador, confirmandolo:
    // hasta que cada factura guarde su copia de los datos del emisor (F1), su PDF
    // se vuelve a dibujar con el NIF de ahora.
    const cambiaAutonomo = cambiaForma && (antes.tipoSociedad === 'AUTONOMO' || despues.tipoSociedad === 'AUTONOMO');
    let facturasEmitidas = 0;
    if (cambiaNifGuardado || cambiaAutonomo) {
      facturasEmitidas = await prisma.incomeInvoice.count({ where: { companyId, estadoDocumento: 'FINAL' } });
      const campo = cambiaNifGuardado ? 'nif' : 'tipoSociedad';
      const que = cambiaNifGuardado ? 'el NIF' : 'la forma jurídica (autónomo o sociedad)';
      if (facturasEmitidas > 0 && !quien.esAdministrador) {
        throw conflict(
          `Esta empresa ya ha emitido facturas, así que ${que} solo lo puede cambiar un administrador de la empresa. Pídeselo si está mal.`,
          { campo, codigo: 'NIF_CON_FACTURAS' },
        );
      }
      if (facturasEmitidas > 0 && datos.confirmarCambioNif !== true) {
        const n = facturasEmitidas === 1 ? 'Ya hay 1 factura emitida' : `Ya hay ${facturasEmitidas} facturas emitidas`;
        throw conflict(
          `${n} con los datos actuales de la empresa. Cambia ${que} solo si estaba mal: ` +
            'en la app, el PDF de esas facturas saldrá con el dato nuevo. ¿Quieres cambiarlo de todas formas?',
          { campo, codigo: 'CONFIRMAR_CAMBIO_NIF', facturasEmitidas },
        );
      }
    }

    if (cambiaPais || cambiaForma) {
      const libros = librosObligatorios(despues.tipoSociedad, despues.pais);
      if (limpio.obligaLibroSocios === undefined) limpio.obligaLibroSocios = libros.obligaLibroSocios;
      if (limpio.obligaLibroContratos === undefined) limpio.obligaLibroContratos = libros.obligaLibroContratos;
    }

    if (espana && despues.nif && (cambiaNif || cambiaPais || cambiaForma)) {
      const nif = validarNifEspanol(despues.nif);
      if (cambiaNif || cambiaPais) {
        if (!nif.valido) throw badRequest(nif.motivo ?? 'El NIF no es válido.', { campo: 'nif' });
        limpio.nif = nif.normalizado;
      }
      comprobarNifSegunForma(despues.tipoSociedad, nif, cambiaNif ? 'nif' : 'tipoSociedad');
    }
    // Un NIF espanol valido se guarda siempre igual (sin puntos ni prefijo ES), como en el alta.
    if (espana && typeof limpio.nif === 'string') {
      const nif = validarNifEspanol(limpio.nif);
      if (nif.valido) limpio.nif = nif.normalizado;
    }

    if (espana && despues.codigoPostal && (cambiaCp || cambiaProvincia || cambiaPais)) {
      const problema = problemaCodigoPostal(despues.codigoPostal, despues.provincia);
      if (problema) {
        const campo = problema.tipo === 'provincia' && !cambiaCp ? 'provincia' : 'codigoPostal';
        throw badRequest(problema.mensaje, { campo });
      }
    }

    // Moneda de la contabilidad (divisas): solo se decide si se indica o cambia el
    // pais; con facturas o asientos no se puede cambiar (ver decidirMonedaCuenta).
    if (limpio.monedaCuenta !== undefined || cambiaPais) {
      limpio.monedaCuenta = decidirMonedaCuenta({
        indicada: limpio.monedaCuenta,
        paisAnterior: antes.pais,
        paisNuevo: despues.pais,
        monedaActual,
        tieneDocumentos: await tieneDocumentos(companyId),
      });
    }
    const cambiaMoneda = limpio.monedaCuenta !== undefined && limpio.monedaCuenta !== monedaActual;

    const guardar = async (db: TransaccionBD) => {
      const cfg = await db.legalConfig.upsert({
        where: { companyId },
        update: limpio,
        create: { companyId, ...limpio },
      });
      // El NIF y la forma juridica dejan rastro con el valor anterior y el nuevo.
      if (quien.userId && ((cambiaNif && limpio.nif !== undefined) || cambiaForma)) {
        await db.auditLog.create({
          data: {
            userId: quien.userId,
            companyId,
            action: 'NIF_EMPRESA_CAMBIADO',
            resourceType: 'LEGAL_CONFIG',
            resourceId: cfg.id,
            meta: {
              nif: { antes: antes.nif, despues: cfg.nif },
              tipoSociedad: { antes: antes.tipoSociedad, despues: cfg.tipoSociedad },
              facturasEmitidas,
            },
          },
        });
      }
      // Sin facturas ni asientos se puede cambiar la moneda de la contabilidad: las
      // cuentas bancarias, que se dieron de alta en la anterior, pasan a la nueva.
      if (cambiaMoneda) {
        await db.bankAccount.updateMany({ where: { companyId, moneda: monedaActual }, data: { moneda: limpio.monedaCuenta } });
      }
      if (quien.userId) {
        await registrarAuditoriaEnTransaccion(db, {
          userId: quien.userId,
          companyId,
          action: 'UPDATE_LEGAL_CONFIG',
          resourceType: 'LEGAL_CONFIG',
          resourceId: cfg.id,
          // B9-5-06: que campos cambiaron, con su antes y su despues.
          meta: compararLegalConfig(actual, limpio as Record<string, unknown>, cfg as Record<string, unknown>) as Record<string, unknown> | undefined,
        });
      }
      return cfg;
    };
    const conMoneda = async <T extends { logo?: unknown; logoMime?: string | null }>(cfg: T) => ({
      ...sinLogo(cfg),
      monedaCuentaEditable: !(await tieneDocumentos(companyId)),
    });
    if (!cambiaNif || !limpio.nif) {
      // Sin NIF nuevo: una transaccion solo si tambien hay que dejar el rastro o pasar las
      // cuentas bancarias de moneda.
      return conMoneda(quien.userId || cambiaMoneda || cambiaForma ? await prisma.$transaction((tx) => guardar(tx)) : await guardar(prisma));
    }
    // NIF nuevo: se comprueba que este libre y se guarda en la misma transaccion.
    const nifNuevo = limpio.nif;
    return conMoneda(
      await conReintentoConflicto(() =>
        prisma.$transaction(async (tx) => {
          await comprobarNifLibre(tx, nifNuevo, companyId, { detalle: quien.esAdminGlobal === true });
          return guardar(tx);
        }),
      ),
    );
  },

  /** Guarda el logo de la empresa (PNG o JPG, hasta 1 MB). D37: con `actor`, y su rastro en la misma transaccion. */
  async guardarLogo(companyId: string, fichero: Buffer | undefined, actor?: { userId: string }) {
    if (!fichero?.length) throw badRequest('Elige una imagen PNG o JPG.');
    if (fichero.length > LOGO_MAX) throw badRequest('El logo no puede pasar de 1 MB.');
    const mime = tipoImagen(fichero);
    if (!mime) throw badRequest('El logo tiene que ser una imagen PNG o JPG.');
    const guardar = (db: TransaccionBD) =>
      db.legalConfig.upsert({
        where: { companyId },
        update: { logo: fichero, logoMime: mime },
        create: { companyId, logo: fichero, logoMime: mime },
      });
    if (!actor) {
      await guardar(prisma);
      return;
    }
    await prisma.$transaction(async (tx) => {
      await guardar(tx);
      await registrarAuditoriaEnTransaccion(tx, {
        userId: actor.userId,
        companyId,
        action: 'UPDATE_COMPANY_LOGO',
        resourceType: 'LEGAL_CONFIG',
        resourceId: companyId,
      });
    });
  },

  async obtenerLogo(companyId: string): Promise<{ bytes: Buffer; mime: string } | null> {
    const cfg = await prisma.legalConfig.findUnique({ where: { companyId }, select: { logo: true, logoMime: true } });
    return cfg?.logo && cfg.logoMime ? { bytes: Buffer.from(cfg.logo), mime: cfg.logoMime } : null;
  },

  /**
   * Quita el logo y devuelve si lo habia. D37: con `actor`, el rastro va en la misma
   * transaccion, y solo si habia logo que quitar.
   */
  async borrarLogo(companyId: string, actor?: { userId: string }): Promise<boolean> {
    const quitar = async (db: TransaccionBD) =>
      (await db.legalConfig.updateMany({ where: { companyId, logo: { not: null } }, data: { logo: null, logoMime: null } })).count > 0;
    if (!actor) return quitar(prisma);
    return prisma.$transaction(async (tx) => {
      const habia = await quitar(tx);
      if (habia) {
        await registrarAuditoriaEnTransaccion(tx, {
          userId: actor.userId,
          companyId,
          action: 'DELETE_COMPANY_LOGO',
          resourceType: 'LEGAL_CONFIG',
          resourceId: companyId,
        });
      }
      return habia;
    });
  },
};
