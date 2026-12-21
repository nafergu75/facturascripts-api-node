import { asyncHandler } from '../utils/async-handler';
import { badRequest } from '../utils/http-errors';
import { sendOk } from '../utils/response';
import { annualAccountsService } from '../services/annualAccountsService';
import { fiscalYearsService } from '../services/fiscalYears.service';
import { assertAccesoEmpresa, leerArtefacto } from '../services/registroMercantil.helpers';
import { registrarAuditoria } from '../services/auditoria.service';
import { ModeloCuentas } from '../domain/registroMercantil.model';
import { comprobarFechaPresentacion, esquemaPresentacionCuentas, leerPresentacion } from '../domain/presentacionRegistro';

export const annualAccountsController = {
  // POST /fiscal-years/:fyId/annual-accounts/generate  body: { modelo?: 'NORMAL'|'ABREVIADO'|'PYME' }
  generar: asyncHandler(async (req, res) => {
    const fy = await fiscalYearsService.obtener(req.params.fyId);
    assertAccesoEmpresa(req.user, fy.companyId);
    const modelo = (((req.body ?? {}) as { modelo?: ModeloCuentas }).modelo ?? 'PYME') as ModeloCuentas;
    const cuenta = await annualAccountsService.generar(fy.id, modelo);
    await registrarAuditoria({ userId: req.user!.userId, companyId: fy.companyId, action: 'GENERATE_ANNUAL_ACCOUNTS', resourceType: 'ANNUAL_ACCOUNTS', resourceId: cuenta.accountId, meta: { modelo, status: cuenta.status, bloqueos: cuenta.bloqueos.length } });
    sendOk(res, cuenta, undefined, 201);
  }),

  // GET /fiscal-years/:fyId/memoria -> notas del ejercicio, memoria y pendientes
  memoria: asyncHandler(async (req, res) => {
    const fy = await fiscalYearsService.obtener(req.params.fyId);
    assertAccesoEmpresa(req.user, fy.companyId);
    sendOk(res, await annualAccountsService.obtenerMemoria(fy.id));
  }),

  // PUT /fiscal-years/:fyId/memoria
  guardarMemoria: asyncHandler(async (req, res) => {
    const fy = await fiscalYearsService.obtener(req.params.fyId);
    assertAccesoEmpresa(req.user, fy.companyId);
    const r = await annualAccountsService.guardarNotasMemoria(fy.id, (req.body ?? {}) as Record<string, unknown>);
    await registrarAuditoria({ userId: req.user!.userId, companyId: fy.companyId, action: 'UPDATE_MEMORIA_NOTES', resourceType: 'FISCAL_YEAR', resourceId: fy.id });
    sendOk(res, r);
  }),

  // GET /fiscal-years/:fyId/annual-accounts
  listar: asyncHandler(async (req, res) => {
    const fy = await fiscalYearsService.obtener(req.params.fyId);
    assertAccesoEmpresa(req.user, fy.companyId);
    sendOk(res, await annualAccountsService.listar(fy.id));
  }),

  // GET /annual-accounts/:id/download
  descargar: asyncHandler(async (req, res) => {
    const c = await annualAccountsService.obtener(req.params.id);
    assertAccesoEmpresa(req.user, c.companyId);
    const buf = await leerArtefacto(c.filePath);
    await registrarAuditoria({ userId: req.user!.userId, companyId: c.companyId, action: 'DOWNLOAD_ANNUAL_ACCOUNTS', resourceType: 'ANNUAL_ACCOUNTS', resourceId: c.id });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="cuentas-anuales-${c.id}.pdf"`);
    res.send(buf);
  }),

  // GET /annual-accounts/:id/xbrl  (para importar en el programa D2)
  descargarXbrl: asyncHandler(async (req, res) => {
    const c = await annualAccountsService.obtener(req.params.id);
    assertAccesoEmpresa(req.user, c.companyId);
    const x = await annualAccountsService.obtenerXbrl(c.id);
    await registrarAuditoria({ userId: req.user!.userId, companyId: c.companyId, action: 'DOWNLOAD_ANNUAL_ACCOUNTS_XBRL', resourceType: 'ANNUAL_ACCOUNTS', resourceId: c.id });
    res.setHeader('Content-Type', 'application/xml; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${x.nombre}"`);
    res.send(x.xml);
  }),

  // POST /annual-accounts/:id/filing
  filing: asyncHandler(async (req, res) => {
    const c = await annualAccountsService.obtener(req.params.id);
    assertAccesoEmpresa(req.user, c.companyId);
    const datos = leerPresentacion(esquemaPresentacionCuentas, req.body);
    comprobarFechaPresentacion(datos.filedAt, await fiscalYearsService.obtener(c.fiscalYearId));
    const actualizado = await annualAccountsService.registrarPresentacion(c.id, datos);
    await registrarAuditoria({ userId: req.user!.userId, companyId: c.companyId, action: 'FILE_ANNUAL_ACCOUNTS', resourceType: 'ANNUAL_ACCOUNTS', resourceId: c.id });
    sendOk(res, actualizado);
  }),

  // POST /annual-accounts/:id/forzar-lista  body: { confirmo: true }  (admin:empresa)
  // Marca como lista una version en borrador por la memoria incompleta; lo asume quien la marca.
  forzarLista: asyncHandler(async (req, res) => {
    const c = await annualAccountsService.obtener(req.params.id);
    assertAccesoEmpresa(req.user, c.companyId);
    if (((req.body ?? {}) as { confirmo?: unknown }).confirmo !== true) {
      throw badRequest('Confirma que revisas tú la memoria: la aplicación no comprueba que esté completa.', { campo: 'confirmo' });
    }
    const r = await annualAccountsService.forzarLista(c.id, req.user!.userId);
    await registrarAuditoria({
      userId: req.user!.userId,
      companyId: c.companyId,
      action: 'FORCE_READY_ANNUAL_ACCOUNTS',
      resourceType: 'ANNUAL_ACCOUNTS',
      resourceId: c.id,
      meta: { version: c.version, bloqueosAsumidos: r.bloqueos },
    });
    sendOk(res, r.cuentas);
  }),

  // POST /annual-accounts/:id/resolution  body: { status: 'APROBADO'|'DEFECTOS'|'RECHAZADO' }
  resolution: asyncHandler(async (req, res) => {
    const c = await annualAccountsService.obtener(req.params.id);
    assertAccesoEmpresa(req.user, c.companyId);
    const status = String(((req.body ?? {}) as { status?: string }).status ?? '');
    const actualizado = await annualAccountsService.registrarResolucion(c.id, status);
    await registrarAuditoria({ userId: req.user!.userId, companyId: c.companyId, action: 'RESOLVE_ANNUAL_ACCOUNTS', resourceType: 'ANNUAL_ACCOUNTS', resourceId: c.id, meta: { status } });
    sendOk(res, actualizado);
  }),
};
