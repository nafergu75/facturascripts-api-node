/**
 * Borradores de los modelos 347, 390 y 200 con el diseño OFICIAL de la AEAT
 * (src/aeat/oficial). Una sola fuente para la pantalla y para el fichero: el
 * borrador (casillas, registros y avisos) y la descarga salen del mismo cálculo,
 * hecho al momento con las facturas y la contabilidad de la empresa. Si la
 * declaración está presentada (y no se prepara otra), los dos salen de la
 * instantánea guardada al presentarla (B4). Nada de aquí escribe (B6).
 */
import { prisma } from '../config/database';
import { badRequest } from '../utils/http-errors';
import { aCentimos, importeTexto } from '../utils/money';
import type { DatosModelo347, DesgloseIva, FacturaFiscal } from '../domain/impuestos.model';
import { construirModelo347, declarados347Desde, type Declaracion347 } from '../aeat/oficial/modelo347';
import { construirModelo390, type Declaracion390, type Entrada390 } from '../aeat/oficial/modelo390';
import { construirModelo200, type Declaracion200 } from '../aeat/oficial/modelo200';
import {
  agregar303,
  agregar347,
  avisosMetalicoPartidas,
  agregar390,
  agruparPorTipoIva,
  avisoIntraSinCuota,
  avisoFueraUeSinCuota,
  AVISO_390_RECUPERADAS_ISO2,
  cuotaAutoliquidadaCentimos,
  devengaIva,
  exigirModelosAeat,
  esEmpresaEspanolaFiscal,
  MENSAJE_SIN_MODELOS,
  obtenerFacturasFiscales,
  soloParteDeducibleAutoliquidada,
  tipoAutoliquidado,
} from './impuestosCalculo.service';
import { porcentajeDeducibleConIvaDe, repartoDeduccionParcial } from '../domain/iva-deducible.model';
import { calcularEstadosFinancieros } from './impuestoSociedadesCalculo.service';
import { listarCuentasBancarias } from './bancos.service';
import { periodoFiscal } from './nominas/fiscal';
import { hoyEspana } from '../utils/fechas';
import { claveDeclarado347 } from '../aeat/oficial/modelo347';
import { AVISO_SIN_NUMERO, contactoEmpresa, declaracionInformativa, erroresContacto, exigirNumero, registrosElegidos } from './borradoresAeat/comun';
import { avisoCongelada, contextoDeclaracion, datosDe, filaPresentada } from './declaracionesAeat/declaraciones.service';
import { casillasOficiales303De } from './modelo303.service';
import type { DatosModelo303 } from '../domain/impuestos.model';

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

/**
 * El modelo existe en el Prisma (los tests con la BD simulada no siempre lo
 * tienen; la misma idea que tablaLista en impuestosModulo). Un fallo al leer
 * no se traga: sube al middleware (CAL-05).
 */
const tablaLista = (nombre: string, metodo = 'findUnique') =>
  typeof (prisma as unknown as Record<string, Record<string, unknown> | undefined>)[nombre]?.[metodo] === 'function';

/** Datos de la sociedad que guarda la app (Registro Mercantil > Datos para la memoria). */
async function datosSociedad(companyId: string) {
  const legal = tablaLista('legalConfig') ? await prisma.legalConfig.findUnique({ where: { companyId } }) : null;
  return {
    nif: legal?.nif ?? '',
    razonSocial: legal?.denominacion ?? '',
    telefono: legal?.telefono ?? null,
    email: legal?.email ?? null,
    actividad: legal?.actividad ?? null,
    cnae: legal?.cnae ?? null,
    claveActividad: legal?.claveActividad ?? null,
    epigrafeIae: legal?.epigrafeIae ?? null,
    fechaConstitucion: legal?.fechaConstitucion ?? null,
    ejercicioInicio: legal?.ejercicioInicio ?? '01-01',
    ejercicioFin: legal?.ejercicioFin ?? '12-31',
  };
}

// ---------------------------------------------------------------------------
// 347
// ---------------------------------------------------------------------------

/** Borrador del 347 con lo que lo identifica en el historial (B4) y todos sus registros. */
export type Borrador347 = Declaracion347 & {
  datos: DatosModelo347;
  /** Número identificativo (B5); null hasta que se descarga o se presenta. */
  numeroDeclaracion: string | null;
  /** Todos los declarados del año con su clave (para elegir los de una complementaria). */
  registrosDeclaracion: Array<{ clave: string; nombre: string; importe: number }>;
  /** Presentado: lo que se enseña es la instantánea. */
  congelada?: boolean;
};

/**
 * Borrador del 347. Contacto y teléfono, de Datos de la empresa (B3);
 * tipo, anterior, número y registros elegidos, del historial (B4 y B5).
 */
