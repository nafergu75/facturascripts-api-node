import { asyncHandler } from '../utils/async-handler';
import { clientesService, buscarClientes, clientePorNifFicha } from '../services/clientes.service';
import { registrarAuditoria } from '../services/auditoria.service';
import { sendMessage, sendOk } from '../utils/response';

// B9-5-03: campos de la ficha que se comparan para dejar en la auditoria el antes y el despues.
const CAMPOS_FICHA = ['nombreFiscal', 'nifCif', 'pais', 'email', 'telefono', 'web', 'direccion', 'cp', 'municipio', 'provincia', 'monedaPreferida', 'activo'] as const;

function cambiosDeFicha(antes: Record<string, unknown>, despues: Record<string, unknown>): Record<string, { antes: unknown; despues: unknown }> {
  const cambios: Record<string, { antes: unknown; despues: unknown }> = {};
  for (const campo of CAMPOS_FICHA) {
    if (antes[campo] !== despues[campo]) cambios[campo] = { antes: antes[campo] ?? null, despues: despues[campo] ?? null };
  }
  return cambios;
}

export const clientesController = {
  list: asyncHandler(async (req, res) => {
    const data = await clientesService.list(req.companyId!, req.query as Record<string, unknown>);
    sendOk(res, data);
  }),
  // Buscador de clientes para seleccionar al facturar (Feature 4).
  buscar: asyncHandler(async (req, res) => {
    const q = String(req.query.q ?? '');
    const limit = Math.min(Math.max(1, Number(req.query.limit ?? 20) || 20), 100);
    sendOk(res, await buscarClientes(req.companyId!, q, limit));
  }),
  // Por NIF (el lector de ventas y el alta), como GET /proveedores/por-nif/:nif.
  porNif: asyncHandler(async (req, res) => {
    sendOk(res, await clientePorNifFicha(req.companyId!, req.params.nif));
  }),
  getById: asyncHandler(async (req, res) => {
    const data = await clientesService.getById(req.companyId!, req.params.id);
    sendOk(res, data);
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
      meta: { cambios: cambiosDeFicha(antes, data as unknown as Record<string, unknown>) },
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
