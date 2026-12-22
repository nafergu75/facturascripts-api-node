/**
 * Modelo 390 (declaración-resumen anual del IVA) con el diseño de registro
 * OFICIAL que toca a cada ejercicio (DISENOS_390): vers. 1.02 para 2025
 * (dr390e2025.xlsx, src/domain/aeat/dr390-v102.json) y vers. 1.00 para 2026 y
 * siguientes (dr390e2026.xlsx, src/domain/aeat/dr390-2026.json).
 *
 * Fichero = cabecera <AUX> (328) + páginas seguidas, sin separadores, en el
 * orden del diseño (01000, 02000, 02B00, 03000, 04000, 06000 y 07000 si hace
 * falta) + cierre de 18 "</T3900EEEE0A0000>". Las páginas 05000 (régimen
 * simplificado) y 08000 (sectores diferenciados) no aplican a una S.L./S.A.
 * normal y no se generan.
 *
 * Las casillas de la pantalla salen de las mismas páginas que el fichero.
 * El de 2026 (Orden HAC/27/2026, carburantes) añade la marca de la posición
 * 133 de la página 1, la casilla [112] de la página 6 y el CNAE de 4 de la 7:
 * lo que no tiene casilla va por POS_390; lo demás, por casilla.
 */
import { cabeceraAux, cierreAux, programaAeat, type ProgramaAeat } from '../common/cabeceraAux';
import dr390v102 from '../../domain/aeat/dr390-v102.json';
import dr390e2026 from '../../domain/aeat/dr390-2026.json';
import { elegirDiseno, type TablaDisenos } from '../../domain/aeat/disenosPorEjercicio';
import type { DesgloseIva, VolumenOperaciones390 } from '../../domain/impuestos.model';
import { aCentimos, importeTexto, porcentajeEnteroSuperior } from '../../utils/money';
import { CampoOficial, exigirDiseno, PaginaOficial, RegistroAeat } from './diseno';
import { errorNifDeclarante, nifAeat, textoAeat } from '../common/normalizacion';

interface Diseno390 {
  version: string;
  ejercicio: number;
  revisar: string;
  orden: string[];
  cabecera: { hoja: string; campos: CampoOficial[] };
  paginas: Record<string, PaginaOficial>;
}
/** Diseño del ejercicio 2025 (vers. 1.02). Para elegir por ejercicio, diseno390De. */
export const DISENO_390 = dr390v102 as unknown as Diseno390;

export const DISENOS_390: TablaDisenos<Diseno390> = {
  modelo: '390',
  comprobadoEnSede: '20-12-2026',
  comprobadoHasta: 2026,
  versiones: [
    { desde: 2025, version: '1.02', fuente: 'dr390e2025.xlsx', diseno: DISENO_390 },
    { desde: 2026, version: '1.00', fuente: 'dr390e2026.xlsx', diseno: dr390e2026 as unknown as Diseno390 },
  ],
};

export const diseno390De = (ejercicio: number) => elegirDiseno(DISENOS_390, ejercicio);

/**
 * Posiciones de la página 1 y del segundo [84] de la página 6 (bloque 8), que
 * no se pueden buscar por casilla, según el diseño (clave: desde).
 */
interface Posiciones390 {
  p1: { carburantes: number | null; sustitutiva: number; justificante: number; actividad: number; clave: number; epigrafe: number; presenta347: number };
  p6: { c84Territorio: number };
}
const POS_390: Record<number, Posiciones390> = {
  2025: { p1: { carburantes: null, sustitutiva: 133, justificante: 135, actividad: 148, clave: 188, epigrafe: 191, presenta347: 430 }, p6: { c84Territorio: 140 } },
  2026: { p1: { carburantes: 133, sustitutiva: 134, justificante: 136, actividad: 149, clave: 189, epigrafe: 192, presenta347: 431 }, p6: { c84Territorio: 157 } },
};
const posiciones390 = (desde: number): Posiciones390 => {
  const p = POS_390[desde];
  if (!p) throw new Error(`Faltan las posiciones del 390 para el diseño de ${desde}.`);
  return p;
};

