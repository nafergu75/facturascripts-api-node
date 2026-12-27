import { asyncHandler } from '../utils/async-handler';
import { sendOk } from '../utils/response';
import { registrarAuditoria } from '../services/auditoria.service';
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
  const recurso = tipo === 'INGRESO' ? 'INCOME_INVOICE' : 'EXPENSE_INVOICE';
  const accion = tipo === 'INGRESO' ? 'COBRO' : 'PAGO';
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
        userId: req.user?.userId,
      });
      await registrarAuditoria({
        userId: req.user?.userId || 'unknown',
        companyId: req.companyId,
        action: `REGISTRAR_${accion}_FACTURA`,
        resourceType: recurso,
        resourceId: req.params.id,
        meta: {
          cobroId: r.cobro.id,
          importe: r.cobro.importe,
          moneda: r.cobro.moneda,
          importeDoc: r.cobro.importeDoc,
          tipoCambio: r.cobro.tipoCambio,
          fuente: r.cobro.fuenteTipoCambio,
          diferenciaCambio: r.cobro.diferenciaCambio,
          fecha: r.cobro.fecha,
          asiento: r.cobro.asientoNumero,
        },
      });
      sendOk(res, r, undefined, 201);
    }),

    anular: asyncHandler(async (req, res) => {
      const r = await anularCobroFactura(req.companyId!, tipo, req.params.id, req.params.cobroId, { fecha: req.body?.fecha });
      await registrarAuditoria({
        userId: req.user?.userId || 'unknown',
        companyId: req.companyId,
        action: `ANULAR_${accion}_FACTURA`,
        resourceType: recurso,
        resourceId: req.params.id,
        meta: { cobroId: req.params.cobroId, contraasiento: r.contraasiento },
      });
      sendOk(res, r);
    }),
  };
}

export const cobrosController = controlador('INGRESO');
export const pagosController = controlador('GASTO');
