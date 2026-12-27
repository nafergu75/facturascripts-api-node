import { asyncHandler } from '../utils/async-handler';
import { sendMessage, sendOk } from '../utils/response';
import { cambiosDeLegalConfig, legalConfigService } from '../services/legalConfig.service';
import { registrarAuditoria } from '../services/auditoria.service';
import { autorizado } from '../services/rbac.service';

/** Rutas montadas bajo /companies/:companyId/legal-config (companyScope puebla req.companyId). */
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
    await registrarAuditoria({
      userId: req.user!.userId,
      companyId: req.companyId,
      action: 'UPDATE_LEGAL_CONFIG',
      resourceType: 'LEGAL_CONFIG',
      resourceId: cfg.id,
      // B9-5-06: que campos cambiaron, con su antes y su despues (no viaja en la respuesta).
      meta: cambiosDeLegalConfig(cfg) as Record<string, unknown> | undefined,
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
    await legalConfigService.guardarLogo(req.companyId!, req.file?.buffer);
    await registrarAuditoria({
      userId: req.user!.userId,
      companyId: req.companyId,
      action: 'UPDATE_COMPANY_LOGO',
      resourceType: 'LEGAL_CONFIG',
      resourceId: req.companyId!,
    });
    sendMessage(res, 'Logo guardado.');
  }),

  /** DELETE /logo — quita el logo. */
  borrarLogo: asyncHandler(async (req, res) => {
    if (await legalConfigService.borrarLogo(req.companyId!)) {
      await registrarAuditoria({
        userId: req.user!.userId,
        companyId: req.companyId,
        action: 'DELETE_COMPANY_LOGO',
        resourceType: 'LEGAL_CONFIG',
        resourceId: req.companyId!,
      });
    }
    sendMessage(res, 'Logo eliminado.');
  }),
};