/**
 * Texto que impide el fichero porque la app no aplica la prorrata: el 390 lo
 * da siempre que hay exentas sin derecho a deducción, y el 303 (FIS-12) cuando
 * además la prorrata baja del 100 %. Mismo literal en los dos.
 */
export const AVISO_PRORRATA_NO_APLICADA =
  'Hay operaciones exentas sin derecho a deducción, así que habría que aplicar la prorrata. La app no la aplica (ni en los 303 ni en el 390): el IVA deducible de la página 3 va al 100 % y no casaría con la prorrata de la página 7. Revisa con tu asesor si esas operaciones cuentan para la prorrata y, si es así, presenta el 390 desde el formulario de la sede.';

export const TITULOS_390: Record<string, string> = {
  '01000': 'Página 1. Sujeto pasivo, devengo, datos estadísticos y representantes',
  '02000': 'Página 2. IVA devengado (régimen general)',
  '02B00': 'Página 2 bis. Recargo de equivalencia y total de cuotas devengadas',
  '03000': 'Página 3. IVA deducible (operaciones interiores, importaciones y adquisiciones intracomunitarias de bienes corrientes)',
  '04000': 'Página 4. IVA deducible (resto) y resultado del régimen general',
  '06000': 'Página 6. Resultado de la liquidación anual, tributación por territorio y volumen de operaciones',
  '07000': 'Página 7. Operaciones específicas y prorratas',
};

export interface Entrada390 {
  ejercicio: number;
  identificacion: {
    nif: string;
    razonSocial: string;
    /** Descripción de la actividad principal (40). */
    actividad?: string | null;
    /** Clave de actividad (3) y epígrafe IAE (4) de la actividad principal. */
    claveActividad?: string | null;
    epigrafeIae?: string | null;
    /** CNAE (para la prorrata de la página 7). */
    cnae?: string | null;
    /** Ha presentado el 347 del ejercicio. */
    presenta347?: boolean;
    criterioCaja?: boolean;
    redeme?: boolean;
  };
  /** IVA devengado de las ventas del régimen general, por tipo. */
  devengado: DesgloseIva[];
  /**
   * Adquisiciones intracomunitarias autoliquidadas: TODAS van al devengado,
   * también las de IVA no deducible (el IVA se devenga igual, art. 85 LIVA).
   */
  adquisicionesIntraBienes: DesgloseIva[];
  adquisicionesIntraServicios: DesgloseIva[];
  /**
   * Las que se deducen (sin las de IVA no deducible). Sin ellas, se deducen
   * todas las autoliquidadas.
   */
  deducibleIntraBienes?: DesgloseIva[];
  deducibleIntraServicios?: DesgloseIva[];
  /**
   * Modificación de bases y cuotas [29]/[30] (con signo): las rectificativas de
   * venta y el autodevengo de las compras intracomunitarias anuladas, que el
   * 303 declara en [14]/[15]. No van en las filas por tipo.
   */
  modificaciones?: { base: number; cuota: number };
  /**
   * Modificación de bases y cuotas por concurso de acreedores [31]/[32] (con
   * signo): las rectificativas de venta R2 (art. 80.Tres LIVA). En el 303 van
   * con las demas en [14]/[15]; aqui, aparte. Suman en [33]/[34].
   */
  modificacionesConcurso?: { base: number; cuota: number };
  /**
   * IVA devengado por inversión del sujeto pasivo [27]/[28]: todas las compras
   * con la marca, también las no deducibles ([12]/[13] del 303).
   */
  inversionSujetoPasivo?: { base: number; cuota: number };
  /** Rectificación de deducciones [639]/[62] (con signo): las compras deducibles anuladas, [40]/[41] del 303. */
  rectificacionDeducciones?: { base: number; cuota: number };
  /** IVA deducible de las compras interiores corrientes, por tipo. */
  deducibleInterior: DesgloseIva[];
  /** IVA deducible de las importaciones de bienes corrientes (DUA), por tipo. */
  importaciones?: DesgloseIva[];
  /** FIS-07: IVA deducible de las compras interiores de bienes de inversión (art. 108 LIVA), por tipo: [50]/[51]. */
  deducibleInteriorInversion?: DesgloseIva[];
  /** FIS-07: IVA deducible de las importaciones de bienes de inversión, por tipo: [54]/[55]. */
  importacionesInversion?: DesgloseIva[];
  /** FIS-07: IVA deducible de las adquisiciones intracomunitarias de bienes de inversión, por tipo: [58]/[59]. */
  deducibleIntraBienesInversion?: DesgloseIva[];
  /** Base de las compras con IVA no deducible ([232], página 7). */
  baseNoDeducible?: number;
  volumen: VolumenOperaciones390;
  /**
   * Resultado de cada 303 del año antes de compensar cuotas de periodos
   * anteriores ([69] + [78]), en orden: los cuatro trimestres o, si la empresa
   * lo presenta cada mes, los meses (puede haber trimestres y meses si cambió
   * de periodicidad).
   */
  resultadosTrimestrales: number[];
  /** Periodo de cada resultado ('1T', '05'...), para la pantalla; por defecto 1T a 4T. */
  periodosResultados?: string[];
  /** Declaración sustitutiva de la presentada (B4): justificante de la anterior. */
  sustitutiva?: { justificanteAnterior: string } | null;
  /** Cuotas a compensar que vienen del ejercicio anterior. */
  compensarEjercicioAnterior?: number;
  /** Qué se pidió en el último periodo si salió negativo. */
  ultimoPeriodo?: 'compensar' | 'devolver';
  /** Version y NIF de la entidad desarrolladora (cabecera <AUX>); por defecto, los de la app. */
  programa?: ProgramaAeat;
}