export async function borrador347(companyId: string, ejercicio: number, opts: { calcular?: boolean } = {}): Promise<Borrador347> {
  await exigirModelosAeat(companyId, `${ejercicio}-01-01`, `${ejercicio}-12-31`);
  const [facturas, soc, contacto, decl, metalicoPartidas] = await Promise.all([
    obtenerFacturasFiscales(companyId, `${ejercicio}-01-01`, `${ejercicio}-12-31`),
    datosSociedad(companyId),
    contactoEmpresa(companyId),
    declaracionInformativa(companyId, '347', ejercicio, '0A'),
    avisosMetalicoPartidas(companyId, ejercicio),
  ]);
  // Presentado: la pantalla es la que se guardó al presentarlo.
  // `calcular`: lo de hoy aunque este presentado (para proponer los registros de una complementaria).
  const congelado = decl.ctx.congelada && !opts.calcular ? (datosDe(decl.ctx.ultimaPresentada).pantalla as Borrador347 | null) : null;
  if (congelado) return { ...congelado, congelada: true, advertencias: [avisoCongelada(decl.ctx.ultimaPresentada!), ...(congelado.advertencias ?? [])] };
  const datos = agregar347(facturas, ejercicio);
  const todos = declarados347Desde(datos);
  const elegidos = registrosElegidos(todos, claveDeclarado347, decl.incluye);
  const d = construirModelo347(
    ejercicio,
    {
      nif: soc.nif,
      razonSocial: soc.razonSocial,
      telefono: contacto.telefono,
      contacto: contacto.personaContacto,
      complementaria: decl.tipoDeclaracion ? { tipo: decl.tipoDeclaracion, numeroAnterior: decl.declaracionAnterior ?? '' } : null,
      numeroIdentificativo: decl.numeroDeclaracion ?? undefined,
    },
    elegidos,
  );
  const advertencias = [...(datos.advertencias ?? []), ...metalicoPartidas, ...d.advertencias];
  if (!decl.numeroDeclaracion) advertencias.push(AVISO_SIN_NUMERO);
  const errores = [...d.errores];
  if (decl.seleccion && !elegidos.length) errores.push('La complementaria no lleva ningún declarado: marca los que se quedaron fuera de la declaración anterior.');
  return {
    ...d,
    advertencias,
    errores,
    datos,
    numeroDeclaracion: decl.numeroDeclaracion,
    registrosDeclaracion: todos.map((x) => ({ clave: claveDeclarado347(x), nombre: x.nombre, importe: x.importeAnual })),
  };
}

export async function fichero347(companyId: string, ejercicio: number) {
  const b = await borrador347(companyId, ejercicio);
  if (b.congelada) return { nombre: `347_${ejercicio}.txt`, contenido: await ficheroCongelado(companyId, '347', ejercicio, '0A'), advertencias: b.advertencias, numeroIdentificativo: b.declarante.numeroIdentificativo };
  if (b.errores.length) throw badRequest(`No se puede generar el fichero del 347: ${b.errores.join(' ')}`, { errores: b.errores });
  exigirNumero(b.numeroDeclaracion, '347');
  return { nombre: `347_${ejercicio}.txt`, contenido: b.fichero, advertencias: b.advertencias, numeroIdentificativo: b.declarante.numeroIdentificativo };
}

/** Fichero guardado al presentar (el que se descarga mientras la declaración está congelada). */
async function ficheroCongelado(companyId: string, codigo: string, ejercicio: number, periodo: string): Promise<string> {
  const ctx = await contextoDeclaracion(companyId, codigo, ejercicio, periodo);
  const f = datosDe(ctx.ultimaPresentada).fichero;
  if (!f) throw badRequest(`El ${codigo} está presentado pero no se guardó su fichero: descárgalo de la sede.`);
  return f;
}

// ---------------------------------------------------------------------------
// 390
// ---------------------------------------------------------------------------

/**
 * Adquisiciones intracomunitarias autoliquidadas por tipo, con la misma regla
 * que el 303 (cuotaAutoliquidadaCentimos: la cuota de la factura o, si no la
 * trae, al tipo de la linea o al 21 %). Así el 390 cuadra con los cuatro 303.
 */
function autoliquidadas(compras: FacturaFiscal[], opciones: { yaAutoliquidada?: boolean } = {}): DesgloseIva[] {
  const mapa = new Map<number, { base: number; cuota: number }>();
  for (const f of compras) {
    for (const l of f.lineas) {
      const tipo = tipoAutoliquidado(l);
      const a = mapa.get(tipo) ?? { base: 0, cuota: 0 };
      a.base += aCentimos(l.base);
      // yaAutoliquidada: lineas de soloParteDeducibleAutoliquidada, con la cuota deducible ya
      // autoliquidada y escalada; recalcularla daria la cuota entera si se redondeo a 0 (rev:FIS-04).
      a.cuota += opciones.yaAutoliquidada ? aCentimos(l.cuota) : cuotaAutoliquidadaCentimos(l);
      mapa.set(tipo, a);
    }
  }
  return [...mapa.entries()].map(([tipo, a]) => ({ tipo, base: a.base / 100, cuota: a.cuota / 100 }));
}

