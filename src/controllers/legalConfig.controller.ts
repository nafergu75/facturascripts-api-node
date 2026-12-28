import { asyncHandler } from '../utils/async-handler';
import { sendMessage, sendOk } from '../utils/response';
import { legalConfigService } from '../services/legalConfig.service';
import { autorizado } from '../services/rbac.service';

/**
 * Rutas montadas bajo /companies/:companyId/legal-config (companyScope puebla req.companyId).
 * D37: el rastro de cada cambio lo graba el servicio dentro de su transaccion.
 */
export const legalConfigController = {
  obtener: asyncHandler(async (req, res) => {
    sendOk(res, await legalConfigService.obtener(req.companyId!));
  }),

  actualizar: asyncHandler(async (req, res) => {
    // Cambiar el NIF con facturas emitidas es cosa del administrador de la empresa (P10).
    const cfg = await legalConfigService.actualizar(req.companyId!, req.body ?? {}, {
      userId: req.user!.userId,
      esAdministrador: autorizado(req.user!, req.companyId, ['admin:empresa']),
      // Solo el admin global ve que otra empresa tiene el NIF (AUTZB-02).
      esAdminGlobal: req.user!.esAdminGlobal === true,
    });
    sendOk(res, cfg);
  }),

  /** GET /logo — la imagen del logo (404 si no hay). */
  obtenerLogo: asyncHandler(async (req, res) => {
    const logo = await legalConfigService.obtenerLogo(req.companyId!);
    if (!logo) {
      res.status(404).json({ message: 'La empresa no tiene logo.' });
      return;
    }
    res.setHeader('Content-Type', logo.mime);
    res.setHeader('Cache-Control', 'private, no-cache');
    res.send(logo.bytes);
  }),

  /** PUT /logo — sube o cambia el logo (campo de formulario "logo"). */
  guardarLogo: asyncHandler(async (req, res) => {
    await legalConfigService.guardarLogo(req.companyId!, req.file?.buffer, { userId: req.user!.userId });
    sendMessage(res, 'Logo guardado.');
  }),

  /** DELETE /logo — quita el logo. */
  borrarLogo: asyncHandler(async (req, res) => {
    await legalConfigService.borrarLogo(req.companyId!, { userId: req.user!.userId });
    sendMessage(res, 'Logo eliminado.');
  }),
};
