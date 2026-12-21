import { asyncHandler } from '../utils/async-handler';
import { sendMessage, sendOk } from '../utils/response';
import { badRequest, notFound } from '../utils/http-errors';
import { TipoDocumento, TIPOS_DOCUMENTO } from '../domain/plantillas-documento.model';
import {
  actualizarPlantilla,
  crearPlantilla,
  eliminarPlantilla,
  listarPlantillasPorEmpresaYTipo,
  obtenerPlantilla,
  obtenerPlantillaPredeterminada,
} from '../services/plantillasDocumento.service';
import { registrarAuditoria } from '../services/auditoria.service';
import { z } from 'zod';
import { errorDeValidacion } from '../utils/zod-errores';

// AUTZB-06: el cuerpo se valida (antes se guardaba con spread lo que llegara).
const texto = (max: number) => z.string().trim().min(1).max(max);
const esquemaCampo = z
  .object({
    id: texto(60),
    tipo: z.enum(['texto', 'fecha', 'numero', 'importe', 'tabla']),
    origen: z.enum(['empresa', 'cliente', 'factura', 'linea', 'fijo']),
    pathOrigen: texto(120).optional(),
    valorFijo: z.string().max(500).optional(),
    etiqueta: z.string().max(120),
    visible: z.boolean(),
    orden: z.number().int().min(0).max(1000),
  })
  .strict();
const esquemaSeccion = z
  .object({ nombre: z.enum(['encabezado', 'cuerpo', 'pie', 'observaciones']), campos: z.array(esquemaCampo).max(100) })
  .strict();
const camposPlantilla = {
  tipoDocumento: z.enum(TIPOS_DOCUMENTO as [TipoDocumento, ...TipoDocumento[]]),
  nombre: texto(120),
  idioma: texto(10).optional(),
  secciones: z.array(esquemaSeccion).max(4),
  predeterminada: z.boolean(),
};
const esquemaAlta = z.object({ ...camposPlantilla, predeterminada: camposPlantilla.predeterminada.default(false) }).strict();
const esquemaCambio = z.object(camposPlantilla).partial().strict();
const MENSAJES_PLANTILLA: Record<string, string> = {
  tipoDocumento: `tipoDocumento invalido (use ${TIPOS_DOCUMENTO.join(', ')}).`,
  nombre: 'Indica el nombre de la plantilla (hasta 120 caracteres).',
  idioma: 'El idioma no es válido.',
  secciones: 'Las secciones de la plantilla no son válidas.',
  predeterminada: 'predeterminada tiene que ser sí o no.',
};
function cuerpo<T extends z.ZodTypeAny>(esquema: T, body: unknown): z.infer<T> {
  const r = esquema.safeParse(body ?? {});
  if (!r.success) throw errorDeValidacion(r.error, MENSAJES_PLANTILLA);
  return r.data;
}

function validarTipo(tipo: unknown): TipoDocumento {
  if (!TIPOS_DOCUMENTO.includes(tipo as TipoDocumento)) {
    throw badRequest(`tipoDocumento invalido (use ${TIPOS_DOCUMENTO.join(', ')}).`);
  }
  return tipo as TipoDocumento;
}

export const plantillasController = {
  list: asyncHandler(async (req, res) => {
    const tipo = req.query.tipo ? validarTipo(req.query.tipo) : undefined;
    sendOk(res, await listarPlantillasPorEmpresaYTipo(req.companyId!, tipo));
  }),
  getById: asyncHandler(async (req, res) => {
    const p = await obtenerPlantilla(req.companyId!, req.params.plantillaId);
    if (!p) throw notFound('Plantilla no encontrada.');
    sendOk(res, p);
  }),
  predeterminada: asyncHandler(async (req, res) => {
    const tipo = validarTipo(req.params.tipoDocumento);
    const p = await obtenerPlantillaPredeterminada(req.companyId!, tipo);
    if (!p) throw notFound('No hay plantilla predeterminada para ese tipo.');
    sendOk(res, p);
  }),
  create: asyncHandler(async (req, res) => {
    const p = await crearPlantilla(req.companyId!, cuerpo(esquemaAlta, req.body));
    await registrarAuditoria({ userId: req.user!.userId, companyId: req.companyId, action: 'CREATE_PLANTILLA', resourceType: 'PLANTILLA', resourceId: p.id });
    sendOk(res, p, undefined, 201);
  }),
  update: asyncHandler(async (req, res) => {
    const p = await actualizarPlantilla(req.companyId!, req.params.plantillaId, cuerpo(esquemaCambio, req.body));
    if (!p) throw notFound('Plantilla no encontrada.');
    sendOk(res, p);
  }),
  remove: asyncHandler(async (req, res) => {
    const ok = await eliminarPlantilla(req.companyId!, req.params.plantillaId);
    if (!ok) throw notFound('Plantilla no encontrada.');
    sendMessage(res, 'Plantilla eliminada');
  }),
};
