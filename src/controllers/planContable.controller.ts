import { asyncHandler } from '../utils/async-handler';
import { PGC_BASE } from '../domain/pgc-model';
import { sendMessage, sendOk } from '../utils/response';
import { badRequest, notFound } from '../utils/http-errors';
import {
  actualizarSubcuentaEmpresa,
  crearSubcuentaEmpresa,
  crearSubcuentaGastoEmpresa,
  desactivarSubcuentaEmpresa,
  listarCuentasBase,
  listarGruposBase,
  listarSubcuentasEmpresa,
  listarSubgruposBase,
} from '../services/planContable.service';

export const planContableController = {
  // --- Plan base (lectura, sin empresa) ---
  grupos: asyncHandler(async (_req, res) => sendOk(res, listarGruposBase())),
  subgrupos: asyncHandler(async (_req, res) => sendOk(res, listarSubgruposBase())),
  cuentas: asyncHandler(async (_req, res) => sendOk(res, listarCuentasBase())),
  /**
   * Plan base completo en una lista plana (grupos, subgrupos y cuentas), que es
   * lo que pinta la pantalla Plan contable. Antes la pantalla pedia /todo y la
   * ruta no existia: 404.
   */
  todo: asyncHandler(async (_req, res) => sendOk(res, PGC_BASE)),

  // --- Subcuentas por empresa ---
  listarSubcuentas: asyncHandler(async (req, res) => {
    sendOk(res, await listarSubcuentasEmpresa(req.companyId!));
  }),
  crearSubcuenta: asyncHandler(async (req, res) => {
    if (!req.body?.codigo || !req.body?.cuentaBaseCodigo) {
      throw badRequest('codigo y cuentaBaseCodigo son obligatorios.');
    }
    const sub = await crearSubcuentaEmpresa(req.companyId!, {
      codigo: req.body.codigo,
      nombre: req.body.nombre ?? '',
      cuentaBaseCodigo: req.body.cuentaBaseCodigo,
      activa: req.body.activa ?? true,
      analitica: req.body.analitica,
    }, { userId: req.user!.userId, action: 'CREATE_SUBCUENTA' }); // D37: el rastro lo graba el servicio, en su transacción.
    sendOk(res, sub, undefined, 201);
  }),
  // Alta rapida de subcuenta de GASTO (concreta el gasto, ej. 'Luz oficina').
  crearSubcuentaGasto: asyncHandler(async (req, res) => {
    const b = req.body ?? {};
    if (!b.cuentaBaseCodigo || !b.nombre) throw badRequest('cuentaBaseCodigo y nombre son obligatorios.');
    // D37: el rastro (CREATE_SUBCUENTA_GASTO) lo graba el servicio, en su transacción.
    const sub = await crearSubcuentaGastoEmpresa(req.companyId!, String(b.cuentaBaseCodigo), String(b.nombre), b.sufijoOpcional ? String(b.sufijoOpcional) : undefined, req.user!.userId);
    sendOk(res, sub, undefined, 201);
  }),
  actualizarSubcuenta: asyncHandler(async (req, res) => {
    // D37: el rastro (UPDATE_SUBCUENTA) lo graba el servicio, en su transacción.
    const sub = await actualizarSubcuentaEmpresa(req.companyId!, req.params.id, req.body, req.user!.userId);
    if (!sub) throw notFound('Subcuenta no encontrada.');
    sendOk(res, sub);
  }),
  desactivarSubcuenta: asyncHandler(async (req, res) => {
    // D37: el rastro (DESACTIVAR_SUBCUENTA) lo graba el servicio, en su transacción.
    const ok = await desactivarSubcuentaEmpresa(req.companyId!, req.params.id, req.user!.userId);
    if (!ok) throw notFound('Subcuenta no encontrada.');
    sendMessage(res, 'Subcuenta desactivada');
  }),
};
