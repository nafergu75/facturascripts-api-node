/**
 * Informes contables descargables: /companies/:companyId/informes-contables/...
 *
 * Periodo: ?ejercicio=AAAA (año completo) o ?desde=AAAA-MM-DD&hasta=AAAA-MM-DD
 * dentro de un mismo ejercicio. Formato: ?formato=json (por defecto), pdf o xlsx.
 *
 *   GET /ejercicios                        años con asientos
 *   GET /balance                           balance de situacion PYMES con N-1
 *   GET /perdidas-ganancias                PyG PYMES con N-1
 *   GET /sumas-saldos?nivel=subcuenta|3|4  balance de sumas y saldos
 *   GET /mayor?cuenta=572 | ?cuentaDesde=600&cuentaHasta=629
 *   GET /diario?incluirCierre=1
 *     (mayor y diario: hasta 2.000 filas en PDF y 20.000 en Excel o en pantalla;
 *     con mas, 400 DEMASIADAS_FILAS que pide acotar el periodo)
 *   GET /terceros/:tipo?soloConSaldo=1&q=   tipo = clientes | proveedores
 *   GET /terceros/:tipo/:terceroId
 *   GET /apuntes                           apuntes de los asientos, paginados, con filtros y totales
 *
 * D22: quien no tiene el permiso de Nominas recibe los asientos de nomina
 * agrupados por mes. Toda ruta que enseñe asientos tiene que pasar lectorDe(req).
 */
import { Router, type Request, type Response } from 'express';
import { authorize } from '../middleware/authorize.middleware';
import { asyncHandler } from '../utils/async-handler';
import { sendOk } from '../utils/response';
import { badRequest } from '../utils/http-errors';
import { resolverPeriodo, type FiltroCuentas, type NivelSumas, type Periodo, type TipoTercero } from '../services/informesContables.calculo';
import { nombreFichero, tablaAPdf, tablaAXlsx, type TablaInforme } from '../services/informesContables.documentos';
import { avisosDeInforme } from '../services/arranque/seguimiento.service';
import {
  buscarTerceros,
  ejerciciosDisponibles,
  informeBalance,
  informeDetalleTercero,
  informeDiario,
  informeMayor,
  informeMayorTerceros,
  informePerdidasGanancias,
  informeSumasYSaldos,
  terceroParaMayor,
} from '../services/informesContables.service';
import { filtroApuntesDeConsulta, informeApuntes, listarApuntes, paginaDeConsulta } from '../services/apuntesContables.service';
import { comprobarTopeFilas } from '../services/topesDescarga';
import { auditarDescarga } from '../services/auditoria.service';
import { autorizado } from '../services/rbac.service';
import type { LectorContable } from '../services/nominas/lecturaAgrupada';

export const informesContablesRoutes = Router({ mergeParams: true });

function periodo(query: Record<string, unknown>): Periodo {
  const p = resolverPeriodo(query);
  if (typeof p === 'string') throw badRequest(p);
  return p;
}

/** Quien lee (D22): sin nominas:read, los servicios agrupan los asientos de nomina. */
const lectorDe = (req: Request): LectorContable => ({ verNominas: !!req.user && autorizado(req.user, req.companyId, ['nominas:read']) });

const si = (v: unknown) => v === '1' || v === 'true' || v === 'si';

/**
 * Avisos de un informe de un año que llevo la gestoria (solo lectura) o de un
 * año con la apertura provisional: van en las notas y en llevanzaExterna /
 * aperturaProvisional para la pantalla.
 */
async function anotar(req: Request, informe: { tabla: TablaInforme }) {
  const p = resolverPeriodo(req.query as Record<string, unknown>);
  if (typeof p === 'string') return informe;
  const avisos = await avisosDeInforme(req.companyId!, p.ejercicio);
  if (avisos.notas.length) informe.tabla.notas = [...avisos.notas, ...(informe.tabla.notas ?? [])];
  return Object.assign(informe, { llevanzaExterna: avisos.llevanzaExterna, aperturaProvisional: avisos.aperturaProvisional });
}

/** ARI-19: la descarga en PDF o Excel queda en la auditoría (la consulta en pantalla, no). */
async function auditarInforme(req: Request | undefined, tabla: TablaInforme, formato: 'pdf' | 'xlsx') {
  if (!req) return;
  await auditarDescarga(req, {
    action: 'DOWNLOAD_INFORME_CONTABLE',
    resourceType: 'INFORME_CONTABLE',
    resourceId: tabla.fichero,
    meta: { formato, informe: tabla.titulo, periodo: tabla.periodo },
  });
}

