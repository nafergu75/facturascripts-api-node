import { asyncHandler } from '../utils/async-handler';
import { sendOk, sendMessage } from '../utils/response';
import { badRequest, notImplemented } from '../utils/http-errors';
import { incomeInvoicesService, CrearFacturaIngresoDTO, ESTADOS_COBRO } from '../services/income-invoices.service';
import { avisosFactura, pdfParaDescargar } from '../services/facturaPdf.service';
import { registrarAuditoria } from '../services/auditoria.service';
import { accountingHooksService, type ResultadoContabilizacion } from '../services/accounting-hooks.service';
import { archivarVentaSinRomper } from '../services/archivoFacturas.service';
import { contextoFiscalEmpresa, sugerirOperacion } from '../services/fiscalidad-venta.service';
import { buscarOriginalesVenta, datosParaRectificarVenta, opcionesRectificativa } from '../services/rectificativasVenta.service';
import type { IncomeInvoiceResp } from '../services/income-invoices.service';
import { resumenCobrosClientes } from '../services/cobrosClientes.service';
import { ventasEmitidasSinAsiento } from '../services/ventasSinAsiento.service';
import { ejercicioOActual } from '../utils/anios';
import { detalleFalloBD, motivoSinAsiento } from '../utils/errores-bd';
import { dispararEnvioTrasEmitir } from '../services/verifactu/disparoEnvio';

/** Datos de divisa para la auditoria: total en moneda de cuenta y en la de la factura. */
function metaDivisa(f: { totalFactura: number; moneda: string; totalFacturaDoc: number; tipoCambio: number; fuenteTipoCambio: string }) {
  return { total: f.totalFactura, moneda: f.moneda, totalDoc: f.totalFacturaDoc, tipoCambio: f.tipoCambio, fuente: f.fuenteTipoCambio };
}

/** Lo que queda en AuditLog de una rectificativa: forma, motivo, facturas que rectifica o periodo. */
function metaRectificativa(f: IncomeInvoiceResp) {
  const r = f.rectificativa;
  if (!f.esRectificativa || !r) return {};
  return {
    rectificativa: {
      tipoFactura: f.tipoFactura,
      forma: r.forma,
      motivo: r.motivo,
      originales: r.originales.map((o) => (o.id ? { id: o.id, numero: o.numeroCompleto } : { numero: o.numeroCompleto, fecha: o.fecha, partidaId: o.partidaId })),
      periodo: r.periodo,
      // R4 que sube el IVA de un 303 ya presentado, emitida con la confirmacion: queda la marca (hay que presentar una complementaria).
      ...(f.avisosFiscales?.some((a) => a.codigo === 'RECTIFICAR_303') ? { rectificar303: { fechaIva: f.fechaOperacion ?? null } } : {}),
    },
  };
}

const textoQuery = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 100) : undefined);
const fechaQuery = (v: unknown, campo: string): string | undefined => {
  const t = textoQuery(v);
  if (t === undefined) return undefined;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(t)) throw badRequest(`La fecha «${campo}» no es válida (AAAA-MM-DD).`, { campo });
  return t;
};
/** Como fechaQuery, y ademas que exista (2026-13-01 o 2026-02-30 no). */
const fechaRealQuery = (v: unknown, campo: string): string | undefined => {
  const t = fechaQuery(v, campo);
  const d = t === undefined ? null : new Date(`${t}T00:00:00Z`);
  if (d && (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== t)) {
    throw badRequest(`La fecha «${campo}» no es válida (AAAA-MM-DD).`, { campo });
  }
  return t;
};

/**
 * Contabiliza una factura recien emitida, la guarda en el archivo de su
 * trimestre y dispara su envio a VERI*FACTU. No es critico: si falla (p. ej.
 * sin plan contable o sin almacenamiento), la factura queda emitida y se puede
 * contabilizar o archivar a mano (Archivo > Completar historial).
 */
