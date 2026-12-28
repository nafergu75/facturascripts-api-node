/**
 * BORRADORES DE LOS MODELOS 349, 180 Y 202 con el diseno oficial de la AEAT
 * - /api/companies/:companyId/tax-models/...
 *
 * Cada modelo tiene:
 *  - GET  /<modelo>            borrador: las casillas y registros que lleva el fichero, errores y avisos
 *  - GET  /<modelo>/fichero    fichero para importar en la sede (ISO-8859-1); 400 si falta algo;
 *                              409 si una informativa aun no tiene numero (lo pone POST .../declaraciones/numero)
 *  - PUT  /<modelo>/opciones   cambio de periodicidad (349), domiciliacion y base a mano (202),
 *                              forma de pago (111 y 115)
 * Los GET calculan y no guardan nada (B6). Presentar, complementarias y
 * sustitutivas: declaraciones-aeat.routes (comun a todos los modelos).
 * Y los datos que piden por factura:
 *  - /180/inmuebles (GET, POST, PUT /:id) inmuebles alquilados de cada proveedor
 *  - PUT /180/facturas/:invoiceId/inmueble   inmueble de una factura de alquiler
 *  - PUT /349/compras/:invoiceId/clave       clave A o I de una compra a la UE
 * Y en el 111 y el 115, la retencion de abonos que no cabe (decision P1 de abonos):
 *  - POST /<111|115>/traspaso-4709          asiento Debe 4709 / Haber 4751 por el exceso
 *  - POST /<111|115>/traspaso-4709/anular   lo anula (REVERSED o contraasiento)
 * Y los asientos fiscales (MC-01):
 *  - GET/POST /303/liquidacion-iva, POST /303/liquidacion-iva/anular   liquidación del IVA del periodo
 *  - GET/POST /200/asiento-impuesto, POST /200/asiento-impuesto/anular gasto por Impuesto sobre Sociedades
 */
import { Router, type Request, type Response } from 'express';
import { authorize } from '../middleware/authorize.middleware';
import { asyncHandler } from '../utils/async-handler';
import { sendOk } from '../utils/response';
import { badRequest } from '../utils/http-errors';
import { auditarDescarga } from '../services/auditoria.service';
import { calcularBorrador349, ficheroModelo349 } from '../services/borradoresAeat/borrador349.service';
import { calcularBorrador180, ficheroModelo180 } from '../services/borradoresAeat/borrador180.service';
import { borrador202ParaPantalla, calcularBorrador202, ficheroModelo202, opcionesEntrada202 } from '../services/borradoresAeat/borrador202.service';
import { ejercicioDe, enviarFicheroAeat, guardarOpciones } from '../services/borradoresAeat/comun';
import { ficheroRetenciones, periodoRetenciones, taxModelsService } from '../services/tax-models.service';
import { anularTraspaso4709, traspasarExcesoA4709 } from '../services/aeatRetenciones/traspaso4709';
import { opciones200De } from '../services/borradoresAeat.service';
import { anularLiquidacionIva, liquidarIva, previsualizarLiquidacionIva } from '../services/liquidaciones/liquidacionIva';
import { anularImpuestoSociedades, contabilizarImpuestoSociedades, previsualizarImpuestoSociedades } from '../services/liquidaciones/impuestoSociedades';
import {
  actualizarInmueble,
  asignarClave349Compra,
  asignarInmuebleAFactura,
  crearInmueble,
  listarInmuebles,
} from '../services/borradoresAeat/inmuebles.service';

const router = Router({ mergeParams: true });
const empresa = (req: Request) => req.companyId!;

/** ARI-19: descarga el fichero de la sede y deja constancia en la auditoría. */
async function descargarFichero(req: Request, res: Response, f: { nombre: string; contenido: string }, meta: Record<string, unknown>) {
  await auditarDescarga(req, { action: 'DOWNLOAD_MODELO_AEAT', resourceType: 'MODELO_AEAT', resourceId: f.nombre, meta });
  enviarFicheroAeat(res, f.nombre, f.contenido);
}
const periodoDe = (raw: unknown) => {
  const p = String(raw ?? '').trim().toUpperCase();
  if (!p) throw badRequest('Indica el periodo.');
  return p;
};

