import { asyncHandler } from '../utils/async-handler';
import { sendOk } from '../utils/response';
import { badRequest } from '../utils/http-errors';
import { parseSkipTake, TOPE_MOVIMIENTOS } from '../utils/skipTake';
import { importarMovimientosDesdeCSV, listarCuentasBancarias, listarMovimientos } from '../services/bancos.service';
import { treasuryService } from '../services/treasury.service';
import {
  conciliarMovimientoConFactura,
  conciliarMovimientoConCuenta,
  desconciliarMovimientoConCuenta,
} from '../services/conciliacionConfirmar.service';

export const bancosController = {
  listarCuentas: asyncHandler(async (req, res) => {
    sendOk(res, await listarCuentasBancarias(req.companyId!));
  }),
  // Mismo alta que Tesoreria > Cuentas bancarias (POST /treasury/bank-accounts): IBAN
  // comprobado, sin repetidos y con su subcuenta 572 (la indicada o la siguiente libre).
  crearCuenta: asyncHandler(async (req, res) => {
    const { iban, bancoNombre, bic, subcuentaCodigo, saldoInicial, moneda } = req.body ?? {};
    sendOk(res, await treasuryService.crearCuentaBancaria(req.companyId!, { iban, bancoNombre, bic, subcuentaCodigo, saldoInicial, moneda }), undefined, 201);
  }),
  importarCsv: asyncHandler(async (req, res) => {
    const csv = typeof req.body === 'string' ? req.body : (req.body?.csv as string);
    if (!csv) throw badRequest('Envia el contenido CSV (texto) en el cuerpo o en { csv }.');
    const movs = await importarMovimientosDesdeCSV(req.companyId!, req.params.cuentaId, csv);
    sendOk(res, { importados: movs.length, movimientos: movs }, undefined, 201);
  }),
  listarMovs: asyncHandler(async (req, res) => {
    // CAL-13: la lista sigue siendo un array, pero con tope (?skip=&take=, 1000 como mucho).
    const pagina = parseSkipTake(req.query, { takePorDefecto: TOPE_MOVIMIENTOS, takeMaximo: TOPE_MOVIMIENTOS });
    sendOk(res, await listarMovimientos(req.companyId!, req.query.cuentaId as string | undefined, pagina));
  }),

  // Patron Quipu: validar conciliacion movimiento<->factura = cobro contabilizado.
  conciliarConFactura: asyncHandler(async (req, res) => {
    const facturaId = String(req.body?.facturaId ?? '');
    if (!facturaId) throw badRequest('facturaId obligatorio.');
    sendOk(res, await conciliarMovimientoConFactura(req.companyId!, req.params.movId, facturaId), undefined, 201);
  }),

  // Patron Quipu: conciliar movimiento sin documento contra cuenta (555 por defecto).
  conciliarConCuenta: asyncHandler(async (req, res) => {
    const subcuenta = req.body?.subcuenta ? String(req.body.subcuenta) : undefined;
    const concepto = req.body?.concepto ? String(req.body.concepto) : undefined;
    sendOk(res, await conciliarMovimientoConCuenta(req.companyId!, req.params.movId, subcuenta, concepto), undefined, 201);
  }),

  // Deshace la conciliacion contra cuenta: { fecha? } de anulacion si el mes del asiento esta cerrado.
  desconciliarConCuenta: asyncHandler(async (req, res) => {
    const fecha = req.body?.fecha ? String(req.body.fecha) : undefined;
    sendOk(res, await desconciliarMovimientoConCuenta(req.companyId!, req.params.movId, req.user?.userId || 'unknown', { fecha }));
  }),
};