/** Base y cuota sumadas (céntimos a euros), con la cuota de cada línea que da `cuota`. */
function totalLineas(facturas: FacturaFiscal[], cuota: (f: FacturaFiscal, l: FacturaFiscal['lineas'][number]) => number): { base: number; cuota: number } {
  let b = 0;
  let c = 0;
  for (const f of facturas) {
    for (const l of f.lineas) {
      b += aCentimos(l.base);
      c += cuota(f, l);
    }
  }
  return { base: b / 100, cuota: c / 100 };
}

function porTipo(facturas: FacturaFiscal[]): DesgloseIva[] {
  const mapa = new Map<number, { base: number; cuota: number }>();
  for (const f of facturas) {
    for (const l of f.lineas) {
      const a = mapa.get(l.tipoIva) ?? { base: 0, cuota: 0 };
      a.base += aCentimos(l.base);
      a.cuota += aCentimos(l.cuota);
      mapa.set(l.tipoIva, a);
    }
  }
  return [...mapa.entries()].map(([tipo, a]) => ({ tipo, base: a.base / 100, cuota: a.cuota / 100 }));
}

/**
 * Entrada del 390 a partir de las facturas fiscales del año (logica pura).
 * Devengado: las ventas del regimen general (como el 303). Deducible: las
 * compras interiores deducibles. Las adquisiciones intracomunitarias se
 * autoliquidan (devengado y deducible por el mismo importe: no cambian el
 * resultado). Los resultados trimestrales son los del 303 de cada trimestre.
 */
