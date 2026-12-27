import { asyncHandler } from '../utils/async-handler';
import { sendOk } from '../utils/response';
import { badRequest } from '../utils/http-errors';
import { prisma } from '../config/database';
import { listarSeriesConUso, crearSerie, actualizarSerie, contextoPlantillas } from '../services/series.service';
import { registrarAuditoria } from '../services/auditoria.service';
import type { SerieDocumento } from '../domain/series.model';
import { TIPOS_DOCUMENTO_SERIE as TIPOS, esTipoDocumentoSerie } from '../domain/series.model';
import { catalogoPlantillas } from '../domain/plantillasFactura';

/** B9-5-07: lo que se compara de una serie para dejar en la auditoria el antes y el despues. */
type FotoSerie = {
  ultimoNumero?: number | null;
  activa: boolean;
  porDefecto: boolean;
  plantillaElegida?: string | null;
  descripcion: string;
  observacionesDefecto?: string | null;
};
const fotoSerie = (s: FotoSerie) => ({
  numeroSiguiente: (s.ultimoNumero ?? 0) + 1,
  activa: s.activa,
  porDefecto: s.porDefecto,
  plantilla: s.plantillaElegida ?? null,
  descripcion: s.descripcion,
  observacionesDefecto: s.observacionesDefecto ?? null,
});

/**
 * B9-5-07-R1: la serie de antes, solo para el rastro. Una lectura de la fila y nada mas (la
 * lista de series siembra las que falten y lee ajustes); si falla, el cambio sigue adelante.
 */
async function serieDeAntes(companyId: string, id: string): Promise<FotoSerie | undefined> {
  const fila = await prisma.invoiceSeries.findFirst({ where: { id, companyId } }).catch(() => null);
  return fila ? { ...fila, plantillaElegida: fila.plantilla ?? null } : undefined;
}

function cambiosDeSerie(antes: FotoSerie | undefined, despues: SerieDocumento): Record<string, { antes: unknown; despues: unknown }> {
  const a = antes ? (fotoSerie(antes) as Record<string, unknown>) : {};
  const d = fotoSerie(despues) as Record<string, unknown>;
  const cambios: Record<string, { antes: unknown; despues: unknown }> = {};
  for (const campo of Object.keys(d)) {
    if (a[campo] !== d[campo]) cambios[campo] = { antes: a[campo] ?? null, despues: d[campo] };
  }
  return cambios;
}

const tipoNoValido = () => badRequest(`Tipo de documento no válido. Usa: ${TIPOS.join(', ')}.`, { campo: 'tipoDocumento' });

export const seriesController = {
  listar: asyncHandler(async (req, res) => {
    const tipo = req.query.tipoDocumento;
    if (tipo !== undefined && !esTipoDocumentoSerie(tipo)) throw tipoNoValido();
    sendOk(res, await listarSeriesConUso(req.companyId!, tipo));
  }),

  /** Catalogo de plantillas de factura de venta (la A y la B, solo en empresas espanolas; en seriesAutomaticas, las series A, B o C que usan cada una sin elegirla). */
  plantillas: asyncHandler(async (req, res) => {
    sendOk(res, catalogoPlantillas(await contextoPlantillas(req.companyId!)));
  }),

  crear: asyncHandler(async (req, res) => {
    const b = req.body ?? {};
    if (!b.codigo) throw badRequest('El código de la serie es obligatorio.', { campo: 'codigo' });
    if (!esTipoDocumentoSerie(b.tipoDocumento)) throw tipoNoValido();
    const serie = await crearSerie(req.companyId!, {
      codigo: String(b.codigo),
      descripcion: b.descripcion ?? '',
      tipoDocumento: b.tipoDocumento,
      activa: b.activa ?? true,
      porDefecto: b.porDefecto ?? false,
      numeroInicial: b.numeroInicial,
      plantilla: b.plantilla,
      observacionesDefecto: b.observacionesDefecto,
    });
    await registrarAuditoria({
      userId: req.user!.userId,
      companyId: req.companyId,
      action: 'CREAR_SERIE',
      resourceType: 'SERIE',
      resourceId: serie.id,
      meta: {
        codigo: serie.codigo,
        tipoDocumento: serie.tipoDocumento,
        numeroInicial: (serie.ultimoNumero ?? 0) + 1,
        activa: serie.activa,
        porDefecto: serie.porDefecto,
        plantilla: serie.plantillaElegida ?? null,
      },
    });
    sendOk(res, serie, undefined, 201);
  }),

  actualizar: asyncHandler(async (req, res) => {
    const b = req.body ?? {};
    // Solo lo que se puede cambiar: el codigo y el tipo no; el numero inicial, solo sin documentos.
    // La plantilla vale para lo que se cree o se guarde despues (las emitidas conservan la suya).
    // La serie de antes, para el rastro (si no existe, el cambio da su propio error).
    const antes = await serieDeAntes(req.companyId!, req.params.id);
    const serie = await actualizarSerie(req.companyId!, req.params.id, {
      descripcion: b.descripcion,
      activa: b.activa,
      porDefecto: b.porDefecto,
      numeroInicial: b.numeroInicial,
      plantilla: b.plantilla,
      observacionesDefecto: b.observacionesDefecto,
    });
    await registrarAuditoria({
      userId: req.user!.userId,
      companyId: req.companyId,
      action: 'EDITAR_SERIE',
      resourceType: 'SERIE',
      resourceId: serie.id,
      meta: { codigo: serie.codigo, tipoDocumento: serie.tipoDocumento, cambios: cambiosDeSerie(antes, serie) },
    });
    sendOk(res, serie);
  }),
};
