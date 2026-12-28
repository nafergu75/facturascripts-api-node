import { asyncHandler } from '../utils/async-handler';
import { sendOk } from '../utils/response';
import { badRequest } from '../utils/http-errors';
import { parseSkipTake, TOPE_MOVIMIENTOS } from '../utils/skipTake';
import { importarMovimientosDesdeCSV, listarCuentasBancarias, listarMovimientos } from '../services/bancos.service';
import { autorizado } from '../services/rbac.service';
import { esSubcuentaDeBanco } from '../services/subcuentaBanco.service';
import { enmascararIban } from '../utils/iban';
import { treasuryService } from '../services/treasury.service';
import { auditarImportacionExtracto } from './treasury.controller';
import {
  conciliarMovimientoConFactura,
  conciliarMovimientoConCuenta,
  desconciliarMovimientoConCuenta,
} from '../services/conciliacionConfirmar.service';

export const bancosController = {
  /**
   * Lista para elegir cuenta (cobros, pagos, nominas). El IBAN va siempre tapado: los
   * desplegables solo pintan las cuatro ultimas cifras. La subcuenta contable y las
   * cuentas dadas de baja son de Tesoreria o Contabilidad; el resto (Ventas, Compras,
   * Nominas) recibe solo las activas y un si/no de si la subcuenta sirve para cobrar.
   */
  listarCuentas: asyncHandler(async (req, res) => {
    const cuentas = await listarCuentasBancarias(req.companyId!);
    const contable = !!req.user && autorizado(req.user, req.companyId, ['tesoreria:read', 'contabilidad:read']);
    sendOk(
      res,
      cuentas
        .filter((c) => contable || c.activa)
        .map((c) => {
          const base = { id: c.id, iban: enmascararIban(c.iban), bancoNombre: c.bancoNombre, activa: c.activa, moneda: c.moneda, subcuentaValida: esSubcuentaDeBanco(c.subcuentaCodigo) };
          return contable ? { ...base, companyId: c.companyId, subcuentaCodigo: c.subcuentaCodigo } : base;
        }),
    );
  }),
  // Mismo alta que Tesoreria > Cuentas bancarias (POST /treasury/bank-accounts): IBAN
  // comprobado, sin repetidos y con su subcuenta 572 (la indicada o la siguiente libre).
  crearCuenta: asyncHandler(async (req, res) => {
    const { iban, bancoNombre, bic, subcuentaCodigo, saldoInicial, moneda } = req.body ?? {};
    // D37: el rastro del alta (o de la reactivacion) lo graba el servicio dentro de su transaccion.
    const cuenta = await treasuryService.crearCuentaBancaria(req.companyId!, { iban, bancoNombre, bic, subcuentaCodigo, saldoInicial, moneda }, { userId: req.user?.userId || 'unknown' });
    sendOk(res, cuenta, undefined, 201);
  }),
  importarCsv: asyncHandler(async (req, res) => {
    const csv = typeof req.body === 'string' ? req.body : (req.body?.csv as string);
    if (!csv) throw badRequest('Envia el contenido CSV (texto) en el cuerpo o en { csv }.');
    const movs = await importarMovimientosDesdeCSV(req.companyId!, req.params.cuentaId, csv);
    await auditarImportacionExtracto(req, req.params.cuentaId, { via: 'csv', importados: movs.length });
    sendOk(res, { importados: movs.length, movimientos: movs }, undefined, 201);
  }),
  listarMovs: asyncHandler(async (req, res) => {
    // CAL-13: la lista sigue siendo un array, pero con tope (?skip=&take=, 1000 como mucho).
    const pagina = parseSkipTake(req.query, { takePorDefecto: TOPE_MOVIMIENTOS, takeMaximo: TOPE_MOVIMIENTOS });
    // D23: sin permiso de Nominas, el texto de los pagos de nomina sale tapado.
    const puedeNominas = !!req.user && autorizado(req.user, req.companyId, ['nominas:read']);
    sendOk(res, await listarMovimientos(req.companyId!, req.query.cuentaId as string | undefined, pagina, puedeNominas));
  }),

  // Patron Quipu: validar conciliacion movimiento<->factura = cobro contabilizado.
  // B9-5-02: con el usuario, para que el cobro y la auditoria digan quien lo hizo (esta ruta es solo de ventas).
  conciliarConFactura: asyncHandler(async (req, res) => {
    const facturaId = String(req.body?.facturaId ?? '');
    if (!facturaId) throw badRequest('facturaId obligatorio.');
    sendOk(res, await conciliarMovimientoConFactura(req.companyId!, req.params.movId, facturaId, 'INGRESO', req.user?.userId), undefined, 201);
  }),

  // Patron Quipu: conciliar movimiento sin documento contra cuenta (555 por defecto).
  conciliarConCuenta: asyncHandler(async (req, res) => {
    const subcuenta = req.body?.subcuenta ? String(req.body.subcuenta) : undefined;
    const concepto = req.body?.concepto ? String(req.body.concepto) : undefined;
    sendOk(res, await conciliarMovimientoConCuenta(req.companyId!, req.params.movId, subcuenta, concepto, req.user?.userId), undefined, 201);
  }),

  // Deshace la conciliacion contra cuenta: { fecha? } de anulacion si el mes del asiento esta cerrado.
  desconciliarConCuenta: asyncHandler(async (req, res) => {
    const fecha = req.body?.fecha ? String(req.body.fecha) : undefined;
    sendOk(res, await desconciliarMovimientoConCuenta(req.companyId!, req.params.movId, req.user?.userId || 'unknown', { fecha }));
  }),
};
