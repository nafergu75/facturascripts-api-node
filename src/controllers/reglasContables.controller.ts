import { asyncHandler } from '../utils/async-handler';
import { sendOk } from '../utils/response';
import { badRequest } from '../utils/http-errors';
import { cambiarLongitudSubcuentas, estadoLongitudSubcuentas, obtenerReglas, guardarReglas } from '../services/reglasContables.service';
import { registrarAuditoria } from '../services/auditoria.service';
import { z } from 'zod';
import type { ReglasContablesEmpresa } from '../domain/reglas-contables.model';
import type { CuentasNominas } from '../domain/nominas.model';
import { errorDeValidacion } from '../utils/zod-errores';

// AUTZB-07: el PUT solo admite las claves de ReglasContablesEmpresa, con
// subcuentas de solo cifras (antes se fusionaba cualquier clave en el JSON).
const subcuenta = z.string().regex(/^\d{1,12}$/);
const porClave = z.record(z.string().min(1), subcuenta);
const porTipo = z.record(z.string().regex(/^\d+(\.\d+)?$/), subcuenta);
const CLAVES_NOMINAS: Record<keyof CuentasNominas, true> = {
  sueldos: true, indemnizaciones: true, ssEmpresa: true, otrosGastosSociales: true, ssAcreedora: true, irpfTrabajo: true,
  remuneracionesPendientes: true, embargos: true, anticipos: true, otrasDeducciones: true, dietas: true, ssDeudoraIt: true, caja: true,
};
const camposReglas = {
  cuentasVentasPorFamilia: porClave.optional(),
  cuentasComprasPorFamilia: porClave.optional(),
  cuentasIvaRepercutidoPorTipo: porTipo.optional(),
  cuentasIvaSoportadoPorTipo: porTipo.optional(),
  cuentasTesoreriaPorFormaPago: porClave.optional(),
  cuentasRecargoEquivalenciaPorTipo: porTipo.optional(),
  cuentaVentasPorDefecto: subcuenta.optional(),
  cuentaComprasPorDefecto: subcuenta.optional(),
  cuentaClientesPorDefecto: subcuenta.optional(),
  cuentaProveedoresPorDefecto: subcuenta.optional(),
  cuentaTesoreriaPorDefecto: subcuenta.optional(),
  cuentaRetencionesProfesionales: subcuenta.optional(),
  cuentaRetencionesSoportadas: subcuenta.optional(),
  nominas: z.record(z.string(), subcuenta).refine((o) => Object.keys(o).every((k) => k in CLAVES_NOMINAS)).optional(),
  // La comprueba comprobarCambioLongitud (7-10 y sin subcuentas asignadas), con sus mensajes.
  longitudSubcuentas: z.unknown().optional(),
};
// Si ReglasContablesEmpresa gana una clave, esto deja de compilar hasta añadirla arriba.
const _todasLasClaves: Record<keyof ReglasContablesEmpresa, unknown> = camposReglas;
void _todasLasClaves;
const esquemaReglas = z.object(camposReglas).strict();
const TEXTO_SUBCUENTAS = 'Las subcuentas tienen que ser códigos del plan contable (solo cifras).';
const mensajesReglas: Record<string, string> = Object.fromEntries(Object.keys(camposReglas).map((k) => [k, TEXTO_SUBCUENTAS]));
mensajesReglas.nominas = 'Las cuentas de nóminas solo admiten sus claves conocidas, con códigos de solo cifras.';

export const reglasContablesController = {
  // GET /companies/:companyId/reglas-contables
  get: asyncHandler(async (req, res) => {
    sendOk(res, await obtenerReglas(req.companyId!));
  }),

  // PUT /companies/:companyId/reglas-contables
  put: asyncHandler(async (req, res) => {
    if (typeof req.body !== 'object' || req.body === null || Array.isArray(req.body)) {
      throw badRequest('El cuerpo debe ser un objeto de reglas contables.');
    }
    const valido = esquemaReglas.safeParse(req.body);
    if (!valido.success) throw errorDeValidacion(valido.error, mensajesReglas);
    const reglas = await guardarReglas(req.companyId!, valido.data as Partial<ReglasContablesEmpresa>);
    await registrarAuditoria({
      userId: req.user!.userId,
      companyId: req.companyId,
      action: 'UPDATE_REGLAS',
      resourceType: 'REGLAS_CONTABLES',
      after: reglas,
    });
    sendOk(res, reglas);
  }),

  // GET /companies/:companyId/reglas-contables/longitud-subcuentas
  getLongitudSubcuentas: asyncHandler(async (req, res) => {
    sendOk(res, await estadoLongitudSubcuentas(req.companyId!));
  }),

  // PUT /companies/:companyId/reglas-contables/longitud-subcuentas  { longitud }
  putLongitudSubcuentas: asyncHandler(async (req, res) => {
    const antes = await estadoLongitudSubcuentas(req.companyId!);
    const estado = await cambiarLongitudSubcuentas(req.companyId!, (req.body ?? {}).longitud);
    await registrarAuditoria({
      userId: req.user!.userId,
      companyId: req.companyId,
      action: 'UPDATE_LONGITUD_SUBCUENTAS',
      resourceType: 'REGLAS_CONTABLES',
      before: { longitud: antes.longitud },
      after: { longitud: estado.longitud },
    });
    sendOk(res, estado);
  }),
};