/** Responde el informe en JSON o lo descarga en PDF / Excel. */
async function responder(res: Response, formato: unknown, informe0: { tabla: TablaInforme }, req?: Request) {
  const informe = req ? await anotar(req, informe0) : informe0;
  if (formato === 'pdf') {
    const pdf = await tablaAPdf(informe.tabla);
    await auditarInforme(req, informe.tabla, 'pdf');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${nombreFichero(informe.tabla.fichero, 'pdf')}"`);
    return res.send(pdf);
  }
  if (formato === 'xlsx' || formato === 'excel') {
    await auditarInforme(req, informe.tabla, 'xlsx');
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${nombreFichero(informe.tabla.fichero, 'xlsx')}"`);
    return res.send(tablaAXlsx(informe.tabla));
  }
  if (formato && formato !== 'json') throw badRequest('Formato no válido. Usa json, pdf o xlsx.');
  return sendOk(res, informe);
}

const soloDigitos = (v: unknown) => (typeof v === 'string' ? v.replace(/\D/g, '') : '') || undefined;

/** Filtro de cuentas de la consulta: cuenta (prefijo) o rango cuentaDesde/cuentaHasta. */
function filtroCuentas(query: Record<string, unknown>): FiltroCuentas | undefined {
  const filtro = { cuenta: soloDigitos(query.cuenta), desde: soloDigitos(query.cuentaDesde), hasta: soloDigitos(query.cuentaHasta) };
  if (filtro.desde && filtro.hasta && filtro.desde > filtro.hasta) throw badRequest('La cuenta inicial es mayor que la final.');
  return filtro.cuenta || filtro.desde || filtro.hasta ? filtro : undefined;
}

/** cliente | proveedor (tambien admite clientes | proveedores). */
function tipoFicha(v: unknown): 'cliente' | 'proveedor' {
  if (v === 'cliente' || v === 'clientes') return 'cliente';
  if (v === 'proveedor' || v === 'proveedores') return 'proveedor';
  throw badRequest('Indica si es un cliente o un proveedor (tipoTercero=cliente o proveedor).');
}

function tipoTercero(v: string): TipoTercero {
  if (v !== 'clientes' && v !== 'proveedores') throw badRequest('Tipo no válido. Usa clientes o proveedores.');
  return v;
}

informesContablesRoutes.get(
  '/ejercicios',
  authorize('contabilidad:read'),
  asyncHandler(async (req, res) => {
    sendOk(res, await ejerciciosDisponibles(req.companyId!));
  }),
);

informesContablesRoutes.get(
  '/balance',
  authorize('contabilidad:read'),
  asyncHandler(async (req, res) => {
    await responder(res, req.query.formato, await informeBalance(req.companyId!, periodo(req.query), lectorDe(req)), req);
  }),
);

informesContablesRoutes.get(
  '/perdidas-ganancias',
  authorize('contabilidad:read'),
  asyncHandler(async (req, res) => {
    await responder(res, req.query.formato, await informePerdidasGanancias(req.companyId!, periodo(req.query), lectorDe(req)), req);
  }),
);

informesContablesRoutes.get(
  '/sumas-saldos',
  authorize('contabilidad:read'),
  asyncHandler(async (req, res) => {
    const n = String(req.query.nivel ?? 'subcuenta');
    const nivel: NivelSumas = n === '3' ? 3 : n === '4' ? 4 : 'subcuenta';
    const ocultar = req.query.ocultarSinMovimiento;
    await responder(
      res,
      req.query.formato,
      await informeSumasYSaldos(req.companyId!, periodo(req.query), nivel, {
        filtro: filtroCuentas(req.query),
        ocultarSinMovimiento: ocultar === undefined || ocultar === '' ? true : si(ocultar),
        lector: lectorDe(req),
      }),
      req,
    );
  }),
);