// --- 349 ---
router.get(
  '/349',
  authorize('impuestos:read'),
  asyncHandler(async (req, res) => sendOk(res, await calcularBorrador349(empresa(req), ejercicioDe(req.query.ejercicio), periodoDe(req.query.periodo)))),
);
router.get(
  '/349/fichero',
  authorize('impuestos:read'),
  asyncHandler(async (req, res) => {
    const ejercicio = ejercicioDe(req.query.ejercicio);
    const periodo = periodoDe(req.query.periodo);
    await descargarFichero(req, res, await ficheroModelo349(empresa(req), ejercicio, periodo), { modelo: '349', ejercicio, periodo });
  }),
);
router.put(
  '/349/opciones',
  authorize('impuestos:write'),
  asyncHandler(async (req, res) => {
    const ejercicio = ejercicioDe(req.body?.ejercicio);
    const periodo = periodoDe(req.body?.periodo);
    const opciones: Record<string, string | number | boolean | null> = {};
    if ('tipoDeclaracion' in (req.body ?? {}) || 'declaracionAnterior' in (req.body ?? {})) {
      throw badRequest('La complementaria o sustitutiva del 349 se prepara desde su historial de declaraciones, después de marcar la anterior como presentada.');
    }
    if ('cambioPeriodicidad' in (req.body ?? {})) {
      if (typeof req.body.cambioPeriodicidad !== 'boolean') throw badRequest('"cambioPeriodicidad" tiene que ser sí o no.');
      opciones.cambioPeriodicidad = req.body.cambioPeriodicidad || null;
    }
    // Bases declaradas a mano en 349 que no estan en la app (abonos de facturas de 2026 llevadas fuera).
    if ('basesDeclaradas' in (req.body ?? {})) {
      const b = req.body.basesDeclaradas as unknown;
      if (!b || typeof b !== 'object' || Array.isArray(b)) throw badRequest('"basesDeclaradas" tiene que ser una lista de bases por operador y periodo.');
      for (const [clave, v] of Object.entries(b as Record<string, unknown>)) {
        if (!/^[A-Z0-9]{3,20}\|[A-Z]\|\d{4}\|(?:[1-4]T|0[1-9]|1[0-2])$/.test(clave)) throw badRequest(`La clave "${clave}" no es de una rectificación del 349.`);
        if (v !== null && (typeof v !== 'number' || !Number.isFinite(v) || v < 0)) throw badRequest('La base declarada tiene que ser un importe de cero o más.');
        opciones[`base:${clave}`] = v === null ? null : (v as number);
      }
    }
    await guardarOpciones(empresa(req), '349', ejercicio, periodo, opciones);
    sendOk(res, await calcularBorrador349(empresa(req), ejercicio, periodo));
  }),
);
router.put(
  '/349/compras/:invoiceId/clave',
  authorize('compras:write', 'impuestos:write'),
  asyncHandler(async (req, res) => sendOk(res, await asignarClave349Compra(empresa(req), req.params.invoiceId, req.body?.clave ?? null))),
);

