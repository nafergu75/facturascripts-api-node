import { asyncHandler } from '../utils/async-handler';
import { sendOk } from '../utils/response';
import {
  actualizarEmpleado,
  borrarEmpleado,
  crearEmpleado,
  darDeBajaEmpleado,
  listarEmpleados,
  obtenerEmpleado,
} from '../services/empleados.service';

/** D37: el rastro de las altas, cambios, bajas y borrados lo graba el servicio dentro de su transaccion. */
export const empleadosController = {
  listar: asyncHandler(async (req, res) => {
    const activos = req.query.activos === undefined ? undefined : ['1', 'true', 'si', 'sí'].includes(String(req.query.activos).toLowerCase());
    sendOk(res, await listarEmpleados(req.companyId!, { activos, q: req.query.q ? String(req.query.q) : undefined }));
  }),

  obtener: asyncHandler(async (req, res) => {
    sendOk(res, await obtenerEmpleado(req.companyId!, req.params.id));
  }),

  crear: asyncHandler(async (req, res) => {
    const e = await crearEmpleado(req.companyId!, req.body, { userId: req.user!.userId });
    sendOk(res, e, undefined, 201);
  }),

  actualizar: asyncHandler(async (req, res) => {
    const e = await actualizarEmpleado(req.companyId!, req.params.id, req.body, { userId: req.user!.userId });
    sendOk(res, e);
  }),

  baja: asyncHandler(async (req, res) => {
    const e = await darDeBajaEmpleado(req.companyId!, req.params.id, req.body, { userId: req.user!.userId });
    sendOk(res, e);
  }),

  borrar: asyncHandler(async (req, res) => {
    await borrarEmpleado(req.companyId!, req.params.id, { userId: req.user!.userId });
    sendOk(res, { borrado: true });
  }),
};
