import { asyncHandler } from '../utils/async-handler';
import { HttpError } from '../utils/http-errors';
import { sendOk } from '../utils/response';
import { parsePagination } from '../utils/pagination';
import { prisma } from '../config/database';
import { perfilEmpresa } from '../services/perfilEmpresa.service';
import { resumenFiscalPeriodo } from '../services/resumenFiscal.service';
import {
  gastosPorProveedorPanel,
  ingresosPorClientePanel,
  limiteUltimas,
  periodoPanel,
  porCategoriaPanel,
  porMesPanel,
  resumenPanel,
  ultimasFacturasPanel,
  type OpcionesPanel,
} from '../services/panel.service';
import { autorizado } from '../services/rbac.service';
import { ejercicioOActual } from '../utils/anios';
import type { Request } from 'express';

/**
 * Lo que ve del panel quien pregunta. El coste de las nominas sale con permiso de
 * Nominas o, desde D26, con Contabilidad en lectura: el total sin nombres es un dato
 * contable (Perdidas y ganancias ya lo da) y asi el resultado del panel coincide con el
 * del informe. D22 (28-12-2026): sale siempre, tambien si en el mes solo hay un trabajador.
 * Sin Nominas, una anulada con un contraasiento cuenta en los mismos meses que en los informes.
 * Con solo Tesoreria, los gastos van sin nominas y `nominasIncluidas` lo dice para que la
 * pantalla avise.
 */
const puede = (req: Request, companyId: string, permisos: string[]) => !!req.user && autorizado(req.user, companyId, permisos);
const opcionesPanel = (req: Request, companyId: string): OpcionesPanel => ({
  incluirNominas: puede(req, companyId, ['nominas:read', 'contabilidad:read']),
  nominasComoEnInformes: !puede(req, companyId, ['nominas:read']),
  // AUTZB-04: el detalle por proveedor es de Compras; con solo Tesoreria no sale.
  incluirProveedores: puede(req, companyId, ['compras:read', 'contabilidad:read']),
});
/** AUTZB-04: las facturas de venta con Ventas o Contabilidad; las de gasto con Compras o Contabilidad. */
const verVentas = (req: Request, companyId: string) => puede(req, companyId, ['ventas:read', 'contabilidad:read']);
const verGastos = (req: Request, companyId: string) => puede(req, companyId, ['compras:read', 'contabilidad:read']);

export const MENSAJE_MOVIMIENTOS_RETIRADOS = 'Los movimientos ya no se anotan ni se cambian a mano: registra la factura de venta o de gasto.';

