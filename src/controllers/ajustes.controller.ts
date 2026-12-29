import { autorizado } from '../services/rbac.service';
import { enmascararIban } from '../utils/iban';
import { asyncHandler } from '../utils/async-handler';
import { sendMessage, sendOk } from '../utils/response';
import { guardarAjustesFacturacion, obtenerAjustesFacturacion } from '../services/ajustesFacturacion.service';
import { guardarAjustesFiscales, obtenerAjustesFiscales, previsualizarAjustesFiscales } from '../services/ajustesFiscales.service';
import { borrarImagenFactura, guardarImagenFactura, leerTipoImagenFactura, obtenerImagenFactura } from '../services/imagenesFactura.service';

/** Configuración: valores por defecto de facturación y ajustes fiscales. */
export const ajustesController = {
  /** GET /imagenes/:tipo — el logo de la marca o el sello de la plantilla B (404 si no hay). */
  obtenerImagen: asyncHandler(async (req, res) => {
    const tipo = leerTipoImagenFactura(req.params.tipo);
    const imagen = await obtenerImagenFactura(req.companyId!, tipo);
    if (!imagen) {
      res.status(404).json({ message: tipo === 'MARCA' ? 'No hay logo de la marca.' : 'No hay sello.' });
      return;
    }
    res.setHeader('Content-Type', imagen.mime);
    res.setHeader('Cache-Control', 'private, no-cache');
    res.send(imagen.bytes);
  }),

  /** PUT /imagenes/:tipo — sube o cambia la imagen (campo de formulario "imagen"). */
  guardarImagen: asyncHandler(async (req, res) => {
    const tipo = leerTipoImagenFactura(req.params.tipo);
    await guardarImagenFactura(req.companyId!, tipo, req.file?.buffer, req.user!.userId);
    sendMessage(res, tipo === 'MARCA' ? 'Logo de la marca guardado.' : 'Sello guardado.');
  }),

  /** DELETE /imagenes/:tipo — quita la imagen. */
  borrarImagen: asyncHandler(async (req, res) => {
    const tipo = leerTipoImagenFactura(req.params.tipo);
    await borrarImagenFactura(req.companyId!, tipo, req.user!.userId);
    sendMessage(res, tipo === 'MARCA' ? 'Logo de la marca quitado.' : 'Sello quitado.');
  }),

  leerFacturacion: asyncHandler(async (req, res) => {
    // Las cuentas con el IBAN entero, solo para quien elige la que se imprime en la factura (ventas:write).
    const ajustes = await obtenerAjustesFacturacion(req.companyId!);
    const entero = !!req.user && autorizado(req.user, req.companyId, ['ventas:write']);
    sendOk(res, entero ? ajustes : { ...ajustes, cuentasBancarias: ajustes.cuentasBancarias.map((c) => ({ ...c, iban: enmascararIban(c.iban) })) });
  }),

  guardarFacturacion: asyncHandler(async (req, res) => {
    sendOk(res, await guardarAjustesFacturacion(req.companyId!, req.user!.userId, req.body, req.user!.userId));
  }),

  leerFiscales: asyncHandler(async (req, res) => {
    sendOk(res, await obtenerAjustesFiscales(req.companyId!));
  }),

  guardarFiscales: asyncHandler(async (req, res) => {
    sendOk(res, await guardarAjustesFiscales(req.companyId!, req.user!.userId, req.body, undefined, req.user!.userId));
  }),

  vistaPreviaFiscales: asyncHandler(async (req, res) => {
    sendOk(res, await previsualizarAjustesFiscales(req.companyId!, req.body));
  }),
};