/** Marca de la página 1 (identificación), con su valor en el fichero y lo que significa. */
export interface MarcaPagina1_390 {
  pos: number;
  descripcion: string;
  valor: string;
  texto: string;
}

export interface PaginaGenerada {
  codigo: string;
  titulo: string;
  /** Casillas con importe distinto de cero (más las de resultado), con el valor que va al fichero. */
  casillas: Record<string, number | string>;
  linea: string;
}

export interface Declaracion390 {
  ejercicio: number;
  diseno: string;
  revisar: string;
  paginas: PaginaGenerada[];
  /** Todas las casillas numeradas que van al fichero: { '65': 1234.56 }. */
  casillas: Record<string, number | string>;
  liquidaciones: { casilla85: number; casilla95: number; casilla97: number; casilla98: number; casilla662: number; finales: number[]; periodos: string[] };
  paginasNoGeneradas: Array<{ codigo: string; motivo: string }>;
  /** Marcas de la página 1 (no son casillas numeradas): las enseña la pantalla. */
  marcasPagina1: MarcaPagina1_390[];
  advertencias: string[];
  errores: string[];
  fichero: string;
}

const cent = aCentimos;
const eur = (c: number) => c / 100;

/** Casillas de base y cuota de cada tipo de IVA por bloque. */
const DEVENGADO: Record<number, [string, string]> = { 4: ['01', '02'], 10: ['03', '04'], 21: ['05', '06'] };
const INTRA_BIENES_DEV: Record<number, [string, string]> = { 4: ['21', '22'], 10: ['23', '24'], 21: ['25', '26'] };
const INTRA_SERV_DEV: Record<number, [string, string]> = { 4: ['545', '546'], 10: ['547', '548'], 21: ['551', '552'] };
const DED_INTERIOR: Record<number, [string, string]> = { 2: ['695', '696'], 4: ['190', '191'], 5: ['724', '725'], 7.5: ['697', '698'], 10: ['603', '604'], 21: ['605', '606'] };
const DED_IMPORT: Record<number, [string, string]> = { 2: ['757', '758'], 4: ['202', '203'], 5: ['732', '733'], 7.5: ['759', '760'], 10: ['619', '620'], 21: ['621', '622'] };
const DED_INTRA_BIENES: Record<number, [string, string]> = { 2: ['765', '766'], 4: ['214', '215'], 5: ['736', '737'], 7.5: ['767', '768'], 10: ['627', '628'], 21: ['629', '630'] };
const DED_INTRA_SERV: Record<number, [string, string]> = { 4: ['587', '588'], 10: ['635', '636'], 21: ['637', '638'] };
// FIS-07: bienes de inversión (diseños dr390-2026 y v1.02, páginas 03000 y 04000).
const DED_INTERIOR_INV: Record<number, [string, string]> = { 2: ['749', '750'], 4: ['196', '197'], 5: ['728', '729'], 7.5: ['751', '752'], 10: ['611', '612'], 21: ['613', '614'] };
const DED_IMPORT_INV: Record<number, [string, string]> = { 2: ['761', '762'], 4: ['208', '209'], 5: ['734', '735'], 7.5: ['763', '764'], 10: ['623', '624'], 21: ['625', '626'] };
const DED_INTRA_BIENES_INV: Record<number, [string, string]> = { 2: ['769', '770'], 4: ['220', '221'], 5: ['738', '739'], 7.5: ['771', '772'], 10: ['631', '632'], 21: ['633', '634'] };