export function entrada390Desde(
  facturas: FacturaFiscal[],
  ejercicio: number,
  identificacion: Entrada390['identificacion'],
  extra: Pick<Entrada390, 'compensarEjercicioAnterior' | 'ultimoPeriodo' | 'programa'> & {
    /** Resultados de los 303 del año (los presentados, si los hay); sin ellos, los cuatro trimestres calculados con las facturas. */
    resultados303?: Resultados303;
  } = {},
): { entrada: Entrada390; advertencias: string[] } {
  const { resultados303, ...resto } = extra;
  const datos = agregar390(facturas, ejercicio);
  // Como el 303: una compra rectificativa ERROR_IVA que reduce cuenta en el año de su original (fechaIva).
  const delAno = facturas.filter((f) => (f.fechaIva ?? f.fecha).startsWith(String(ejercicio)));
  // Rectificativas: como en el 303, no van en las filas por tipo. Las de venta
  // (y el autodevengo de las compras intracomunitarias anuladas) van a
  // «Modificación de bases y cuotas» [29]/[30], como [14]/[15] del 303; las
  // compras deducibles anuladas, a «Rectificación de deducciones» [639]/[62],
  // como [40]/[41] del 303.
  // Las del concurso del cliente (R2) van aparte, a [31]/[32].
  const ventasRectificativas = delAno.filter((f) => devengaIva(f) && f.rectificativa && !f.concurso);
  const ventasConcurso = delAno.filter((f) => devengaIva(f) && f.rectificativa && f.concurso);
  const todasCompras = delAno.filter((f) => f.tipo === 'compra');
  const comprasRectificativas = todasCompras.filter((f) => f.rectificativa);
  const compras = todasCompras.filter((f) => !f.rectificativa);
  // FIS-04: la base y la cuota deducibles de cada linea (las intracomunitarias, con la cuota autoliquidada ya escalada);
  // la base de la parte no deducible va en la [232] (noDeducible, mas abajo).
  const deducibles = soloParteDeducibleAutoliquidada(compras);
  const cuotaCompra = (f: FacturaFiscal, l: FacturaFiscal['lineas'][number]) => (f.operacion === 'intracomunitaria' ? cuotaAutoliquidadaCentimos(l) : aCentimos(l.cuota));
  const modVentas = totalLineas(ventasRectificativas, (_f, l) => aCentimos(l.cuota));
  // Con las de inversion del sujeto pasivo (su cuota ya es la autoliquidada), como [14]/[15] del 303.
  const modIntra = totalLineas(comprasRectificativas.filter((f) => f.operacion === 'intracomunitaria' || f.isp), cuotaCompra);
  const modificaciones = { base: (aCentimos(modVentas.base) + aCentimos(modIntra.base)) / 100, cuota: (aCentimos(modVentas.cuota) + aCentimos(modIntra.cuota)) / 100 };
  const modificacionesConcurso = totalLineas(ventasConcurso, (_f, l) => aCentimos(l.cuota));
  // Sus lineas ya traen la cuota deducible (la intracomunitaria, autoliquidada y escalada): se lee tal cual.
  const rectificacionDeducciones = totalLineas(soloParteDeducibleAutoliquidada(comprasRectificativas), (_f, l) => aCentimos(l.cuota));
  // Autoliquidadas: todas al devengado (también las de IVA no deducible, como en
  // el 303 [10]/[11]); al deducible, solo las deducibles.
  const intraTodas = compras.filter((f) => f.operacion === 'intracomunitaria');
  const ispTodas = compras.filter((f) => f.isp);
  const intra = deducibles.filter((f) => f.operacion === 'intracomunitaria');
  const esServicio = (f: FacturaFiscal) => !!f.tipoGasto && f.tipoGasto !== 'COMPRA';
  // [232]: la base de la parte no deducible por los arts. 95 y 96 LIVA (la de las lineas menos su parte
  // deducible, que va en las casillas de deduccion; con deducible:false, toda). Manual de IVA 2026 de la AEAT.
  // Una linea sin IVA que no se autoliquida no cuenta aunque traiga % (rev:FIS-04).
  const noDeducible = compras.reduce(
    (a, f) => a + f.lineas.reduce((x, l) => x + repartoDeduccionParcial(aCentimos(l.base), aCentimos(l.cuota), porcentajeDeducibleConIvaDe(f, l)).baseNoDeducibleCentimos, 0),
    0,
  );
  const periodos = resultados303?.periodos ?? ['1T', '2T', '3T', '4T'];
  const resultados = resultados303?.resultados ?? periodos.map((p) => agregar303(facturas, periodoFiscal(ejercicio, p)).resultado);
  const advertencias = [...(datos.advertencias ?? []), ...(resultados303?.avisos ?? [])];
  // Mismo aviso que el 303 cuando una compra intracomunitaria no trae la cuota en la factura.
  const intraSinCuota = [...intraTodas, ...comprasRectificativas.filter((f) => f.operacion === 'intracomunitaria')]
    .flatMap((f) => f.lineas)
    .filter((l) => aCentimos(l.cuota) === 0 && !l.tipoAutoliquidacion)
    .reduce((a, l) => a + aCentimos(l.base), 0);
  if (intraSinCuota !== 0) advertencias.push(avisoIntraSinCuota(intraSinCuota));
  // Como [32]-[35] del 303: el filtro de las lineas con cuota mira la cuota de la factura, ANTES de
  // escalarla (un DUA con % bajo cuya parte deducible se redondea a 0 sigue con su base).
  const importaciones = soloParteDeducibleAutoliquidada(
    compras
      .filter((f) => f.operacion === 'exportacion' && !f.isp)
      .map((f) => ({ ...f, lineas: f.lineas.filter((l) => aCentimos(l.cuota) !== 0) })),
  );
  // Mismo aviso que el 303: compras de fuera de la UE sin cuota ni inversion del sujeto pasivo.
  const fueraUeSinCuota = compras
    .filter((f) => f.operacion === 'exportacion' && !f.isp)
    .flatMap((f) => f.lineas)
    .filter((l) => aCentimos(l.cuota) === 0)
    .reduce((a, l) => a + aCentimos(l.base), 0);
  if (fueraUeSinCuota > 0) advertencias.push(avisoFueraUeSinCuota(fueraUeSinCuota));
  // FIS-07: las lineas de bienes de inversion (marca `inversion`, art. 108 LIVA) van a sus casillas
  // propias ([50]/[51], [54]/[55] y [58]/[59]); el resto, a las de bienes corrientes. Sobre la parte
  // deducible ya escalada (FIS-04) y la lista de importaciones de VFIS-N1 (un DUA no lleva la marca).
  const conLineas = (fs: FacturaFiscal[], p: (l: FacturaFiscal['lineas'][number]) => boolean) =>
    fs.map((f) => ({ ...f, lineas: f.lineas.filter(p) })).filter((f) => f.lineas.length);
  const inv = (l: FacturaFiscal['lineas'][number]) => !!l.inversion;
  const corr = (l: FacturaFiscal['lineas'][number]) => !l.inversion;
  const intraBienes = intra.filter((f) => !esServicio(f));
  const interiores = deducibles.filter((f) => f.operacion === 'interior' || f.isp);
  const deducibleInteriorInversion = porTipo(conLineas(interiores, inv));
  const importacionesInversion = porTipo(conLineas(importaciones, inv));
  const deducibleIntraBienesInversion = autoliquidadas(conLineas(intraBienes, inv), { yaAutoliquidada: true });
  // FIS-05: compras a fichas de la UE en ISO-2 que los 303 presentados de este año no llevan.
  if (todasCompras.some((f) => f.recuperadaIso2)) advertencias.push(AVISO_390_RECUPERADAS_ISO2);
  return {
    entrada: {
      ejercicio,
      identificacion,
      devengado: agruparPorTipoIva(delAno.filter((f) => devengaIva(f) && !f.rectificativa)),
      ...(aCentimos(modificaciones.base) !== 0 || aCentimos(modificaciones.cuota) !== 0 ? { modificaciones } : {}),
      ...(aCentimos(modificacionesConcurso.base) !== 0 || aCentimos(modificacionesConcurso.cuota) !== 0 ? { modificacionesConcurso } : {}),
      ...(aCentimos(rectificacionDeducciones.base) !== 0 || aCentimos(rectificacionDeducciones.cuota) !== 0 ? { rectificacionDeducciones } : {}),
      // [27]/[28]: todas las compras con inversion del sujeto pasivo (tambien las no deducibles), como [12]/[13] del 303.
      ...(ispTodas.length ? { inversionSujetoPasivo: totalLineas(ispTodas, (_f, l) => aCentimos(l.cuota)) } : {}),
      adquisicionesIntraBienes: autoliquidadas(intraTodas.filter((f) => !esServicio(f))),
      adquisicionesIntraServicios: autoliquidadas(intraTodas.filter(esServicio)),
      deducibleIntraBienes: autoliquidadas(conLineas(intraBienes, corr), { yaAutoliquidada: true }),
      ...(deducibleIntraBienesInversion.length ? { deducibleIntraBienesInversion } : {}),
      deducibleIntraServicios: autoliquidadas(intra.filter(esServicio), { yaAutoliquidada: true }),
      // Inversion del sujeto pasivo: su IVA se deduce como el interior ([190]/[191], [603]-[606]), tambien la de fuera de la UE.
      deducibleInterior: porTipo(conLineas(interiores, corr)),
      ...(deducibleInteriorInversion.length ? { deducibleInteriorInversion } : {}),
      importaciones: porTipo(conLineas(importaciones, corr)),
      ...(importacionesInversion.length ? { importacionesInversion } : {}),
      baseNoDeducible: noDeducible / 100,
      volumen: datos.volumen ?? {
        regimenGeneral: datos.volumenOperaciones,
        intracomunitarias: 0,
        exportacionesYExentasConDeduccion: 0,
        exentasSinDeduccion: 0,
        noSujetas: 0,
        isp: 0,
        total: datos.volumenOperaciones,
      },
      resultadosTrimestrales: resultados,
      periodosResultados: periodos,
      ...resto,
    },
    advertencias,
  };
}

