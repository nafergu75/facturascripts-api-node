import { asyncHandler } from '../utils/async-handler';
import { authService } from '../services/auth.service';
import { sendOk } from '../utils/response';
import { registrarAuditoria } from '../services/auditoria.service';
import { reservaDe } from '../middleware/rate-limit.middleware';
import { CAMBIO_USUARIO, LOGIN_CUENTA, LOGIN_CUENTA_IP } from '../services/limite-compartido.service';

export const authController = {
  health: asyncHandler(async (_req, res) => {
    res.status(200).json({ ok: true, service: 'auth', status: 'up' });
  }),

  login: asyncHandler(async (req, res) => {
    // ip y reserva del limite por cuenta: el servicio registra los fallos y
    // devuelve la reserva si la contrasena es buena (CFG-09, AUT-03).
    const tokens = await authService.login(req.body, {
      ip: req.ip,
      reserva: reservaDe(res, LOGIN_CUENTA.ambito),
      reservaIp: reservaDe(res, LOGIN_CUENTA_IP.ambito),
    });
    // Auditoria de acceso (Seccion 6): LOGIN.
    await registrarAuditoria({
      userId: tokens.user.id,
      companyId: tokens.empresaSeleccionada,
      action: 'LOGIN',
      resourceType: 'AUTH',
      resourceId: tokens.user.id,
      meta: {
        email: tokens.user.email,
        esAdminGlobal: tokens.user.esAdminGlobal,
        empresaSeleccionada: tokens.empresaSeleccionada,
        debeCambiarContrasena: tokens.user.debeCambiarContrasena,
      },
    });
    sendOk(res, tokens);
  }),

  /** GET /auth/me — usuario y permisos actuales de la sesion. */
  me: asyncHandler(async (req, res) => {
    sendOk(res, await authService.me(req.user!.userId));
  }),

  /**
   * POST /auth/cambiar-contrasena — el usuario cambia la suya (tambien la
   * provisional). Devuelve tokens nuevos: no-store para que nada los guarde.
   */
  cambiarContrasena: asyncHandler(async (req, res) => {
    const userId = req.user!.userId;
    const { actual, nueva } = req.body as { actual: string; nueva: string };
    const { eraProvisional, ...resultado } = await authService.cambiarContrasena(userId, actual, nueva, reservaDe(res, CAMBIO_USUARIO.ambito));
    // Solo que se cambio y si era la provisional: nunca ninguna de las dos contrasenas.
    await registrarAuditoria({
      userId,
      action: 'CAMBIAR_CONTRASENA_PROPIA',
      resourceType: 'USUARIO',
      resourceId: userId,
      meta: { eraProvisional },
    });
    res.setHeader('Cache-Control', 'no-store');
    sendOk(res, resultado);
  }),

  refresh: asyncHandler(async (req, res) => {
    const tokens = await authService.refresh(req.body?.refreshToken);
    sendOk(res, tokens);
  }),

  logout: asyncHandler(async (req, res) => {
    // Con el refresh token, con el de acceso (cabecera Authorization) o con los dos.
    const cabecera = req.header('authorization') ?? '';
    const acceso = /^Bearer\s+(.+)$/i.exec(cabecera)?.[1];
    await authService.logout(req.body?.refreshToken, acceso);
    sendOk(res, { ok: true });
  }),

  devLogin: asyncHandler(async (req, res) => {
    const tokens = await authService.devLogin();
    res.status(200).json(tokens);
  }),
};