/**
 * Reparte las líneas por tipo en sus casillas y devuelve el total (céntimos).
 * Un tipo sin casilla en el diseño (p. ej. el 5 % en el devengado de 2025) es un error.
 */
function porTipos(r: RegistroAeat, filas: DesgloseIva[], mapa: Record<number, [string, string]>, bloque: string, errores: string[]) {
  let base = 0;
  let cuota = 0;
  for (const d of filas) {
    if (cent(d.base) === 0 && cent(d.cuota) === 0) continue;
    const c = mapa[d.tipo];
    if (!c) {
      if (d.tipo === 0 && cent(d.cuota) === 0) continue; // al 0 % no hay cuota que declarar
      errores.push(`${bloque}: hay operaciones al ${d.tipo} % (base ${importeTexto(d.base)}), que no tiene casilla en el 390 de este ejercicio.`);
      continue;
    }
    r.importe(c[0], d.base).importe(c[1], d.cuota);
    base += cent(d.base);
    cuota += cent(d.cuota);
  }
  return { base, cuota };
}

/**
 * Resultados de los 303 del año: [85] cuotas del ejercicio anterior aplicadas,
 * [95] total a ingresar, [97]/[98] último periodo a compensar o a devolver y
 * [662] cuotas a compensar generadas en el año que siguen pendientes. Las
 * cuotas a compensar se aplican de la más antigua a la más nueva.
 */
export function liquidaciones390(resultados: number[], compensarAnterior = 0, ultimo: 'compensar' | 'devolver' = 'compensar') {
  let previo = cent(Math.abs(compensarAnterior));
  const pendientes: number[] = [];
  let aplicadoAnterior = 0;
  let aIngresar = 0;
  const finales: number[] = [];
  resultados.forEach((valor, t) => {
    const r = cent(valor);
    if (r > 0) {
      const deAnterior = Math.min(r, previo);
      previo -= deAnterior;
      aplicadoAnterior += deAnterior;
      let resto = r - deAnterior;
      while (resto > 0 && pendientes.length) {
        const x = Math.min(resto, pendientes[0]);
        pendientes[0] -= x;
        resto -= x;
        if (!pendientes[0]) pendientes.shift();
      }
      aIngresar += resto;
      finales.push(resto);
    } else {
      finales.push(r);
      if (r < 0 && t < resultados.length - 1) pendientes.push(-r);
    }
  });
  const last = finales[finales.length - 1] < 0 ? -finales[finales.length - 1] : 0;
  return {
    casilla85: eur(aplicadoAnterior),
    casilla95: eur(aIngresar),
    casilla97: ultimo === 'compensar' ? eur(last) : 0,
    casilla98: ultimo === 'devolver' ? eur(last) : 0,
    casilla662: eur(pendientes.reduce((a, b) => a + b, 0)),
    finales: finales.map(eur),
  };
}