/** Resultados de los 303 del año para el 390, con su periodo y los avisos de lo que no está presentado. */
export interface Resultados303 {
  periodos: string[];
  resultados: number[];
  avisos: string[];
}

/**
 * Resultados de los 303 del año para las casillas [95], [97], [98] y [662] del
 * 390: de cada periodo, lo PRESENTADO (la última declaración, rectificativa
 * incluida: [69] + [78], el resultado antes de compensar cuotas anteriores);
 * si no está presentado, el cálculo de hoy con las facturas, con un aviso.
 * Si el periodo aún no ha terminado (ejercicio en curso), el aviso es otro: no
 * se pide marcarlo como presentado, se dice que es una vista previa.
 * Así el cuadre compara con lo que se ingresó de verdad aunque después se
 * haya registrado o cambiado una factura.
 *
 * Periodicidad: en cada trimestre se usan los meses si hay alguna fila mensual
 * del 303 en ese trimestre o la empresa lo presenta cada mes (REDEME, SII, gran
 * empresa o periodicidad mensual en los ajustes) y no hay fila del trimestre.
 */
export async function resultados303DelAno(companyId: string, ejercicio: number, facturas: FacturaFiscal[], mensualPorDefecto: boolean): Promise<Resultados303> {
  const filas = tablaLista('modeloImpuesto', 'findMany') ? await prisma.modeloImpuesto.findMany({ where: { companyId, codigo: '303', ejercicio } }) : [];
  const fila = new Map(filas.map((f) => [f.periodo, f]));
  const periodos: string[] = [];
  for (let t = 1; t <= 4; t++) {
    const meses = [t * 3 - 2, t * 3 - 1, t * 3].map((m) => String(m).padStart(2, '0'));
    const hayMes = meses.some((m) => fila.has(m));
    const usarMeses = hayMes || (mensualPorDefecto && !fila.has(`${t}T`));
    periodos.push(...(usarMeses ? meses : [`${t}T`]));
  }
  // Lo presentado de cada periodo, del historial (también con una rectificativa
  // en preparación, cuando ModeloImpuesto ha vuelto a 'vigente').
  const presentadas = await Promise.all(periodos.map((p) => filaPresentada(companyId, '303', ejercicio, p)));
  const sinPresentar: string[] = [];
  // Periodos que aún no han terminado (ejercicio en curso): no se pueden
  // presentar todavía, así que no se piden marcar; se avisa aparte.
  const hoy = hoyEspana();
  const enCurso: string[] = [];
  const enRectificacion: string[] = [];
  const resultados = periodos.map((p, i) => {
    const pres = presentadas[i];
    const f = fila.get(p);
    const datos = (pres ? pres.datos : f?.estado === 'presentado' ? f.datos : null) as (DatosModelo303 & { casillasOficiales?: Record<string, number> }) | null | undefined;
    if (datos && (datos.casillasOficiales || typeof datos.resultado === 'number')) {
      if (pres?.rectificacionEnCurso) enRectificacion.push(p);
      const c = casillasOficiales303De(datos);
      if (typeof c['69'] === 'number') return Math.round((c['69'] + (c['78'] ?? 0)) * 100) / 100;
      return Number(datos.resultado ?? c['46'] ?? 0) || 0;
    }
    const periodo = periodoFiscal(ejercicio, p);
    (periodo.fechaFin < hoy ? sinPresentar : enCurso).push(p);
    return agregar303(facturas, periodo).resultado;
  });
  const avisos = sinPresentar.length
    ? [
        `${sinPresentar.length === 1 ? 'El 303 de' : 'Los 303 de'} ${sinPresentar.join(', ')} no ${sinPresentar.length === 1 ? 'está marcado' : 'están marcados'} como presentado${sinPresentar.length === 1 ? '' : 's'}: el resultado de ${sinPresentar.length === 1 ? 'ese periodo' : 'esos periodos'} sale de las facturas de hoy. Márcalos como presentados para que el 390 use lo que se presentó.`,
      ]
    : [];
  if (enCurso.length) {
    const uno = enCurso.length === 1;
    avisos.push(
      `El ejercicio ${ejercicio} aún no ha terminado: ${uno ? 'el 303 de' : 'los 303 de'} ${enCurso.join(', ')} todavía no se ${uno ? 'puede' : 'pueden'} presentar y ${uno ? 'sale' : 'salen'} de las facturas de hoy.`,
    );
  }
  if (enRectificacion.length) {
    avisos.push(
      `${enRectificacion.length === 1 ? 'El 303 de' : 'Los 303 de'} ${enRectificacion.join(', ')} ${enRectificacion.length === 1 ? 'tiene' : 'tienen'} una rectificativa en preparación: el 390 usa lo presentado. Cuando la presentes, revisa el 390.`,
    );
  }
  return { periodos, resultados, avisos };
}

