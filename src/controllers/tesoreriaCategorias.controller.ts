import { asyncHandler } from '../utils/async-handler';
import { sendOk } from '../utils/response';
import * as servicio from '../services/tesoreriaCategorias.service';
import { enmascararIban } from '../utils/iban';
import { idsMovimientosDeNomina, movimientoTapado } from '../services/movimientosNomina';
import { autorizado } from '../services/rbac.service';
import type { Request } from 'express';

const puedeNominas = (req: Request) => !!req.user && autorizado(req.user, req.companyId, ['nominas:read']);

/**
 * D23: ¿hay que tapar el texto de este movimiento a quien hace la peticion? Si no tiene
 * permiso de Nominas y el movimiento es pago de nominas. Se pregunta antes y despues del
 * cambio (quitarle la categoria «Nóminas» no destapa el texto en esa respuesta).
 */
async function hayQueTapar(req: Request): Promise<boolean> {
  if (puedeNominas(req)) return false;
  return (await idsMovimientosDeNomina(req.companyId!, { id: req.params.movementId })).has(req.params.movementId);
}

/** Rutas bajo /companies/:companyId/treasury (companyScope pone req.companyId). */
export const tesoreriaCategoriasController = {
  listarCategorias: asyncHandler(async (req, res) => {
    sendOk(res, await servicio.listarCategorias(req.companyId!));
  }),

  crearCategoria: asyncHandler(async (req, res) => {
    sendOk(res, await servicio.crearCategoria(req.companyId!, req.body ?? {}), undefined, 201);
  }),

  actualizarCategoria: asyncHandler(async (req, res) => {
    sendOk(res, await servicio.actualizarCategoria(req.companyId!, req.params.categoriaId, req.body ?? {}));
  }),

  borrarCategoria: asyncHandler(async (req, res) => {
    sendOk(res, await servicio.borrarCategoria(req.companyId!, req.params.categoriaId));
  }),

  listarMovimientos: asyncHandler(async (req, res) => {
    const q = req.query as Record<string, string | undefined>;
    const pagina = await servicio.listarMovimientosTesoreria(req.companyId!, {
      tipo: q.tipo === 'cobros' || q.tipo === 'pagos' ? q.tipo : undefined,
      cuentaId: q.cuentaId,
      desde: q.desde,
      hasta: q.hasta,
      categoriaId: q.categoriaId,
      estado: q.estado === 'sin-categoria' || q.estado === 'categorizados' || q.estado === 'ignorados' ? q.estado : undefined,
      q: q.q,
      pagina: q.pagina ? Number(q.pagina) : undefined,
    }, puedeNominas(req));
    // Cada fila repite la cuenta: el IBAN va tapado (la pantalla solo pinta las cuatro ultimas cifras).
    sendOk(res, {
      ...pagina,
      items: pagina.items.map((m) => (m.cuentaBancaria ? { ...m, cuentaBancaria: { ...m.cuentaBancaria, iban: enmascararIban(m.cuentaBancaria.iban) } } : m)),
    });
  }),

  // D23: las respuestas de estas escrituras llevan el movimiento; sin permiso de Nominas, el de
  // un pago de nominas va con el texto tapado, y sin la clave de «parecidos» (sale de ese texto).
  categorizar: asyncHandler(async (req, res) => {
    const antes = await hayQueTapar(req);
    const r = await servicio.categorizarMovimiento(req.companyId!, req.params.movementId, req.body ?? {});
    sendOk(res, antes || (await hayQueTapar(req)) ? { ...r, movimiento: movimientoTapado(r.movimiento), clave: '' } : r);
  }),

  aplicarASimilares: asyncHandler(async (req, res) => {
    const recordar = (req.body ?? {}).recordar !== false;
    const r = await servicio.aplicarASimilares(req.companyId!, req.params.movementId, recordar);
    sendOk(res, (await hayQueTapar(req)) ? { ...r, clave: '' } : r);
  }),

  ignorar: asyncHandler(async (req, res) => {
    const r = await servicio.ignorarMovimiento(req.companyId!, req.params.movementId, (req.body ?? {}).ignorado !== false);
    sendOk(res, (await hayQueTapar(req)) ? movimientoTapado(r) : r);
  }),

  desglosar: asyncHandler(async (req, res) => {
    const antes = await hayQueTapar(req);
    const r = await servicio.desglosarMovimiento(req.companyId!, req.params.movementId, (req.body ?? {}).partes);
    sendOk(res, antes || (await hayQueTapar(req)) ? movimientoTapado(r) : r);
  }),

  deshacerDesglose: asyncHandler(async (req, res) => {
    const antes = await hayQueTapar(req);
    const r = await servicio.deshacerDesglose(req.companyId!, req.params.movementId);
    sendOk(res, antes || (await hayQueTapar(req)) ? movimientoTapado(r) : r);
  }),
};