/**
 * Marcas de la página 1 que pone la app, leídas de la línea ya compuesta (lo
 * que lleva el fichero) con su significado según el diseño: "1" sí, "2" no y
 * "0" no o en blanco según el campo.
 */
function marcasDe(P: Posiciones390['p1']): Array<{ pos: number; descripcion: string; cero: string }> {
  return [
    { pos: 109, descripcion: 'Inscrito en el registro de devolución mensual (REDEME)', cero: 'No' },
    { pos: 110, descripcion: 'Régimen especial del grupo de entidades', cero: 'No' },
    { pos: 130, descripcion: 'Declarado en concurso de acreedores en el ejercicio', cero: 'En blanco' },
    { pos: 131, descripcion: 'Régimen especial del criterio de caja', cero: 'En blanco' },
    { pos: 132, descripcion: 'Destinatario de operaciones del régimen especial del criterio de caja', cero: 'En blanco' },
    ...(P.carburantes !== null ? [{ pos: P.carburantes, descripcion: 'Con derecho a deducir el pago a cuenta de carburantes', cero: 'No' }] : []),
    { pos: P.sustitutiva, descripcion: 'Declaración sustitutiva', cero: 'No' },
    { pos: P.presenta347, descripcion: 'Ha presentado la declaración anual de operaciones con terceras personas (347)', cero: 'No' },
  ];
}

export function marcasPagina1_390(linea: string, ejercicio: number): MarcaPagina1_390[] {
  return marcasDe(posiciones390(diseno390De(ejercicio).desde).p1).map(({ pos, descripcion, cero }) => {
    const valor = linea.charAt(pos - 1);
    return { pos, descripcion, valor, texto: valor === '1' ? 'Sí' : valor === '2' ? 'No' : cero };
  });
}