/**
 * Cuotas a compensar que vienen del año anterior: la casilla [110] del primer
 * 303 del año guardado (1T, o 01 si se presenta cada mes).
 */
async function compensarDelAnoAnterior(companyId: string, ejercicio: number, primerPeriodo = '1T'): Promise<number> {
  const fila = tablaLista('modeloImpuesto')
    ? await prisma.modeloImpuesto.findUnique({ where: { companyId_codigo_ejercicio_periodo: { companyId, codigo: '303', ejercicio, periodo: primerPeriodo } } })
    : null;
  const cas = (fila?.casillas ?? {}) as Record<string, unknown>;
  const clave = Object.keys(cas).find((k) => /^110(_|$)/.test(k));
  return clave ? Math.abs(Number(cas[clave]) || 0) : 0;
}

const textoOpcion = (v: unknown): string | undefined => (v === undefined || v === null || String(v).trim() === '' ? undefined : String(v).trim().slice(0, 120));

function importeOpcion(q: Record<string, unknown>, nombre: string): number | undefined {
  const v = textoOpcion(q[nombre]);
  if (v === undefined) return undefined;
  const n = Number(v.replace(',', '.'));
  if (!Number.isFinite(n) || n < 0) throw badRequest(`El importe "${nombre}" no es válido: escribe una cifra positiva.`);
  return n;
}

/** Opciones del 390 de la pantalla (query del borrador, o `opciones` al presentarlo). */
export function opciones390De(q: Record<string, unknown>): Opciones390 {
  const ultimo = textoOpcion(q.ultimoPeriodo);
  if (ultimo && ultimo !== 'compensar' && ultimo !== 'devolver') throw badRequest('El último periodo puede ser "compensar" o "devolver".');
  return { ultimoPeriodo: ultimo as Opciones390['ultimoPeriodo'], compensarEjercicioAnterior: importeOpcion(q, 'compensarAnterior') };
}

/** Opciones del 200 de la pantalla (query del borrador, o `opciones` al presentarlo). */
export function opciones200De(q: Record<string, unknown>): Opciones200 {
  const pf = ['pf1', 'pf2', 'pf3'].map((k) => importeOpcion(q, k));
  const nueva = textoOpcion(q.nuevaCreacion);
  return {
    binsPendientes: importeOpcion(q, 'bins'),
    pagosFraccionados: pf.some((x) => x !== undefined) ? (pf.map((x) => x ?? 0) as [number, number, number]) : undefined,
    retenciones: importeOpcion(q, 'retenciones'),
    nuevaCreacion: nueva === undefined ? undefined : nueva === '1' || nueva === 'true',
    cifraNegociosAnterior: importeOpcion(q, 'incnAnterior'),
  };
}