informesContablesRoutes.get(
  '/mayor',
  authorize('contabilidad:read'),
  asyncHandler(async (req, res) => {
    // Un cliente o proveedor (su subcuenta) o una cuenta o rango de cuentas.
    const terceroId = typeof req.query.tercero === 'string' && req.query.tercero.trim() ? req.query.tercero.trim() : null;
    const tercero = terceroId ? await terceroParaMayor(req.companyId!, tipoFicha(req.query.tipoTercero), terceroId) : undefined;
    const filtro = filtroCuentas(req.query);
    if (!tercero && !filtro) throw badRequest('Indica una cuenta (p. ej. 572), un rango de cuentas o un cliente o proveedor.');
    const informe = await informeMayor(req.companyId!, periodo(req.query), filtro ?? {}, tercero, lectorDe(req));
    // Tope de filas (ARI-14) solo aqui y en el diario: /apuntes tiene el suyo por apuntes.
    comprobarTopeFilas(informe.tabla, req.query.formato, 'El libro mayor');
    await responder(res, req.query.formato, informe, req);
  }),
);

/** Buscador de clientes y proveedores por nombre, NIF o subcuenta (para el Libro mayor). */
informesContablesRoutes.get(
  '/buscar-tercero',
  authorize('contabilidad:read'),
  asyncHandler(async (req, res) => {
    const q = typeof req.query.q === 'string' ? req.query.q : '';
    const tipo = req.query.tipo === undefined || req.query.tipo === '' ? undefined : tipoFicha(req.query.tipo);
    sendOk(res, await buscarTerceros(req.companyId!, q, tipo));
  }),
);

informesContablesRoutes.get(
  '/diario',
  authorize('contabilidad:read'),
  asyncHandler(async (req, res) => {
    const informe = await informeDiario(req.companyId!, periodo(req.query), si(req.query.incluirCierre), lectorDe(req));
    comprobarTopeFilas(informe.tabla, req.query.formato, 'El libro diario');
    await responder(res, req.query.formato, informe, req);
  }),
);

informesContablesRoutes.get(
  '/terceros/:tipo',
  authorize('contabilidad:read'),
  asyncHandler(async (req, res) => {
    const informe = await informeMayorTerceros(req.companyId!, tipoTercero(req.params.tipo), periodo(req.query), {
      soloConSaldo: si(req.query.soloConSaldo),
      q: typeof req.query.q === 'string' ? req.query.q : undefined,
    }, lectorDe(req));
    await responder(res, req.query.formato, informe, req);
  }),
);

informesContablesRoutes.get(
  '/terceros/:tipo/:terceroId',
  authorize('contabilidad:read'),
  asyncHandler(async (req, res) => {
    const informe = await informeDetalleTercero(req.companyId!, tipoTercero(req.params.tipo), periodo(req.query), req.params.terceroId, lectorDe(req));
    await responder(res, req.query.formato, informe, req);
  }),
);

/**
 * Apuntes de los asientos (Contabilidad > Movimientos): cada cargo y abono, de
 * los asientos aprobados y de los borradores (marcados), paginados y con los
 * totales del filtro. Mismo permiso que el libro diario.
 *
 *   ?ejercicio=2026[&trimestre=1-4 | &mes=1-12] y/o ?desde=&hasta=
 *   &cuenta=43 &tercero=<id>&tipoTercero=cliente|proveedor &texto=luz
 *   &estado=todos|aprobados|borradores &importeMin=&importeMax=
 *   &pagina=1&porPagina=50 (hasta 200)
 *   &formato=pdf|xlsx: todos los apuntes del filtro (hasta MAX_DESCARGA: 2.000 en PDF y 20.000 en Excel).
 */
informesContablesRoutes.get(
  '/apuntes',
  authorize('contabilidad:read'),
  asyncHandler(async (req, res) => {
    const consulta = req.query as Record<string, unknown>;
    const formato = req.query.formato;
    const descarga = formato === 'pdf' || formato === 'xlsx' || formato === 'excel';
    if (formato && formato !== 'json' && !descarga) throw badRequest('Formato no válido. Usa json, pdf o xlsx.');
    // La pagina se comprueba antes de consultar nada.
    const pagina = descarga ? undefined : paginaDeConsulta(consulta);
    const filtro = { ...(await filtroApuntesDeConsulta(req.companyId!, consulta)), verNominas: lectorDe(req).verNominas };
    if (descarga) return responder(res, formato, await informeApuntes(req.companyId!, filtro, formato === 'pdf' ? 'pdf' : 'xlsx'), req);
    sendOk(res, await listarApuntes(req.companyId!, filtro, pagina));
  }),
);
