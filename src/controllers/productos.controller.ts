import { asyncHandler } from '../utils/async-handler';
import {
  actualizarFamilia,
  borrarFamilia,
  crearFamilia,
  importarProductos,
  listarFamilias,
  productosService,
  siguienteCodigo,
} from '../services/productos.service';
import { sendMessage, sendOk } from '../utils/response';
import { badRequest } from '../utils/http-errors';
import { autorizado } from '../services/rbac.service';
import type { Request } from 'express';

/**
 * El precio de compra (coste) y el margen que sale de el son de Compras o de
 * Contabilidad (bloque 7, A1). Sin uno de esos permisos (perfil Ventas) no se
 * devuelve ni se acepta: el cuerpo llega sin el y el servicio no lo toca.
 */
const veCoste = (req: Request) => !!req.user && autorizado(req.user, req.companyId, ['compras:read', 'contabilidad:read']);
function sinCoste<T>(dato: T): T {
  if (Array.isArray(dato)) return dato.map(sinCoste) as unknown as T;
  if (!dato || typeof dato !== 'object') return dato;
  const { precioCompra: _coste, ...resto } = dato as Record<string, unknown>;
  return resto as T;
}
const cuerpo = (req: Request) => (veCoste(req) ? req.body : sinCoste(req.body));

export const productosController = {
  list: asyncHandler(async (req, res) => {
    const data = await productosService.list(req.companyId!, req.query as Record<string, unknown>);
    sendOk(res, veCoste(req) ? data : { ...data, items: sinCoste(data.items) });
  }),
  getById: asyncHandler(async (req, res) => {
    const data = await productosService.getById(req.companyId!, req.params.id);
    sendOk(res, veCoste(req) ? data : sinCoste(data));
  }),
  create: asyncHandler(async (req, res) => {
    const data = await productosService.create(req.companyId!, cuerpo(req));
    sendOk(res, veCoste(req) ? data : sinCoste(data), undefined, 201);
  }),
  update: asyncHandler(async (req, res) => {
    const data = await productosService.update(req.companyId!, req.params.id, cuerpo(req));
    sendOk(res, veCoste(req) ? data : sinCoste(data));
  }),
  remove: asyncHandler(async (req, res) => {
    await productosService.remove(req.companyId!, req.params.id);
    sendMessage(res, 'Producto eliminado (o dado de baja si ya se había facturado).');
  }),

  listarFamilias: asyncHandler(async (req, res) => {
    sendOk(res, await listarFamilias(req.companyId!));
  }),
  crearFamilia: asyncHandler(async (req, res) => {
    sendOk(res, await crearFamilia(req.companyId!, req.body ?? {}), undefined, 201);
  }),
  actualizarFamilia: asyncHandler(async (req, res) => {
    sendOk(res, await actualizarFamilia(req.companyId!, req.params.familiaId, req.body ?? {}));
  }),
  borrarFamilia: asyncHandler(async (req, res) => {
    await borrarFamilia(req.companyId!, req.params.familiaId);
    sendMessage(res, 'Familia borrada.');
  }),
  siguienteCodigo: asyncHandler(async (req, res) => {
    sendOk(res, { codigo: await siguienteCodigo(req.companyId!, req.query.familiaId ? String(req.query.familiaId) : undefined) });
  }),
  importar: asyncHandler(async (req, res) => {
    const archivo = (req as unknown as { file?: { buffer: Buffer; originalname: string } }).file;
    if (!archivo) throw badRequest('Adjunta el catálogo en el campo "archivo".');
    const vistaPrevia = ['1', 'true', 'si'].includes(String(req.query.vistaPrevia ?? ''));
    const conCoste = veCoste(req);
    const resultado = await importarProductos(req.companyId!, archivo.buffer, archivo.originalname, vistaPrevia, { sinPrecioCompra: !conCoste });
    const muestra = (resultado as { muestra?: unknown[] }).muestra;
    sendOk(res, conCoste || !muestra ? resultado : { ...resultado, muestra: sinCoste(muestra) }, undefined, vistaPrevia ? 200 : 201);
  }),
};