export const movementsController = {
  /**
   * POST /, PATCH /:id y DELETE /:id: retirados (decisión del usuario,
   * 13-10-2026). «Nuevo movimiento» ya no existe: el panel sale de las
   * facturas y la pantalla Movimientos queda solo para consultar los que se
   * anotaron antes. 410 MOVIMIENTOS_RETIRADOS. Las rutas mantienen su
   * authorize (sin permiso, 403 como antes).
   */
  retirado: asyncHandler(async () => {
    throw new HttpError(410, MENSAJE_MOVIMIENTOS_RETIRADOS, { codigo: 'MOVIMIENTOS_RETIRADOS' });
  }),

  // GET /companies/:companyId/movements: los movimientos anotados a mano antes (solo consulta).
  list: asyncHandler(async (req, res) => {
    const companyId = req.companyId ?? req.params.companyId;
    const { type, category } = req.query;
    // AUTZB-07: limit con tope (200); antes take: Number(limit) sin limite.
    const { limit, offset: skip } = parsePagination(req.query);

    const where: any = { companyId };
    if (type) where.type = String(type);
    if (category) where.category = String(category);

    const movements = await prisma.movement.findMany({
      where,
      take: limit,
      skip,
      // El id deshace los empates del mismo dia: la pantalla los pide por paginas.
      orderBy: [{ date: 'desc' }, { id: 'desc' }],
    });

    sendOk(res, movements);
  }),

  /**
   * GET /stats/summary?anio=2026[&trimestre=1-4 | &mes=1-12]
   * Resumen del panel sacado de las FACTURAS y las NOMINAS (panel.service), no
   * de la tabla Movement: ingresos (base de las ventas), gastos (base de las
   * facturas de gasto y coste de las nominas), resultado y numero de facturas.
   * Sin anio, el año en curso en España. `movimientosManuales` cuenta los
   * movimientos anotados a mano antes (ya no se crean), que no entran aqui.
   */
  getSummary: asyncHandler(async (req, res) => {
    const companyId = req.companyId ?? req.params.companyId;
    const periodo = periodoPanel(req.query);
    sendOk(res, await resumenPanel(companyId, periodo, opcionesPanel(req, companyId)));
  }),

  /**
   * Resumen fiscal del periodo a partir de las FACTURAS (no de los movimientos):
   * ventas emitidas e IVA repercutido, gastos e IVA soportado, y retenciones.
   * Las mismas facturas que el 303 (ventas FINAL; ni ventas ni gastos en
   * borrador), pero por la FECHA DE FACTURA: el 303 pone un gasto en su fecha
   * de registro y una venta en la de la operacion si la tiene, asi que un
   * gasto registrado tarde puede caer aqui en otro periodo (resumenFiscal.service).
   * Importes SIEMPRE en la moneda de cuenta (las columnas de siempre), tambien
   * de las facturas emitidas en otra moneda; `monedaCuenta` dice cual es.
   * GET /stats/fiscal?anio=2026[&trimestre=1-4 | &mes=1-12]: el mismo periodo
   * que las graficas del panel, para que las cifras de los dos bloques cuadren.
   */
  getResumenFiscal: asyncHandler(async (req, res) => {
    const companyId = req.companyId ?? req.params.companyId;
    // El mismo periodo que el resto del panel: ?anio y, si se pide, ?trimestre o ?mes.
    const { anio, trimestre, mes, desde, hasta } = periodoPanel(req.query);
    // Importes de las columnas de siempre (moneda de cuenta), via la fuente unica
    // que tambien usa Carmen (resumenFiscal.service).
    const [r, perfil] = await Promise.all([resumenFiscalPeriodo(companyId, desde, hasta), perfilEmpresa(companyId)]);
    sendOk(res, {
      periodo: { anio, trimestre, mes, desde, hasta },
      monedaCuenta: perfil.monedaCuenta,
      // Una empresa no establecida en Espana no lleva IVA ni modelos de la AEAT.
      empresaEspanola: perfil.espanola,
      ventas: r.ventas,
      gastos: r.gastos,
      // Orientativo: el 303 real puede ajustar IVA no deducible, prorrata o compensaciones.
      ivaResultado: r.ivaResultado,
      // Retenciones que la empresa practica en sus gastos (modelo 111/115).
      retencionesAIngresar: r.retencionesAIngresar,
    });
  }),

  /**
   * GET /stats/by-category?anio=2026[&trimestre | &mes]
   * Gastos por cuenta de gasto (3 cifras del PGC, con su nombre) y «Personal»
   * (nominas), de mayor a menor, con su porcentaje sobre el total.
   */
  getByCategory: asyncHandler(async (req, res) => {
    const companyId = req.companyId ?? req.params.companyId;
    const periodo = periodoPanel(req.query);
    sendOk(res, await porCategoriaPanel(companyId, periodo, opcionesPanel(req, companyId)));
  }),

  /**
   * GET /stats/by-month?anio=2026[&trimestre | &mes]
   * Ingresos y gastos de cada mes del periodo (los doce del año si no se pide
   * otro), tengan datos o no.
   */
  getByMonth: asyncHandler(async (req, res) => {
    const companyId = req.companyId ?? req.params.companyId;
    const periodo = periodoPanel(req.query);
    sendOk(res, await porMesPanel(companyId, periodo, opcionesPanel(req, companyId)));
  }),

  /**
   * GET /stats/ingresos-por-cliente?anio=2026[&trimestre | &mes]: base de las
   * ventas por cliente. Tambien con solo Ventas (ventas:read): son sus ventas.
   */
  getIngresosPorCliente: asyncHandler(async (req, res) => {
    const companyId = req.companyId ?? req.params.companyId;
    // AUTZB-04: con solo Tesoreria, sin el detalle de ventas por cliente.
    sendOk(res, verVentas(req, companyId) ? await ingresosPorClientePanel(companyId, periodoPanel(req.query)) : []);
  }),

  /** GET /stats/gastos-por-proveedor?anio=2026[&trimestre | &mes]: base de los gastos por proveedor, y las nominas. */
  getGastosPorProveedor: asyncHandler(async (req, res) => {
    const companyId = req.companyId ?? req.params.companyId;
    sendOk(res, await gastosPorProveedorPanel(companyId, periodoPanel(req.query), opcionesPanel(req, companyId)));
  }),

  /**
   * GET /stats/ultimas-facturas?limit=15[&anio=2026]
   * Las ultimas facturas de venta y de gasto, juntas y de la mas reciente a la
   * mas antigua, con el enlace para abrirlas. Sustituye en el panel a
   * GET /movements?limit=15, que sigue listando los movimientos manuales.
   */
  getUltimasFacturas: asyncHandler(async (req, res) => {
    const companyId = req.companyId ?? req.params.companyId;
    const anio = req.query.anio === undefined || String(req.query.anio).trim() === '' ? null : ejercicioOActual(req.query.anio, { campo: 'anio' });
    sendOk(
      res,
      await ultimasFacturasPanel(companyId, limiteUltimas(req.query.limit), anio, { ventas: verVentas(req, companyId), gastos: verGastos(req, companyId) }),
    );
  }),
};