export interface Opciones390 {
  ultimoPeriodo?: 'compensar' | 'devolver';
  compensarEjercicioAnterior?: number;
}

export async function borrador390(companyId: string, ejercicio: number, opciones: Opciones390 = {}): Promise<Declaracion390 & { congelada?: boolean }> {
  await exigirModelosAeat(companyId, `${ejercicio}-01-01`, `${ejercicio}-12-31`);
  // Presentado: la pantalla es la que se guardó al presentarlo (B4).
  const ctx = await contextoDeclaracion(companyId, '390', ejercicio, '0A');
  const congelado = ctx.congelada ? (datosDe(ctx.ultimaPresentada).pantalla as Declaracion390 | null) : null;
  if (congelado) return { ...congelado, congelada: true, advertencias: [avisoCongelada(ctx.ultimaPresentada!), ...(congelado.advertencias ?? [])] };
  const [facturas, soc, ajustes] = await Promise.all([
    obtenerFacturasFiscales(companyId, `${ejercicio}-01-01`, `${ejercicio}-12-31`),
    datosSociedad(companyId),
    tablaLista('ajustesFiscales') ? prisma.ajustesFiscales.findUnique({ where: { companyId } }) : null,
  ]);
  const mensual = !!(ajustes && (ajustes.periodicidadIva === 'MENSUAL' || ajustes.redeme || ajustes.sii || ajustes.granEmpresa));
  const resultados303 = await resultados303DelAno(companyId, ejercicio, facturas, mensual);
  const compensar = opciones.compensarEjercicioAnterior ?? (await compensarDelAnoAnterior(companyId, ejercicio, resultados303.periodos[0]));
  const { entrada, advertencias } = entrada390Desde(
    facturas,
    ejercicio,
    {
      nif: soc.nif,
      razonSocial: soc.razonSocial,
      actividad: soc.actividad,
      cnae: soc.cnae,
      // Clave de actividad y epígrafe del IAE (posiciones 188 y 191 de la página 1).
      claveActividad: soc.claveActividad,
      epigrafeIae: soc.epigrafeIae,
      presenta347: agregar347(facturas, ejercicio).operaciones.length > 0,
      criterioCaja: !!ajustes?.criterioCaja,
      redeme: !!ajustes?.redeme,
    },
    { compensarEjercicioAnterior: compensar, ultimoPeriodo: opciones.ultimoPeriodo ?? 'compensar', resultados303 },
  );
  // Sustitutiva en preparación: marca y justificante de la anterior.
  if (ctx.enCurso?.tipo === 'S') entrada.sustitutiva = { justificanteAnterior: ctx.justificanteAnterior ?? '' };
  const decl = construirModelo390(entrada);
  return { ...decl, advertencias: [...advertencias, ...decl.advertencias] };
}

export async function fichero390(companyId: string, ejercicio: number, opciones: Opciones390 = {}) {
  const b = await borrador390(companyId, ejercicio, opciones);
  if (b.congelada) return { nombre: `390_${ejercicio}.txt`, contenido: await ficheroCongelado(companyId, '390', ejercicio, '0A'), advertencias: b.advertencias };
  if (b.errores.length) throw badRequest(`No se puede generar el fichero del 390: ${b.errores.join(' ')}`);
  return { nombre: `390_${ejercicio}.txt`, contenido: b.fichero, advertencias: b.advertencias };
}

// ---------------------------------------------------------------------------
// 200
// ---------------------------------------------------------------------------

export interface Opciones200 {
  binsPendientes?: number;
  pagosFraccionados?: [number, number, number];
  retenciones?: number;
  nuevaCreacion?: boolean;
  /** Cifra de negocios del año anterior escrita a mano (2027, primer año en la app, sin datos de 2026). */
  cifraNegociosAnterior?: number;
}

/** De dónde sale la cifra de negocios del año anterior del 200. */
export interface CifraNegocios200 {
  importe: number | null;
  /** manual: la escrita en la pantalla; contabilidad: la del año anterior en la app o importada en Puesta en marcha. */
  origen: 'manual' | 'contabilidad' | 'ninguno';
}

export type Borrador200 = Declaracion200 & {
  congelada?: boolean;
  cifraNegociosAnterior?: CifraNegocios200;
  /** Cifra de negocios de este ejercicio: la usa el 202 del año siguiente cuando el 200 se presenta en la app. */
  cifraNegociosEjercicio?: number;
};