async function contabilizar(companyId: string, invoiceId: string): Promise<ResultadoContabilizacion> {
  let r: ResultadoContabilizacion;
  try {
    r = await accountingHooksService.onIncomeInvoiceConfirmed(companyId, invoiceId);
  } catch (err) {
    console.error(`Aviso: no se pudo contabilizar automáticamente la factura ${invoiceId}:`, detalleFalloBD(err) ?? (err instanceof Error ? err.message : String(err)));
    r = { contabilizada: false, motivo: motivoSinAsiento(err) };
  }
  await archivarVentaSinRomper(companyId, invoiceId);
  // Si lleva registro de VERI*FACTU, se envia a la AEAT en segundo plano (sin retrasar la respuesta).
  dispararEnvioTrasEmitir(companyId, invoiceId);
  return r;
}

/**
 * La factura emitida con lo que ha pasado al contabilizarla: `contabilizada:
 * false` y el motivo si no tiene asiento (la ficha muestra "Emitida sin asiento").
 */
function conContabilidad<T extends object>(factura: T, r: ResultadoContabilizacion) {
  return { ...factura, contabilizada: r.contabilizada, ...(r.contabilizada ? {} : { motivoSinAsiento: r.motivo ?? null }) };
}

export const incomeInvoicesController = {
  /**
   * POST /api/invoices/income
   * Crear una factura de ingreso completa (cliente+líneas+totales).
   */
  crearIngreso: asyncHandler(async (req, res) => {
    // companyId va despues: el cuerpo no puede elegir la empresa.
    const dto: CrearFacturaIngresoDTO = {
      ...req.body,
      companyId: req.companyId!,
    };

    const factura = await incomeInvoicesService.crearIngreso(dto);

    await registrarAuditoria({
      userId: req.user?.userId || 'unknown',
      companyId: req.companyId,
      action: factura.estadoDocumento === 'PROFORMA' ? 'CREAR_PROFORMA' : 'CREAR_FACTURA_INGRESO',
      resourceType: 'INCOME_INVOICE',
      resourceId: factura.id,
      meta: {
        numeroCompleto: factura.numeroCompleto,
        ...metaDivisa(factura),
        cliente: factura.customerId,
        tipoOperacion: factura.tipoOperacion ?? null,
        ...metaRectificativa(factura),
      },
    });

    // Si se ha emitido directamente (no borrador), se contabiliza como al finalizar.
    if (factura.estadoDocumento === 'FINAL') {
      sendOk(res, { invoice: conContabilidad(factura, await contabilizar(req.companyId!, factura.id)) }, undefined, 201);
      return;
    }

    sendOk(res, { invoice: factura }, undefined, 201);
  }),

  /** PUT /:id — modifica un borrador (las emitidas no se tocan). */
  actualizar: asyncHandler(async (req, res) => {
    const factura = await incomeInvoicesService.actualizarBorrador(req.companyId!, req.params.id, req.body ?? {});
    sendOk(res, { invoice: factura });
  }),

  /** DELETE /:id — borra un borrador o una proforma pendiente. */
  eliminar: asyncHandler(async (req, res) => {
    const actual = await incomeInvoicesService.obtenerPorId(req.companyId!, req.params.id);
    const esProforma = actual.estadoDocumento === 'PROFORMA';
    await incomeInvoicesService.eliminarBorrador(req.companyId!, req.params.id);
    await registrarAuditoria({
      userId: req.user?.userId || 'unknown',
      companyId: req.companyId,
      action: esProforma ? 'BORRAR_PROFORMA' : 'BORRAR_BORRADOR_FACTURA',
      resourceType: 'INCOME_INVOICE',
      resourceId: req.params.id,
      meta: esProforma ? { numeroCompleto: actual.numeroCompleto } : undefined,
    });
    sendMessage(res, esProforma ? 'Proforma eliminada.' : 'Borrador eliminado.');
  }),

  /**
   * POST /:id/pasar-a-factura — la proforma aceptada pasa a un borrador de
   * factura (serie de facturas por defecto). Devuelve la factura nueva.
   */
  pasarAFactura: asyncHandler(async (req, res) => {
    const factura = await incomeInvoicesService.pasarProformaAFactura(req.companyId!, req.params.id);
    await registrarAuditoria({
      userId: req.user?.userId || 'unknown',
      companyId: req.companyId,
      action: 'PASAR_PROFORMA_A_FACTURA',
      resourceType: 'INCOME_INVOICE',
      resourceId: req.params.id,
      meta: { facturaId: factura.id },
    });
    sendOk(res, { invoice: factura }, undefined, 201);
  }),

  /** POST /:id/rechazar — el cliente no acepta la proforma. */
  rechazar: asyncHandler(async (req, res) => {
    const proforma = await incomeInvoicesService.rechazarProforma(req.companyId!, req.params.id);
    await registrarAuditoria({
      userId: req.user?.userId || 'unknown',
      companyId: req.companyId,
      action: 'RECHAZAR_PROFORMA',
      resourceType: 'INCOME_INVOICE',
      resourceId: req.params.id,
      meta: { numeroCompleto: proforma.numeroCompleto },
    });
    sendOk(res, { invoice: proforma });
  }),

  /** POST /:id/finalizar — emite el borrador: numero de la serie y datos congelados. */
  finalizar: asyncHandler(async (req, res) => {
    const factura = await incomeInvoicesService.finalizar(req.companyId!, req.params.id, {
      fechaEmision: req.body?.fechaEmision,
      tipoCambio: req.body?.tipoCambio,
      confirmaDevengoFuera: req.body?.confirmaDevengoFuera === true,
    });
    await registrarAuditoria({
      userId: req.user?.userId || 'unknown',
      companyId: req.companyId,
      action: 'EMITIR_FACTURA_INGRESO',
      resourceType: 'INCOME_INVOICE',
      resourceId: factura.id,
      meta: { numeroCompleto: factura.numeroCompleto, ...metaDivisa(factura), tipoOperacion: factura.tipoOperacion ?? null, ...metaRectificativa(factura) },
    });
    sendOk(res, { invoice: conContabilidad(factura, await contabilizar(req.companyId!, factura.id)) });
  }),

  /** GET /rectificativas/opciones — motivos (con su tipo R1-R4) y series de rectificativas. */
  opcionesRectificativa: asyncHandler(async (req, res) => {
    sendOk(res, await opcionesRectificativa(req.companyId!));
  }),

  /** GET /originales — facturas emitidas que se pueden rectificar (y cobros de 2026 pendientes del cliente). */
  originales: asyncHandler(async (req, res) => {
    const q = req.query;
    const ticket = q.ticket === '1' || q.ticket === 'true' ? true : q.ticket === '0' || q.ticket === 'false' ? false : undefined;
    sendOk(
      res,
      await buscarOriginalesVenta(req.companyId!, {
        q: textoQuery(q.q),
        numero: textoQuery(q.numero),
        customerId: textoQuery(q.customerId),
        desde: fechaQuery(q.desde, 'desde'),
        hasta: fechaQuery(q.hasta, 'hasta'),
        ticket,
        take: q.take !== undefined ? Number(q.take) : undefined,
      }),
    );
  }),

  /** GET /:id/rectificar — datos para prellenar una rectificativa de esta factura. */
  paraRectificar: asyncHandler(async (req, res) => {
    sendOk(res, await datosParaRectificarVenta(req.companyId!, req.params.id));
  }),

  /** POST /:id/duplicar — copia la factura en un borrador nuevo. */
  duplicar: asyncHandler(async (req, res) => {
    const factura = await incomeInvoicesService.duplicar(req.companyId!, req.params.id);
    sendOk(res, { invoice: factura }, undefined, 201);
  }),

  /** GET /:id/avisos — datos que faltan para que la factura salga completa. */
  avisos: asyncHandler(async (req, res) => {
    sendOk(res, { avisos: await avisosFactura(req.companyId!, req.params.id) });
  }),

  /**
   * GET /:id/pdf — la factura en PDF (o el borrador, marcado como tal). Una
   * factura del lector da su original o la copia de registro marcada.
   */
  pdf: asyncHandler(async (req, res) => {
    const { nombre, contenido } = await pdfParaDescargar(req.companyId!, req.params.id);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${nombre}"`);
    res.send(contenido);
  }),

  /**
   * GET /api/invoices/income
   * Listar facturas de ingreso con filtros.
   */
  listar: asyncHandler(async (req, res) => {
    const resultado = await incomeInvoicesService.listar(req.companyId!, {
      estado: req.query.estado as string | undefined,
      estadoDocumento: req.query.estadoDocumento as string | undefined,
      customerId: req.query.customerId as string | undefined,
      desde: req.query.desde as string | undefined,
      hasta: req.query.hasta as string | undefined,
      tipoOperacion: req.query.tipoOperacion as string | undefined,
      moneda: req.query.moneda as string | undefined,
      skip: req.query.skip ? Number(req.query.skip) : 0,
      take: req.query.take ? Number(req.query.take) : 20,
    });

    sendOk(res, resultado);
  }),

  /**
   * GET /api/invoices/income/:id
   * Obtener una factura por ID.
   */
  obtenerPorId: asyncHandler(async (req, res) => {
    const factura = await incomeInvoicesService.obtenerPorId(req.companyId!, req.params.id);
    sendOk(res, { invoice: factura });
  }),

  /**
   * PATCH /api/invoices/income/:id/status
   * Cambiar estado de la factura (ej. PENDING -> PAID).
   */
  cambiarEstado: asyncHandler(async (req, res) => {
    const nuevoEstado = String(req.body?.estado ?? '').toUpperCase();
    if (!(ESTADOS_COBRO as readonly string[]).includes(nuevoEstado)) {
      throw badRequest(`Estado de cobro no válido. Usa: ${ESTADOS_COBRO.join(', ')}. Para emitir un borrador, finalízalo.`);
    }

    const b = req.body ?? {};
    const vacio = (v: unknown) => v === undefined || v === null || v === '';
    const factura = await incomeInvoicesService.cambiarEstado(req.companyId!, req.params.id, nuevoEstado, {
      fecha: b.fecha,
      cuentaBancariaId: b.cuentaBancariaId,
      caja: b.caja === true || b.caja === 'true',
      nota: b.nota,
      userId: req.user?.userId,
      // Cobro en divisa: tipo del dia, lo recibido en el banco y la comision.
      tipoCambio: vacio(b.tipoCambio) ? undefined : b.tipoCambio,
      importeRecibido: vacio(b.importeRecibido) ? undefined : Number(b.importeRecibido),
      comisionBancaria: vacio(b.comisionBancaria) ? undefined : Number(b.comisionBancaria),
    });

    await registrarAuditoria({
      userId: req.user?.userId || 'unknown',
      companyId: req.companyId,
      action: 'CAMBIAR_ESTADO_FACTURA_INGRESO',
      resourceType: 'INCOME_INVOICE',
      resourceId: req.params.id,
      meta: { nuevoEstado, numeroCompleto: factura.numeroCompleto },
    });

    sendOk(res, { invoice: factura });
  }),

  /**
   * POST /api/invoices/income/:id/credit-note
   * Crear factura rectificativa (abono).
   */
  crearRectificativa: asyncHandler(async (req, res) => {
    const b = req.body ?? {};
    const factura = await incomeInvoicesService.crearRectificativa(req.companyId!, req.params.id, {
      motivo: b.motivo,
      lineas: b.lineas,
      tipoFactura: b.tipoFactura,
      tipoRectificativa: b.tipoRectificativa,
      serie: b.serie,
      borrador: b.borrador,
      // Se heredan de la original: solo sirven para rechazar otra moneda, otro tipo u otra operacion.
      moneda: b.moneda,
      tipoCambio: b.tipoCambio,
      tipoOperacion: b.tipoOperacion,
    });
    const contable = factura.estadoDocumento === 'FINAL' ? await contabilizar(req.companyId!, factura.id) : null;

    await registrarAuditoria({
      userId: req.user?.userId || 'unknown',
      companyId: req.companyId,
      action: 'CREAR_FACTURA_RECTIFICATIVA',
      resourceType: 'INCOME_INVOICE',
      resourceId: factura.id,
      meta: { original: req.params.id, numeroCompleto: factura.numeroCompleto, ...metaDivisa(factura), ...metaRectificativa(factura) },
    });

    sendOk(res, { invoice: contable ? conContabilidad(factura, contable) : factura }, undefined, 201);
  }),

  /**
   * POST /api/invoices/income/:id/send-email
   * TODO: Enviar factura por email (requiere configuración SMTP + render PDF).
   */
  enviarEmail: asyncHandler(async (req) => {
    void req;
    throw notImplemented('Envío de email pendiente. Requiere configurar SMTP + render PDF (plantilla de factura).');
  }),

  /**
   * POST /api/invoices/income/:id/make-recurring
   * TODO: Crear factura periódica (requiere configuración de recurrencia + job).
   */
  hacerRecurrente: asyncHandler(async (req) => {
    void req;
    throw notImplemented('Facturas periódicas pendientes. Requiere job scheduler + persistencia de patrón de recurrencia.');
  }),

  /** GET /tipos-operacion?customerId= — contexto fiscal del formulario de factura. */
  tiposOperacion: asyncHandler(async (req, res) => {
    const customerId = typeof req.query.customerId === 'string' && req.query.customerId ? req.query.customerId : undefined;
    sendOk(res, await contextoFiscalEmpresa(req.companyId!, customerId));
  }),

  /** POST /sugerir-operacion — sugerencia y revision fiscal sin guardar nada. */
  sugerirOperacion: asyncHandler(async (req, res) => {
    const b = req.body ?? {};
    sendOk(
      res,
      await sugerirOperacion(req.companyId!, {
        customerId: typeof b.customerId === 'string' ? b.customerId : undefined,
        cliente: b.cliente,
        lineas: b.lineas,
        tipoOperacion: b.tipoOperacion,
        causaExencion: b.causaExencion,
        referenciaLegal: b.referenciaLegal,
        tipoFactura: b.tipoFactura,
        modo: b.modo,
      }),
    );
  }),

  /**
   * GET /api/invoices/income/resumen/periodo
   * Obtener resumen de ingresos por período (para el dashboard).
   */
  resumenPeriodo: asyncHandler(async (req, res) => {
    const resumen = await incomeInvoicesService.resumenPorPeriodo(
      req.companyId!,
      req.query.desde as string | undefined,
      req.query.hasta as string | undefined,
    );

    sendOk(res, { resumen });
  }),

  /**
   * GET /stats/cobros?anio=AAAA
   * Cobros de clientes para el panel: pendiente (de cualquier año) y vencido,
   * cobrado en el año y las próximas facturas a cobrar.
   */
  estadisticasCobros: asyncHandler(async (req, res) => {
    const anio = ejercicioOActual(req.query.anio, { campo: 'anio' });
    sendOk(res, await resumenCobrosClientes(req.companyId!, anio));
  }),

  /**
   * GET /control/sin-asiento?anio=AAAA | ?desde=AAAA-MM-DD&hasta=AAAA-MM-DD
   * Ventas emitidas sin asiento (CAL-02): cuentan en el IVA pero no en la
   * contabilidad. Por defecto, el año (el actual si no se da).
   */
  sinAsiento: asyncHandler(async (req, res) => {
    const anio = ejercicioOActual(req.query.anio, { campo: 'anio' });
    const desde = fechaRealQuery(req.query.desde, 'desde') ?? `${anio}-01-01`;
    const hasta = fechaRealQuery(req.query.hasta, 'hasta') ?? `${anio}-12-31`;
    if (desde > hasta) throw badRequest('La fecha «desde» es posterior a «hasta».', { campo: 'desde' });
    sendOk(res, await ventasEmitidasSinAsiento(req.companyId!, { desde, hasta }));
  }),
};
