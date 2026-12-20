import { asyncHandler } from '../utils/async-handler';
import { sendOk } from '../utils/response';
import { prisma } from '../config/database';
import {
  cambiarInterruptorRed,
  estadoRedEmpresa,
  fijarExclusion,
  INICIO_RESTO,
  INICIO_SOCIEDADES,
  leerExclusion,
  leerInterruptorRed,
  type EstadoInterruptor,
} from '../services/verifactu/redSeguridad';
import { borrarCertificado, subirCertificado } from '../services/verifactu/certificado.service';
import { probarConexion } from '../services/verifactu/conexion.service';
import { configuracionVerifactu } from '../services/verifactu/configuracion.service';
import { enviarPendientes } from '../services/verifactu/envio.service';
import { dispararEnvio, PRESUPUESTO_CRON_MS, resumenSinDatos } from '../services/verifactu/disparoEnvio';
import { estadoEnvios, reintentarEnvios } from '../services/verifactu/estadoEnvios.service';
import { autorizado } from '../services/rbac.service';
import { exigirSecretoCron } from '../utils/cronSecreto';

/** Estado del interruptor con el email de quien lo cambio (no su id). */
async function conQuien(estado: EstadoInterruptor) {
  const quien = estado.cambiadoPor
    ? await prisma.user.findUnique({ where: { id: estado.cambiadoPor }, select: { email: true } })
    : null;
  // Fechas legales (plazos.ts): la pantalla de Administración no las escribe a mano.
  return { ...estado, cambiadoPor: quien?.email ?? null, inicioSociedades: INICIO_SOCIEDADES, inicioResto: INICIO_RESTO };
}

export const verifactuController = {
  /** GET /companies/:companyId/verifactu/configuracion (administrador de la empresa): la pantalla Configuracion > VERI*FACTU. */
  configuracion: asyncHandler(async (req, res) => {
    sendOk(res, await configuracionVerifactu(req.companyId!));
  }),

  /**
   * PUT /companies/:companyId/verifactu/certificado (config:write), multipart:
   * `certificado` (el .pfx/.p12), `contrasena` y, si el titular no es la
   * empresa, `actuaComo` (APODERADO | COLABORADOR). Nunca devuelve el
   * certificado ni la contraseña.
   */
  subirCertificado: asyncHandler(async (req, res) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    sendOk(res, await subirCertificado(req.companyId!, req.user!.userId, { pfx: req.file?.buffer, contrasena: b.contrasena, actuaComo: b.actuaComo }));
  }),

  /** DELETE /companies/:companyId/verifactu/certificado (config:write). Con VERI*FACTU activo, 409. */
  borrarCertificado: asyncHandler(async (req, res) => {
    sendOk(res, await borrarCertificado(req.companyId!, req.user!.userId));
  }),

  /**
   * POST /companies/:companyId/verifactu/certificado/probar (config:write).
   * Siempre contra el entorno de pruebas de la AEAT en esta fase: se ignora
   * cualquier entorno del cuerpo. Una conexion fallida tambien da 200 (ok:false).
   */
  probarConexion: asyncHandler(async (req, res) => {
    sendOk(res, { resultado: await probarConexion(req.companyId!, req.user!.userId) });
  }),

  /**
   * GET /companies/:companyId/verifactu/envios (ventas:read): como van los
   * envios a la AEAT, por entorno, y si quien pregunta puede «Reintentar»
   * (config:write). Sin XML ni datos de clientes.
   *
   * Si hay registros esperando y nada los para, de paso lanza el envio de la
   * empresa en segundo plano: las pantallas de ventas leen esta ruta, asi que
   * mientras alguien usa la app los reintentos no dependen solo del cron. No
   * sustituye al planificador externo de /cron/verifactu-envio (art. 16.4:
   * un reintento por hora como minimo durante una incidencia).
   */
  envios: asyncHandler(async (req, res) => {
    const estado = await estadoEnvios(req.companyId!, autorizado(req.user!, req.companyId, ['config:write']));
    if (estado.entornos.some((e) => e.pendientes > 0 && e.motivoParado === null)) dispararEnvio(req.companyId!);
    sendOk(res, estado);
  }),

  /**
   * POST /companies/:companyId/verifactu/envios/reintentar (config:write): los
   * registros parados por un rechazo del envio vuelven a la cola y se envian en
   * segundo plano. Una vez por minuto y empresa (429 con esperarSegundos).
   */
  reintentarEnvios: asyncHandler(async (req, res) => {
    const r = await reintentarEnvios(req.companyId!, req.user!.userId);
    dispararEnvio(req.companyId!);
    sendOk(res, r);
  }),

  /**
   * GET y POST /cron/verifactu-envio (Bearer CRON_SECRET): envia lo pendiente
   * de todas las empresas. Responde el resumen sin ids de empresa.
   */
  cronEnvio: asyncHandler(async (req, res) => {
    exigirSecretoCron(req);
    sendOk(res, resumenSinDatos(await enviarPendientes({ presupuestoMs: PRESUPUESTO_CRON_MS })));
  }),

  /** GET /companies/:companyId/verifactu/red-seguridad: si la red bloquea la emision y el aviso previo. */
  estadoRedEmpresa: asyncHandler(async (req, res) => {
    sendOk(res, await estadoRedEmpresa(req.companyId!));
  }),

  /** GET /companies/:companyId/verifactu/exclusion (administrador de la empresa). */
  leerExclusion: asyncHandler(async (req, res) => {
    sendOk(res, await leerExclusion(req.companyId!));
  }),

  /**
   * PUT /companies/:companyId/verifactu/exclusion (administrador de la empresa).
   * { motivoExclusion: 'SII' | 'FORAL' | null, motivo }. La auditoria va dentro del servicio.
   */
  fijarExclusion: asyncHandler(async (req, res) => {
    const b = req.body ?? {};
    sendOk(res, await fijarExclusion(req.companyId!, req.user!.userId, { motivoExclusion: b.motivoExclusion, motivo: b.motivo }));
  }),

  /** GET /admin/verifactu/red-seguridad (solo administrador global). */
  leerInterruptor: asyncHandler(async (_req, res) => {
    sendOk(res, await conQuien(await leerInterruptorRed()));
  }),

  /**
   * PUT /admin/verifactu/red-seguridad (solo administrador global).
   * { activa: false, referenciaBoe: 'BOE-A-AAAA-NNNNN', motivo } o { activa: true, motivo? }.
   * La auditoria va dentro del servicio, en la misma transaccion que el cambio.
   */
  cambiarInterruptor: asyncHandler(async (req, res) => {
    const b = req.body ?? {};
    sendOk(res, await conQuien(await cambiarInterruptorRed(req.user!.userId, { activa: b.activa, referenciaBoe: b.referenciaBoe, motivo: b.motivo })));
  }),
};
