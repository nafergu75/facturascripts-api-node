import { CompanyScopedService } from '../domain/common.types';
import { asyncHandler } from '../utils/async-handler';
import { sendMessage, sendOk } from '../utils/response';

/**
 * Construye un controller para un recurso acotado a empresa. Toma el
 * companyId de req.companyId (lo fija companyScope) y delega en el service.
 * Sin alta ni modificacion genericas (SEG-07): pasaban req.body sin validar al
 * servicio. Cada recurso que escribe lleva su ruta con su esquema.
 */
export function makeScopedController(service: CompanyScopedService, removedMsg = 'Registro eliminado') {
  return {
    list: asyncHandler(async (req, res) => {
      sendOk(res, await service.list(req.companyId!, req.query as Record<string, unknown>));
    }),
    getById: asyncHandler(async (req, res) => {
      sendOk(res, await service.getById(req.companyId!, req.params.id));
    }),
    remove: asyncHandler(async (req, res) => {
      await service.remove(req.companyId!, req.params.id);
      sendMessage(res, removedMsg);
    }),
  };
}