export async function borrador200(companyId: string, ejercicio: number, opciones: Opciones200 = {}): Promise<Borrador200> {
  if (!(await esEmpresaEspanolaFiscal(companyId))) throw badRequest(MENSAJE_SIN_MODELOS);
  // Presentado: la pantalla es la que se guardó al presentarlo (B4).
  const ctx = await contextoDeclaracion(companyId, '200', ejercicio, '0A');
  const congelado = ctx.congelada ? (datosDe(ctx.ultimaPresentada).pantalla as Borrador200 | null) : null;
  if (congelado) return { ...congelado, congelada: true, advertencias: [avisoCongelada(ctx.ultimaPresentada!), ...(congelado.advertencias ?? [])] };
  const [estados, soc, cuentas, fy, contacto] = await Promise.all([
    calcularEstadosFinancieros(companyId, ejercicio),
    datosSociedad(companyId),
    listarCuentasBancarias(companyId),
    tablaLista('fiscalYear', 'findFirst') ? prisma.fiscalYear.findFirst({ where: { companyId, label: String(ejercicio) } }) : null,
    contactoEmpresa(companyId),
  ]);
  const anterior = estados.anterior.pyg;
  const hayAnterior = (anterior.partidas ?? []).some((x) => x.importe !== 0) || anterior.importeNetoCifraNegocios !== 0;
  // Cifra de negocios del año anterior: la escrita a mano manda; si no, la de la
  // contabilidad del año anterior (llevada en la app o importada en Puesta en
  // marcha). Sin ninguna, error: no se supone el tipo general.
  const incn: CifraNegocios200 =
    opciones.cifraNegociosAnterior !== undefined
      ? { importe: opciones.cifraNegociosAnterior, origen: 'manual' }
      : hayAnterior
        ? { importe: anterior.importeNetoCifraNegocios, origen: 'contabilidad' }
        : { importe: null, origen: 'ninguno' };
  const notas = (fy?.memoriaNotas ?? {}) as { plantillaMedia?: number | null };
  const decl = construirModelo200({
    ejercicio,
    identificacion: {
      nif: soc.nif,
      razonSocial: soc.razonSocial,
      cnae: soc.cnae,
      // Persona de contacto y teléfono (B3): los de Datos de la empresa (apartado Contacto).
      telefono: contacto.telefono || soc.telefono,
      email: soc.email,
      contacto: contacto.personaContacto || null,
      fechaInicio: fy?.fechaInicio ?? `${ejercicio}-${soc.ejercicioInicio}`,
      fechaFin: fy?.fechaFin ?? `${ejercicio}-${soc.ejercicioFin}`,
      fechaConstitucion: soc.fechaConstitucion,
    },
    balance: estados.balance,
    pyg: estados.pyg,
    reservaLegal: estados.reservaLegal,
    incnAnterior: incn.importe,
    plantilla: notas.plantillaMedia != null ? { fijo: Number(notas.plantillaMedia) || 0, noFijo: 0 } : null,
    binsPendientes: opciones.binsPendientes,
    pagosFraccionados: opciones.pagosFraccionados,
    retenciones: opciones.retenciones,
    nuevaCreacion: opciones.nuevaCreacion,
    iban: cuentas.find((c) => c.activa)?.iban ?? null,
    // Rectificativa: lo ingresado con la anterior va a [01578] y no se vuelve a pedir.
    rectificativa:
      ctx.enCurso?.tipo === 'C'
        ? { justificanteAnterior: ctx.justificanteAnterior ?? '', resultadoAnterior: ctx.resultadoAnterior, devolucionAcordada: ctx.devolucionAcordada }
        : null,
  });
  // Sin persona de contacto o teléfono no hay fichero (B3).
  decl.errores.unshift(...erroresContacto(contacto));
  // Lo que hay en la 473 (retenciones y pagos a cuenta) ayuda a rellenar las casillas de la página 14 bis.
  let saldo473 = 0;
  for (const [cuenta, saldo] of estados.saldos.balance) if (cuenta.startsWith('473')) saldo473 += saldo;
  if (round2(saldo473) !== 0 && opciones.retenciones === undefined && opciones.pagosFraccionados === undefined) {
    decl.advertencias.unshift(
      `La cuenta 473 (retenciones y pagos a cuenta) tiene ${importeTexto(round2(saldo473))} al cierre: repártelos entre retenciones [01766] y pagos fraccionados [00601]-[00605].`,
    );
  }
  if (notas.plantillaMedia != null) decl.advertencias.push('La plantilla media de la memoria va entera como personal fijo [00041]: sepárala si hay personal no fijo.');
  return { ...decl, cifraNegociosAnterior: incn, cifraNegociosEjercicio: estados.pyg.importeNetoCifraNegocios };
}

export async function fichero200(companyId: string, ejercicio: number, opciones: Opciones200 = {}) {
  const b = await borrador200(companyId, ejercicio, opciones);
  if (b.congelada) return { nombre: `200_${ejercicio}.txt`, contenido: await ficheroCongelado(companyId, '200', ejercicio, '0A'), advertencias: b.advertencias };
  if (b.errores.length) throw badRequest(`No se puede generar el fichero del 200: ${b.errores.join(' ')}`);
  return { nombre: `200_${ejercicio}.txt`, contenido: b.fichero, advertencias: b.advertencias };
}