// --- 180 ---
router.get(
  '/180',
  authorize('impuestos:read'),
  asyncHandler(async (req, res) => sendOk(res, await calcularBorrador180(empresa(req), ejercicioDe(req.query.ejercicio)))),
);
router.get(
  '/180/fichero',
  authorize('impuestos:read'),
  asyncHandler(async (req, res) => {
    const ejercicio = ejercicioDe(req.query.ejercicio);
    await descargarFichero(req, res, await ficheroModelo180(empresa(req), ejercicio), { modelo: '180', ejercicio });
  }),
);
router.get(
  '/180/inmuebles',
  authorize('impuestos:read', 'compras:read'),
  asyncHandler(async (req, res) => sendOk(res, await listarInmuebles(empresa(req), req.query.supplierId ? String(req.query.supplierId) : undefined))),
);
router.post(
  '/180/inmuebles',
  authorize('compras:write', 'impuestos:write'),
  asyncHandler(async (req, res) => {
    sendOk(res, await crearInmueble(empresa(req), req.body ?? {}), undefined, 201);
  }),
);
router.put(
  '/180/inmuebles/:id',
  authorize('compras:write', 'impuestos:write'),
  asyncHandler(async (req, res) => sendOk(res, await actualizarInmueble(empresa(req), req.params.id, req.body ?? {}))),
);
router.put(
  '/180/facturas/:invoiceId/inmueble',
  authorize('compras:write', 'impuestos:write'),
  asyncHandler(async (req, res) => sendOk(res, await asignarInmuebleAFactura(empresa(req), req.params.invoiceId, req.body?.inmuebleArrendadoId ?? null))),
);

// --- 202 ---
router.get(
  '/202',
  authorize('impuestos:read'),
  asyncHandler(async (req, res) => sendOk(res, borrador202ParaPantalla(await calcularBorrador202(empresa(req), ejercicioDe(req.query.ejercicio), periodoDe(req.query.periodo))))),
);
router.get(
  '/202/fichero',
  authorize('impuestos:read'),
  asyncHandler(async (req, res) => {
    const ejercicio = ejercicioDe(req.query.ejercicio);
    const periodo = periodoDe(req.query.periodo);
    await descargarFichero(req, res, await ficheroModelo202(empresa(req), ejercicio, periodo), { modelo: '202', ejercicio, periodo });
  }),
);
router.put(
  '/202/opciones',
  authorize('impuestos:write'),
  asyncHandler(async (req, res) => {
    const ejercicio = ejercicioDe(req.body?.ejercicio);
    const periodo = periodoDe(req.body?.periodo);
    if (!['1P', '2P', '3P'].includes(periodo)) throw badRequest('El 202 tiene tres periodos: 1P, 2P y 3P.');
    await guardarOpciones(empresa(req), '202', ejercicio, periodo, opcionesEntrada202(req.body ?? {}));
    sendOk(res, borrador202ParaPantalla(await calcularBorrador202(empresa(req), ejercicio, periodo)));
  }),
);

// --- 111 y 115: fichero (solo lee) ---
router.get(
  '/:codigo(111|115)/fichero',
  authorize('impuestos:read'),
  asyncHandler(async (req, res) => {
    const modelo = req.params.codigo as '111' | '115';
    const ejercicio = ejercicioDe(req.query.ejercicio);
    const periodo = String(req.query.periodo ?? '');
    await descargarFichero(req, res, await ficheroRetenciones(empresa(req), modelo, ejercicio, periodo), { modelo, ejercicio, periodo });
  }),
);

// --- 111 y 115: forma de pago (la complementaria la pone el historial de declaraciones) ---
router.put(
  '/:codigo(111|115)/opciones',
  authorize('impuestos:write'),
  asyncHandler(async (req, res) => {
    const codigo = req.params.codigo as '111' | '115';
    const ejercicio = ejercicioDe(req.body?.ejercicio);
    const periodo = periodoRetenciones(String(req.body?.periodo ?? ''));
    const forma = req.body?.formaPago === null || req.body?.formaPago === '' ? null : String(req.body?.formaPago ?? '').toUpperCase();
    if (forma !== null && !['I', 'U', 'G'].includes(forma)) throw badRequest('La forma de pago es I (ingreso), U (domiciliación) o G (cuenta corriente tributaria).');
    await guardarOpciones(empresa(req), codigo, ejercicio, periodo, { forma_pago: forma });
    sendOk(res, codigo === '111' ? await taxModelsService.generarModelo111(empresa(req), ejercicio, periodo) : await taxModelsService.generarModelo115(empresa(req), ejercicio, periodo));
  }),
);

