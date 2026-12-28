import { asyncHandler } from '../utils/async-handler';
import { sendOk } from '../utils/response';
import { leerImporte } from '../services/extractoBancario.service';
import {
  anularCobroFactura,
  listarCobros,
  registrarCobroFactura,
  type TipoDocumento,
} from '../services/cobrosPagos.service';

/**
 * Texto con coma decimal o con punto de miles (grupos de tres cifras): no es un número de JSON.
 * Un grupo de miles no empieza por cero: «0.500» son 0,50 con tres decimales, no 500 (B9-3-06-R1).
 */
const ES_IMPORTE_A_LA_ESPANOLA = /,|^\s*[+-]?[1-9]\d{0,2}(\.\d{3})+\s*$/;

/**
 * Cobros de facturas de venta (/income-invoices/:id/cobros) y pagos de facturas
 * de gasto (/expense-invoices/:id/pagos). Misma logica, distinto lado.
 */
function controlador(tipo: TipoDocumento) {
  return {
    listar: asyncHandler(async (req, res) => {
      sendOk(res, await listarCobros(req.companyId!, tipo, req.params.id));
    }),

    registrar: asyncHandler(async (req, res) => {
      const b = req.body ?? {};
      // Un importe en texto a la española («1.210», «1.210,50», «12,5») se lee con el lector común:
      // Number(«1.210») daba 1,21 y el cobro se apuntaba mil veces menor (B9-3-06).
      const numero = (v: unknown) => {
        if (v === undefined || v === '' || v === null) return undefined;
        if (typeof v === 'string' && ES_IMPORTE_A_LA_ESPANOLA.test(v)) return leerImporte(v) ?? undefined;
        return Number(v);
      };
      const r = await registrarCobroFactura(req.companyId!, tipo, req.params.id, {
        fecha: b.fecha,
        importe: numero(b.importe),
        // Cobro de una factura en divisa: importe en la moneda de la factura y, si
        // se sabe, el tipo del dia o lo recibido en el banco y la comision.
        importeDoc: numero(b.importeDoc),
        importeRecibido: numero(b.importeRecibido),
        tipoCambio: b.tipoCambio === '' || b.tipoCambio === null ? undefined : b.tipoCambio,
        comisionBancaria: numero(b.comisionBancaria),
        cuentaBancariaId: b.cuentaBancariaId || undefined,
        caja: b.caja === true || b.caja === 'true',
        nota: b.nota,
        // D18: la clave de la pantalla; si la peticion se repite, se devuelve el cobro ya creado.
        claveIdempotencia: typeof b.claveIdempotencia === 'string' ? b.claveIdempotencia : undefined,
        // D37a: con el usuario, el servicio graba el rastro en la misma transaccion que el cobro.
        userId: req.user?.userId || 'unknown',
      });
      // D18: 201 solo cuando se crea; la repeticion de una peticion ya atendida, 200.
      sendOk(res, r, undefined, r.repetido ? 200 : 201);
    }),

    anular: asyncHandler(async (req, res) => {
      const r = await anularCobroFactura(req.companyId!, tipo, req.params.id, req.params.cobroId, {
        fecha: req.body?.fecha,
        userId: req.user?.userId || 'unknown',
      });
      sendOk(res, r);
    }),
  };
}

export const cobrosController = controlador('INGRESO');
export const pagosController = controlador('GASTO');
