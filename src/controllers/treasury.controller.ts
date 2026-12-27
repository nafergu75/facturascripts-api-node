import { asyncHandler } from '../utils/async-handler';
import { sendOk } from '../utils/response';
import { treasuryService } from '../services/treasury.service';
import { importarExtractoArchivo } from '../services/bancos.service';
import { badRequest } from '../utils/http-errors';
import { parseSkipTake, TOPE_MOVIMIENTOS } from '../utils/skipTake';
import { autorizado } from '../services/rbac.service';
import { enmascararIban, enmascararIbanEnNombre } from '../utils/iban';
import { registrarAuditoria } from '../services/auditoria.service';

/**
 * B9-5-05: rastro del alta (o de la reactivacion) de una cuenta bancaria de la empresa,
 * con el IBAN tapado. Lo usan las dos rutas que dan de alta (tesoreria y bancos).
 */
export async function auditarAltaCuentaBancaria(
  req: { user?: { userId: string }; companyId?: string },
  cuenta: { id: string; iban: string; subcuentaCodigo?: string | null; bancoNombre?: string | null; reactivada?: boolean },
): Promise<void> {
  await registrarAuditoria({
    userId: req.user?.userId || 'unknown',
    companyId: req.companyId,
    action: cuenta.reactivada ? 'CUENTA_BANCARIA_REACTIVADA' : 'CUENTA_BANCARIA_ALTA',
    resourceType: 'BankAccount',
    resourceId: cuenta.id,
    meta: { iban: enmascararIban(cuenta.iban), subcuentaCodigo: cuenta.subcuentaCodigo ?? null, bancoNombre: cuenta.bancoNombre ?? null },
  });
}

/**
 * B9-5-10: rastro de una importacion de movimientos del banco (CSV pegado o fichero) ya
 * guardada: quien, en que cuenta y cuantos entraron. La vista previa no pasa por aqui.
 */
export async function auditarImportacionExtracto(
  req: { user?: { userId: string }; companyId?: string },
  cuentaId: string,
  meta: Record<string, unknown>,
): Promise<void> {
  await registrarAuditoria({
    userId: req.user?.userId || 'unknown',
    companyId: req.companyId,
    action: 'IMPORTAR_EXTRACTO',
    resourceType: 'BankAccount',
    resourceId: cuentaId,
    meta,
  });
}

export const treasuryController = {
  resumen: asyncHandler(async (req, res) => {
    // Listado: el IBAN siempre tapado (bloque 7, A2). El servicio lo da entero porque Carmen filtra por el.
    const r = await treasuryService.obtenerResumen(req.companyId!);
    sendOk(res, { ...r, cuentas: r.cuentas.map((c) => ({ ...c, iban: enmascararIban(c.iban) })) });
  }),

  listarCuentas: asyncHandler(async (req, res) => {
    // El IBAN entero solo para quien da de alta y cambia las cuentas (admin:empresa): comprueba lo que tecleo.
    const cuentas = await treasuryService.listarCuentasBancarias(req.companyId!);
    const entero = !!req.user && autorizado(req.user, req.companyId, ['admin:empresa']);
    sendOk(res, entero ? cuentas : cuentas.map((c) => ({ ...c, iban: enmascararIban(c.iban) })));
  }),

  // Subcuenta 572 que se propone para una cuenta nueva y las del plan que aun no tienen cuenta.
  subcuentaPropuesta: asyncHandler(async (req, res) => {
    sendOk(res, await treasuryService.subcuentaPropuesta(req.companyId!));
  }),

  crearCuenta: asyncHandler(async (req, res) => {
    const cuenta = await treasuryService.crearCuentaBancaria(req.companyId!, req.body ?? {});
    await auditarAltaCuentaBancaria(req, cuenta);
    sendOk(res, cuenta, undefined, 201);
  }),

  // Cambia la subcuenta 572 de una cuenta (solo si la de antes no tiene saldo).
  cambiarSubcuenta: asyncHandler(async (req, res) => {
    sendOk(res, await treasuryService.cambiarSubcuentaCuentaBancaria(req.companyId!, req.params.accountId, req.body ?? {}, req.user?.userId || 'unknown'));
  }),

  listarMovimientos: asyncHandler(async (req, res) => {
    const estado = req.query.estado ? String(req.query.estado) : undefined;
    // CAL-13: sigue siendo un array (la conciliacion lo espera asi), con tope: ?skip=&take=, 1000 como mucho.
    const pagina = parseSkipTake(req.query, { takePorDefecto: TOPE_MOVIMIENTOS, takeMaximo: TOPE_MOVIMIENTOS });
    sendOk(res, await treasuryService.listarMovimientos(req.companyId!, req.params.accountId, estado, pagina));
  }),

  subirExtracto: asyncHandler(async (req, res) => {
    const r = await treasuryService.subirExtracto(req.companyId!, req.params.accountId, req.body?.contenidoCSV);
    await auditarImportacionExtracto(req, req.params.accountId, { via: 'csv', importados: r.movimientosCreados });
    sendOk(res, r, undefined, 201);
  }),

  subirExtractoArchivo: asyncHandler(async (req, res) => {
    const archivo = (req as unknown as { file?: { buffer: Buffer; originalname: string } }).file;
    if (!archivo) throw badRequest('Adjunta el extracto en el campo "archivo".');
    const vistaPrevia = ['1', 'true', 'si'].includes(String(req.query.vistaPrevia ?? ''));
    const r = await importarExtractoArchivo(req.companyId!, req.params.accountId, archivo.buffer, archivo.originalname, { vistaPrevia });
    if (!vistaPrevia) {
      const { formato, total, desde, hasta, repetidos, anteriores } = r;
      const importados = 'importados' in r ? r.importados : undefined;
      await auditarImportacionExtracto(req, req.params.accountId, {
        via: 'archivo',
        archivo: enmascararIbanEnNombre(archivo.originalname).slice(0, 200),
        formato,
        total,
        importados,
        repetidos,
        anteriores,
        desde: desde ?? null,
        hasta: hasta ?? null,
      });
    }
    sendOk(res, r, undefined, vistaPrevia ? 200 : 201);
  }),

  conciliar: asyncHandler(async (req, res) => {
    const { tipoOrigen, origenId } = req.body ?? {};
    sendOk(res, await treasuryService.conciliarMovimiento(req.companyId!, req.params.movementId, tipoOrigen, origenId, req.user?.userId), undefined, 201);
  }),

  // Asientos que ya recogen el movimiento y facturas pendientes que encajan (?buscar= por numero o nombre).
  propuestas: asyncHandler(async (req, res) => {
    sendOk(res, await treasuryService.propuestasDeMovimiento(req.companyId!, req.params.movementId, req.query.buscar));
  }),

  // Deshace la conciliacion con un asiento o contra una cuenta: { fecha? } de anulacion si el mes esta cerrado.
  deshacer: asyncHandler(async (req, res) => {
    const fecha = req.body?.fecha ? String(req.body.fecha) : undefined;
    sendOk(res, await treasuryService.deshacerConciliacion(req.companyId!, req.params.movementId, req.user?.userId, fecha));
  }),
};