export function construirModelo390(e: Entrada390): Declaracion390 {
  const errores: string[] = [];
  const advertencias: string[] = [];
  const el = diseno390De(e.ejercicio);
  const D = el.diseno;
  const P = posiciones390(el.desde);
  const pag = (c: string) => new RegistroAeat(D.paginas[c], `390 ${c}`);
  const id = e.identificacion;
  const nif = nifAeat(id.nif);
  const errorNif = errorNifDeclarante(id.nif);
  if (errorNif) errores.push(errorNif);
  if (!textoAeat(id.razonSocial)) errores.push('Falta la razón social de la empresa. Rellénala en Registro Mercantil > Datos para la memoria.');
  if (e.sustitutiva && !/^[0-9A-Z]{13}$/.test(e.sustitutiva.justificanteAnterior)) errores.push('La sustitutiva necesita el número de justificante de la declaración anterior (13 caracteres).');
  if (el.bloqueo) errores.push(el.bloqueo);
  else if (el.aviso) advertencias.push(el.aviso);

  // --- Página 01000: identificación ---
  const p1 = pag('01000');
  p1.texto(14, nif, false)
    .texto(23, id.razonSocial)
    .entero(103, e.ejercicio)
    .crudo(109, id.redeme ? '1' : '0') // registro de devolución mensual
    .crudo(110, '0') // régimen especial del grupo de entidades
    .crudo(118, '0')
    .crudo(119, '0')
    .crudo(120, '0') // art. 163 sexies: "0" (blanco) sin grupo
    .crudo(130, '2') // concurso de acreedores: No
    .crudo(131, id.criterioCaja ? '1' : '2')
    .crudo(132, '2') // destinatario del criterio de caja: No (no se registra)
    .crudo(P.p1.sustitutiva, e.sustitutiva ? '1' : '0') // sustitutiva
    .texto(P.p1.justificante, e.sustitutiva?.justificanteAnterior ?? '', false)
    .texto(P.p1.actividad, id.actividad ?? '')
    .texto(P.p1.clave, id.claveActividad ?? '')
    .texto(P.p1.epigrafe, id.epigrafeIae ?? '')
    .crudo(P.p1.presenta347, id.presenta347 ? '1' : '0');
  // Desde 2026: derecho a deducir el pago a cuenta de carburantes ([112] a cero): "2" No.
  if (P.p1.carburantes !== null) p1.crudo(P.p1.carburantes, '2');
  if (!id.actividad) advertencias.push('Falta la actividad principal (página 1, apartado 3): complétala en la sede.');
  if (!id.claveActividad || !id.epigrafeIae) {
    advertencias.push(
      'Falta la clave de actividad o el epígrafe del IAE de la actividad principal (página 1 del 390). Rellénalos en Más > Datos de la empresa, apartado Identificación, o complétalos en la sede después de importar el fichero.',
    );
  }

  // --- Página 02000: IVA devengado ---
  const p2 = pag('02000');
  const rg = porTipos(p2, e.devengado, DEVENGADO, 'IVA devengado', errores);
  const ib = porTipos(p2, e.adquisicionesIntraBienes, INTRA_BIENES_DEV, 'Adquisiciones intracomunitarias de bienes', errores);
  const is = porTipos(p2, e.adquisicionesIntraServicios, INTRA_SERV_DEV, 'Adquisiciones intracomunitarias de servicios', errores);
  // [27]/[28]: IVA devengado por inversión del sujeto pasivo.
  const isp = { base: cent(e.inversionSujetoPasivo?.base ?? 0), cuota: cent(e.inversionSujetoPasivo?.cuota ?? 0) };
  if (isp.base !== 0 || isp.cuota !== 0) p2.importe('27', eur(isp.base)).importe('28', eur(isp.cuota));
  // [29]/[30]: modificación de bases y cuotas (campos N, con signo).
  const mod = { base: cent(e.modificaciones?.base ?? 0), cuota: cent(e.modificaciones?.cuota ?? 0) };
  if (mod.base !== 0 || mod.cuota !== 0) p2.importe('29', eur(mod.base)).importe('30', eur(mod.cuota));
  // [31]/[32]: modificación de bases y cuotas por concurso de acreedores (R2), tambien con signo.
  const conc = { base: cent(e.modificacionesConcurso?.base ?? 0), cuota: cent(e.modificacionesConcurso?.cuota ?? 0) };
  if (conc.base !== 0 || conc.cuota !== 0) p2.importe('31', eur(conc.base)).importe('32', eur(conc.cuota));
  // El diseño no trae la formula del total: [33]/[34] suman todas las bases y cuotas de la pagina, tambien [31]/[32].
  const base33 = rg.base + ib.base + is.base + isp.base + mod.base + conc.base;
  const cuota34 = rg.cuota + ib.cuota + is.cuota + isp.cuota + mod.cuota + conc.cuota;
  p2.importe('33', eur(base33)).importe('34', eur(cuota34));

  // --- Página 02B00: recargo de equivalencia (no aplica) y [47] ---
  const p2b = pag('02B00');
  p2b.importe('47', eur(cuota34));

  // --- Página 03000: deducible interior corriente e intracomunitario de bienes corrientes ---
  const p3 = pag('03000');
  const di = porTipos(p3, e.deducibleInterior, DED_INTERIOR, 'IVA deducible en operaciones interiores', errores);
  p3.importe('48', eur(di.base)).importe('49', eur(di.cuota));
  // FIS-07: [50]/[51], [54]/[55] y [58]/[59] solo si no son cero (el campo vacío ya va a ceros en el fichero).
  const totalSiNoCero = (r: RegistroAeat, t: { base: number; cuota: number }, cb: string, cc: string) => {
    if (t.base !== 0 || t.cuota !== 0) r.importe(cb, eur(t.base)).importe(cc, eur(t.cuota));
  };
  const dinv = porTipos(p3, e.deducibleInteriorInversion ?? [], DED_INTERIOR_INV, 'IVA deducible en bienes de inversión (operaciones interiores)', errores);
  totalSiNoCero(p3, dinv, '50', '51');
  const dimp = porTipos(p3, e.importaciones ?? [], DED_IMPORT, 'IVA deducible en importaciones de bienes corrientes', errores);
  p3.importe('52', eur(dimp.base)).importe('53', eur(dimp.cuota));
  const dimpi = porTipos(p3, e.importacionesInversion ?? [], DED_IMPORT_INV, 'IVA deducible en importaciones de bienes de inversión', errores);
  totalSiNoCero(p3, dimpi, '54', '55');
  const dib = porTipos(p3, e.deducibleIntraBienes ?? e.adquisicionesIntraBienes, DED_INTRA_BIENES, 'IVA deducible en adquisiciones intracomunitarias de bienes', errores);
  p3.importe('56', eur(dib.base)).importe('57', eur(dib.cuota));

  // --- Página 04000: intracomunitario de servicios, suma de deducciones y resultado ---
  const p4 = pag('04000');
  const dibi = porTipos(p4, e.deducibleIntraBienesInversion ?? [], DED_INTRA_BIENES_INV, 'IVA deducible en adquisiciones intracomunitarias de bienes de inversión', errores);
  totalSiNoCero(p4, dibi, '58', '59');
  const dis = porTipos(p4, e.deducibleIntraServicios ?? e.adquisicionesIntraServicios, DED_INTRA_SERV, 'IVA deducible en adquisiciones intracomunitarias de servicios', errores);
  p4.importe('597', eur(dis.base)).importe('598', eur(dis.cuota));
  // [639]/[62]: rectificación de deducciones (campos N, con signo).
  const rd = { base: cent(e.rectificacionDeducciones?.base ?? 0), cuota: cent(e.rectificacionDeducciones?.cuota ?? 0) };
  if (rd.base !== 0 || rd.cuota !== 0) p4.importe('639', eur(rd.base)).importe('62', eur(rd.cuota));
  // [64] = [49]+[51]+[53]+[55]+[57]+[59]+[598]+[62] (el resto de sumandos va a cero).
  const c64 = di.cuota + dinv.cuota + dimp.cuota + dimpi.cuota + dib.cuota + dibi.cuota + dis.cuota + rd.cuota;
  const c65 = cuota34 - c64; // [47] - [64]
  p4.importe('64', eur(c64)).importe('65', eur(c65));

  // --- Página 06000: resultado anual, territorio y volumen ---
  const liq = liquidaciones390(e.resultadosTrimestrales, e.compensarEjercicioAnterior ?? 0, e.ultimoPeriodo ?? 'compensar');
  const c85 = cent(liq.casilla85);
  const c86 = c65 - c85; // [84] - [659] - [85]
  const p6 = pag('06000');
  // Por casilla: el buscador da la primera, la del bloque 7. El [84] del bloque 8
  // repite casilla y va por posición. [112] (desde 2026) queda a cero.
  p6.importe('84', eur(c65)) // [84] = [65] (sin regularización del art. 80.Cinco.5ª)
    .importe('85', eur(c85))
    .importe('86', eur(c86))
    .entero('87', 10000) // [87] territorio común: 100,00 %
    .importe(P.p6.c84Territorio, eur(c65)) // [84] atribuible
    .importe('92', eur(c65)) // [92] = [84] x 100 %
    .importe('93', eur(c85))
    .importe('94', eur(c86)) // [94] = [92] - [659] - [93]
    .importe('95', liq.casilla95)
    .importe('97', liq.casilla97)
    .importe('98', liq.casilla98)
    .importe('662', liq.casilla662);
  const v = e.volumen;
  const c108 = cent(v.regimenGeneral) + cent(v.intracomunitarias) + cent(v.exportacionesYExentasConDeduccion) + cent(v.exentasSinDeduccion) + cent(v.noSujetas) + cent(v.isp);
  p6.importe('99', v.regimenGeneral)
    .importe('103', v.intracomunitarias)
    .importe('104', v.exportacionesYExentasConDeduccion)
    .importe('105', v.exentasSinDeduccion)
    .importe('110', v.noSujetas)
    .importe('125', v.isp)
    .importe('108', eur(c108));

  // Comprobación de la AEAT: el resultado anual tiene que cuadrar con los 303.
  const cuadre = cent(liq.casilla95) - cent(liq.casilla97) - cent(liq.casilla98) - cent(liq.casilla662);
  if (cuadre !== c86) {
    advertencias.push(
      `El resultado de la liquidación [86] (${importeTexto(eur(c86))}) no cuadra con los 303 del año (a ingresar ${importeTexto(liq.casilla95)}, a compensar o devolver ${importeTexto(liq.casilla97 + liq.casilla98 + liq.casilla662)}). Revisa los 303 presentados.`,
    );
  }
  if (liq.casilla98) advertencias.push('El último periodo sale a devolver: comprueba que en el 303 del 4T pediste la devolución.');

  // --- Página 07000: solo si hay IVA no deducible o exentas sin derecho a deducción ---
  const paginas: Array<[string, RegistroAeat]> = [
    ['01000', p1],
    ['02000', p2],
    ['02B00', p2b],
    ['03000', p3],
    ['04000', p4],
    ['06000', p6],
  ];
  const noDeducible = cent(e.baseNoDeducible ?? 0);
  const c105 = cent(v.exentasSinDeduccion);
  if (noDeducible !== 0 || c105 !== 0) {
    const p7 = pag('07000');
    p7.importe('232', eur(noDeducible));
    if (c105 !== 0) {
      const total = c108;
      const conDerecho = c108 - c105;
      const cnae = p7.campo('114'); // 3 en 2025, 4 desde 2026
      p7.texto(200, id.actividad ?? '')
        .texto('114', String(id.cnae ?? '').replace(/\D/g, '').slice(0, cnae.len))
        .importe('115', eur(total))
        .importe('116', eur(conDerecho))
        .texto('117', 'G') // [117] tipo de prorrata (así sale también en la pantalla)
        .entero('118', porcentajeEnteroSuperior(conDerecho, total) * 100);
      // La página 3 deduce el IVA al 100 %, como los 303 (la app no aplica la
      // prorrata en los 303 ni en los asientos): con prorrata no casaría con la
      // página 7, así que no se da el fichero.
      errores.push(AVISO_PRORRATA_NO_APLICADA);
    }
    paginas.push(['07000', p7]);
  }

  const generadas: PaginaGenerada[] = paginas.map(([codigo, r]) => {
    const linea = r.toString();
    exigirDiseno(D.paginas[codigo], linea);
    return { codigo, titulo: TITULOS_390[codigo], casillas: r.casillas(), linea };
  });
  const casillas = Object.assign({}, ...generadas.map((p) => p.casillas)) as Record<string, number | string>;

  // --- Cabecera <AUX> y cierre (comunes: aeat/common/cabeceraAux) ---
  const cabecera = cabeceraAux('390', e.ejercicio, '0A', e.programa ?? programaAeat());
  const cierre = cierreAux('390', e.ejercicio, '0A');

  return {
    ejercicio: e.ejercicio,
    diseno: el.version,
    revisar: D.revisar,
    paginas: generadas,
    casillas,
    liquidaciones: { ...liq, periodos: e.periodosResultados ?? e.resultadosTrimestrales.map((_, i) => `${i + 1}T`) },
    paginasNoGeneradas: [
      { codigo: '05000', motivo: 'Régimen simplificado y de la agricultura: una S.L. o S.A. no tributa en módulos.' },
      { codigo: '08000', motivo: 'Regímenes de deducción diferenciados (art. 101 LIVA): no se aplican.' },
      ...(paginas.some(([c]) => c === '07000') ? [] : [{ codigo: '07000', motivo: 'Sin IVA no deducible ni operaciones exentas sin derecho a deducción.' }]),
    ],
    marcasPagina1: marcasPagina1_390(p1.toString(), e.ejercicio),
    advertencias,
    errores,
    fichero: cabecera + generadas.map((p) => p.linea).join('') + cierre,
  };
}