// --- 111 y 115: retencion de abonos que no cabe en el modelo (decision P1), de la 4751 a la 4709 ---
// Cuerpo: { ejercicio, periodo, fecha? }. Crea un asiento: impuestos o contabilidad, con permiso de escritura.
router.post(
  '/:codigo(111|115)/traspaso-4709',
  authorize('impuestos:write', 'contabilidad:write'),
  asyncHandler(async (req, res) => {
    const r = await traspasarExcesoA4709(empresa(req), req.params.codigo as '111' | '115', ejercicioDe(req.body?.ejercicio), String(req.body?.periodo ?? ''), {
      fecha: typeof req.body?.fecha === 'string' && req.body.fecha ? req.body.fecha : null,
      userId: req.user?.userId,
    });
    sendOk(res, r, undefined, 201);
  }),
);
router.post(
  '/:codigo(111|115)/traspaso-4709/anular',
  authorize('impuestos:write', 'contabilidad:write'),
  asyncHandler(async (req, res) => {
    const r = await anularTraspaso4709(empresa(req), req.params.codigo as '111' | '115', ejercicioDe(req.body?.ejercicio), String(req.body?.periodo ?? ''), {
      fecha: typeof req.body?.fecha === 'string' && req.body.fecha ? req.body.fecha : null,
      userId: req.user?.userId,
    });
    sendOk(res, r);
  }),
);

// --- MC-01: liquidación del IVA del 303 (solo dos segmentos: tax-models tiene GET /:codigo/:ejercicio/:periodo) ---
const fechaDe = (v: unknown) => (typeof v === 'string' && v ? v : null);
router.get(
  '/303/liquidacion-iva',
  authorize('impuestos:read', 'contabilidad:read'),
  asyncHandler(async (req, res) => {
    sendOk(res, await previsualizarLiquidacionIva(empresa(req), ejercicioDe(req.query.ejercicio), req.query.periodo));
  }),
);
router.post(
  '/303/liquidacion-iva',
  authorize('impuestos:write', 'contabilidad:write'),
  asyncHandler(async (req, res) => {
    const r = await liquidarIva(empresa(req), ejercicioDe(req.body?.ejercicio), req.body?.periodo, {
      fecha: fechaDe(req.body?.fecha),
      aceptarDiferencias: req.body?.aceptarDiferencias === true,
      userId: req.user?.userId,
    });
    sendOk(res, r, undefined, 201);
  }),
);
router.post(
  '/303/liquidacion-iva/anular',
  authorize('impuestos:write', 'contabilidad:write'),
  asyncHandler(async (req, res) => {
    sendOk(res, await anularLiquidacionIva(empresa(req), ejercicioDe(req.body?.ejercicio), req.body?.periodo, { fecha: fechaDe(req.body?.fecha), userId: req.user?.userId }));
  }),
);

// --- MC-01: asiento del Impuesto sobre Sociedades, con las mismas opciones que la pantalla del 200 ---
router.get(
  '/200/asiento-impuesto',
  authorize('impuestos:read', 'contabilidad:read'),
  asyncHandler(async (req, res) => {
    sendOk(res, await previsualizarImpuestoSociedades(empresa(req), ejercicioDe(req.query.ejercicio), opciones200De(req.query as Record<string, unknown>)));
  }),
);
router.post(
  '/200/asiento-impuesto',
  authorize('impuestos:write', 'contabilidad:write'),
  asyncHandler(async (req, res) => {
    const r = await contabilizarImpuestoSociedades(empresa(req), ejercicioDe(req.body?.ejercicio), {
      opciones: opciones200De((req.body?.opciones ?? {}) as Record<string, unknown>),
      aceptarDiferencias: req.body?.aceptarDiferencias === true,
      userId: req.user?.userId,
    });
    sendOk(res, r, undefined, 201);
  }),
);
router.post(
  '/200/asiento-impuesto/anular',
  authorize('impuestos:write', 'contabilidad:write'),
  asyncHandler(async (req, res) => {
    sendOk(res, await anularImpuestoSociedades(empresa(req), ejercicioDe(req.body?.ejercicio), { userId: req.user?.userId }));
  }),
);

export default router;
