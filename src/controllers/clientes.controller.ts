import { asyncHandler } from '../utils/async-handler';
import { clientesService, buscarClientes, clientePorNifFicha } from '../services/clientes.service';
import { cobrosDelCliente } from '../services/fichaCliente.service';
import { registrarAuditoria } from '../services/auditoria.service';
import { esFechaReal } from '../schemas/factura-gasto.schemas';
import { badRequest } from '../utils/http-errors';
import { sendMessage, sendOk } from '../utils/response';

// B9-5-03: campos de la ficha que se comparan para dejar en la auditoria el antes y el despues.
// D41: el valor, solo en los fiscales; el contacto y la direccion (datos personales si es un autonomo o
// un particular) quedan por nombre de campo, con el formato de los trabajadores y los datos de la empresa.
const CAMPOS_CON_VALOR = ['nombreFiscal', 'nifCif', 'pais', 'monedaPreferida', 'activo'] as const;
const CAMPOS_SOLO_NOMBRE = ['cp', 'direccion', 'email', 'municipio', 'provincia', 'telefono', 'web'] as const;

function cambiosDeFicha(antes: Record<string, unknown>, despues: Record<string, unknown>): { cambios: Record<string, { antes: unknown; despues: unknown }>; camposSinDetalle?: string[] } {
  const cambios: Record<string, { antes: unknown; despues: unknown }> = {};
  for (const campo of CAMPOS_CON_VALOR) {
    if (antes[campo] !== despues[campo]) cambios[campo] = { antes: antes[campo] ?? null, despues: despues[campo] ?? null };
  }
  const camposSinDetalle = CAMPOS_SOLO_NOMBRE.filter((campo) => antes[campo] !== despues[campo]);
  return camposSinDetalle.length ? { cambios, camposSinDetalle } : { cambios };
}

/** Fecha AAAA-MM-DD que exista (2026-02-30 no), o nada si no viene. */
function fechaDeConsulta(v: unknown, campo: string): string | undefined {
  if (v === undefined || v === '') return undefined;
  if (typeof v !== 'string' || !esFechaReal(v)) throw badRequest(`La fecha «${campo}» no es válida (AAAA-MM-DD).`, { campo });
  return v;
}

export const clientesController = {
  list: asyncHandler(async (req, res) => {
    const data = await clientesService.list(req.companyId!, req.query as Record<string, unknown>);
    sendOk(res, data);
  }),
  // Buscador de clientes para seleccionar al facturar (Feature 4). ?activos=true: solo los activos.
  buscar: asyncHandler(async (req, res) => {
    const q = String(req.query.q ?? '');
    const limit = Math.min(Math.max(1, Number(req.query.limit ?? 20) || 20), 100);
    sendOk(res, await buscarClientes(req.companyId!, q, limit, req.query.activos === 'true'));
  }),
  // Por NIF (el lector de ventas y el alta), como GET /proveedores/por-nif/:nif.
  porNif: asyncHandler(async (req, res) => {
    sendOk(res, await clientePorNifFicha(req.companyId!, req.params.nif));
  }),
  getById: asyncHandler(async (req, res) => {
    const data = await clientesService.getById(req.companyId!, req.params.id);
    sendOk(res, data);
  }),
  // Sus facturas emitidas del periodo (?desde=&hasta=), con lo cobrado y lo pendiente, y los totales de su ficha.
  cobros: asyncHandler(async (req, res) => {
    const desde = fechaDeConsulta(req.query.desde, 'desde');
    const hasta = fechaDeConsulta(req.query.hasta, 'hasta');
    if (desde && hasta && desde > hasta) throw badRequest('La fecha «desde» es posterior a «hasta».', { campo: 'desde' });
    sendOk(res, await cobrosDelCliente(req.companyId!, req.params.id, { desde, hasta }));
  }),
  create: asyncHandler(async (req, res) => {
    const data = await clientesService.create(req.companyId!, req.body);
    const c = data as unknown as Record<string, unknown>;
    await registrarAuditoria({
      userId: req.user!.userId,
      companyId: req.companyId,
      action: 'CREAR_CLIENTE',
      resourceType: 'CLIENTE',
      resourceId: String(c.id),
      meta: { nifCif: c.nifCif, nombreFiscal: c.nombreFiscal, pais: c.pais },
    });
    sendOk(res, data, undefined, 201);
  }),
  update: asyncHandler(async (req, res) => {
    // La ficha de antes, para el rastro (si no existe, el mismo 404 que da el cambio).
    const antes = (await clientesService.getById(req.companyId!, req.params.id)) as unknown as Record<string, unknown>;
    const data = await clientesService.update(req.companyId!, req.params.id, req.body);
    await registrarAuditoria({
      userId: req.user!.userId,
      companyId: req.companyId,
      action: 'EDITAR_CLIENTE',
      resourceType: 'CLIENTE',
      resourceId: req.params.id,
      meta: { ...cambiosDeFicha(antes, data as unknown as Record<string, unknown>) },
    });
    sendOk(res, data);
  }),
  remove: asyncHandler(async (req, res) => {
    // Quien era, leido antes de borrar (si no existe, el mismo 404 que da el borrado).
    const antes = (await clientesService.getById(req.companyId!, req.params.id)) as unknown as Record<string, unknown>;
    await clientesService.remove(req.companyId!, req.params.id);
    await registrarAuditoria({
      userId: req.user!.userId,
      companyId: req.companyId,
      action: 'BORRAR_CLIENTE',
      resourceType: 'CLIENTE',
      resourceId: req.params.id,
      meta: { nifCif: antes.nifCif, nombreFiscal: antes.nombreFiscal, pais: antes.pais },
    });
    sendMessage(res, 'Cliente eliminado');
  }),
};
