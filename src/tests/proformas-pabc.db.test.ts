/**
 * Proformas PA, PB y PC sobre BD real (peticion del 29-10: «en las proformas
 * necesito los tres modelos de factura y las nombraremos PA, PB, PC»).
 *
 *  - Empresa de servicios sin casillas (como IFBIOSOLUCIONES): solo la PC
 *    (predeterminada, con la plantilla C); su primera proforma es la PC-1 y
 *    pasa a factura en la C con el mismo descuento y los mismos importes.
 *  - Empresa con «Repercuto el IEEPNR» y «Vendo ceramica» (como NEWZELAND):
 *    PA (plantilla A), PB (plantilla B) y PC, cada una con su numeracion. La
 *    NZ004_26 en la PA y la NZ013_26 en la PB con sus cifras exactas y su PDF
 *    (dibujo de su plantilla y titulo de proforma); PA pasa a la A y PB a la B
 *    conservando todos los datos de la plantilla.
 *  - Errores al pasar a factura: la serie de destino desactivada o con otra
 *    plantilla, 400 sin crear nada.
 *  - Casillas marcadas despues, y empresa de EE. UU.
 *  - Empresas de antes con la P: con proformas sigue siendo la predeterminada;
 *    vacia, pasa a serlo la PC; dos lecturas a la vez, una sola PC.
 *  - Sin efectos fiscales: ni asiento ni registro de VERI*FACTU, y la red de
 *    seguridad no las bloquea.
 *  - El lector no guarda ventas de otro programa en la PA, la PB ni la PC.
 *
 * Datos ficticios (el repo es publico). Pasa tambien con connection_limit=1.
 */
import { describe, it, expect, beforeAll } from '@jest/globals';
import { randomBytes } from 'crypto';
import express from 'express';
import request from 'supertest';
import { prisma } from '../config/database';
import seriesRoutes from '../routes/series.routes';
import ajustesFacturacionRoutes from '../routes/ajustesFacturacion.routes';
import incomeInvoicesRoutes from '../routes/income-invoices.routes';
import { errorMiddleware } from '../middleware/error.middleware';
import { asegurarPlanContableEmpresa } from '../services/chart-of-accounts.service';
import { incomeInvoicesService, type CrearLineaIngresoDTO } from '../services/income-invoices.service';
import { datosPdfFactura, generarPdfFactura } from '../services/facturaPdf.service';
import { obtenerFacturasFiscales } from '../services/impuestosCalculo.service';
import { CODIGO_VERIFACTU_INACTIVO } from '../services/verifactu/redSeguridad';
import { hoyEspana } from '../utils/fechas';
import { LINEAS_NZ004, TOTALES_NZ004 } from './muestra-nz004';
import { LINEAS_NZ013, TOTALES_NZ013 } from './muestra-nz013';
import { textosDePdf } from './texto-pdf';

const SUFIJO = `${Date.now()}${randomBytes(2).toString('hex')}`;
/** Española de servicios, sin casillas (como IFBIOSOLUCIONES). */
const SERV = `pabc-serv-${SUFIJO}`;
/** Española con las dos casillas (como NEWZELAND). */
const NZ = `pabc-nz-${SUFIJO}`;
/** Española que marca las casillas despues. */
const CASILLAS = `pabc-casillas-${SUFIJO}`;
const US = `pabc-us-${SUFIJO}`;
/** Empresas de antes, con su serie P: con proformas, vacia y leida dos veces a la vez. */
const ANTES_CON = `pabc-antes-con-${SUFIJO}`;
const ANTES_VACIA = `pabc-antes-vacia-${SUFIJO}`;
const ANTES_CARRERA = `pabc-antes-carrera-${SUFIJO}`;
/** Para los efectos fiscales y la red de seguridad de VERI*FACTU. */
const RED = `pabc-red-${SUFIJO}`;
const EMPRESAS = [SERV, NZ, CASILLAS, US, ANTES_CON, ANTES_VACIA, ANTES_CARRERA, RED];
const ESPANOLAS = EMPRESAS.filter((e) => e !== US);

const app = express();
app.use(express.json());
app.use('/companies/:companyId', (req, _res, next) => {
  req.user = { userId: 'u-admin', roles: ['admin'], rolesPorEmpresa: { [req.params.companyId]: ['admin'] } } as never;
  req.companyId = req.params.companyId;
  next();
});
app.use('/companies/:companyId/ajustes-facturacion', ajustesFacturacionRoutes);
app.use('/companies/:companyId/series', seriesRoutes);
app.use('/companies/:companyId/income-invoices', incomeInvoicesRoutes);
app.use(errorMiddleware);

type SerieResp = {
  observacionesDefecto: string | null;
  id: string;
  codigo: string;
  descripcion: string;
  tipoDocumento: string;
  activa: boolean;
  porDefecto: boolean;
  plantilla: string;
  plantillaElegida: string | null;
  motivoPlantilla: string;
  numeroSiguiente: number;
  documentos: number;
};
const series = async (empresa: string, tipo?: string): Promise<SerieResp[]> => {
  const res = await request(app).get(`/companies/${empresa}/series${tipo ? `?tipoDocumento=${tipo}` : ''}`);
  expect(res.status).toBe(200);
  return res.body.data;
};
const serie = async (empresa: string, codigo: string) => (await series(empresa)).find((s) => s.codigo === codigo);
const guardarAjustes = (empresa: string, body: object) => request(app).put(`/companies/${empresa}/ajustes-facturacion`).send(body);
const cambiarSerie = async (empresa: string, codigo: string, body: object) => {
  const s = await serie(empresa, codigo);
  const res = await request(app).put(`/companies/${empresa}/series/${s!.id}`).send(body);
  expect([codigo, res.status]).toEqual([codigo, 200]);
};
const pasarPorHttp = (empresa: string, id: string) => request(app).post(`/companies/${empresa}/income-invoices/${id}/pasar-a-factura`).send({});

const clientes: Record<string, string> = {};
const HOY = hoyEspana();
const servicio = (precio = 100, extra: Partial<CrearLineaIngresoDTO> = {}): CrearLineaIngresoDTO => ({ descripcion: 'Servicio', cantidad: 1, precioUnitario: precio, tipoIva: 21, ...extra });
const proforma = (empresa: string, extra: Record<string, unknown> = {}) =>
  incomeInvoicesService.crearIngreso({ companyId: empresa, customer: { id: clientes[empresa] }, fechaEmision: HOY, lineas: [servicio()], proforma: true, ...extra } as never);

// ---------- NZ004_26 (plantilla A) ----------

const lineasNz004 = (): CrearLineaIngresoDTO[] =>
  LINEAS_NZ004.map((l) => ({
    descripcion: l.descripcion,
    textoAdicional: l.textoAdicional,
    packs: l.packs,
    cantidad: l.cantidad,
    kgPlastico: l.kgPlastico,
    precioUnitario: l.precioUnitario,
    tipoIva: 21,
  }));
const proformaNz004 = (empresa: string, extra: Record<string, unknown> = {}) =>
  proforma(empresa, { serie: 'PA', fechaEmision: '2026-03-04', lineas: lineasNz004(), pesoBrutoKg: TOTALES_NZ004.pesoBrutoKg, ...extra });

type Resp = Awaited<ReturnType<typeof incomeInvoicesService.crearIngreso>>;

/** Las cifras exactas de NZ004_26: base 7.152,63 (6.974,88 + IEEPNR 177,75), IVA 1.502,05 por tipo y total 8.654,68. */
function cifrasNz004(f: Resp) {
  expect([f.baseTotal, f.ivaTotal, f.totalFactura]).toEqual([TOTALES_NZ004.base, TOTALES_NZ004.iva, TOTALES_NZ004.total]);
  expect(f.plantillaId).toBe('A');
  expect(f.resumenEnvases).toEqual({ kgPlastico: TOTALES_NZ004.kgPlastico, packs: TOTALES_NZ004.packs, uds: TOTALES_NZ004.uds, ieepnr: TOTALES_NZ004.ieepnr });
  expect(f.lineas.map((l) => [l.packs, l.cantidad, l.kgPlastico, l.ieepnrImporte, l.textoAdicional])).toEqual(
    LINEAS_NZ004.map((l) => [l.packs, l.cantidad, l.kgPlastico, l.ieepnr, l.textoAdicional]),
  );
  expect(f.lineas.map((l) => Math.round(l.baseLineDoc * 100 - l.ieepnrImporte * 100) / 100)).toEqual(LINEAS_NZ004.map((l) => l.totalArticulo));
}

// ---------- NZ013_26 (plantilla B) ----------

const OBRA = 'Reforma ficticia, calle Falsa 1';
const lineasNz013 = (): CrearLineaIngresoDTO[] =>
  LINEAS_NZ013.map((l) => ({
    descripcion: l.descripcion,
    textoAdicional: l.textoAdicional,
    cantidad: l.cantidad,
    precioUnitario: l.precioUnitario,
    tipoIva: 21,
    ...(l.cargoPalets
      ? { cargoPalets: true }
      : { palets: l.palets, cajas: l.cajas, metros2: l.metros2, piezas: l.piezas, formato: l.formato, calidad: l.calidad, unidadPrecio: l.unidadPrecio }),
  }));
const proformaNz013 = (empresa: string, extra: Record<string, unknown> = {}) =>
  proforma(empresa, {
    serie: 'PB',
    fechaEmision: '2026-07-10',
    lineas: lineasNz013(),
    obra: OBRA,
    pesoNetoKg: TOTALES_NZ013.pesoNetoKg,
    pesoBrutoKg: TOTALES_NZ013.pesoBrutoKg,
    observaciones: TOTALES_NZ013.observaciones,
    ...extra,
  });

/** Las cifras exactas de NZ013_26: TOTAL BRUTO 600,74, IVA 126,16 y TOTAL 726,90; palets 1, cajas 13, m2 12,94 y piezas 38. */
function cifrasNz013(f: Resp) {
  expect([f.baseTotal, f.ivaTotal, f.totalFactura]).toEqual([TOTALES_NZ013.base, TOTALES_NZ013.iva, TOTALES_NZ013.total]);
  expect(f.plantillaId).toBe('B');
  expect(f.lineas.map((l) => l.baseLineDoc)).toEqual(LINEAS_NZ013.map((l) => l.importe));
  expect(f.resumenCeramica).toEqual({
    palets: TOTALES_NZ013.palets,
    cajas: TOTALES_NZ013.cajas,
    metros2: TOTALES_NZ013.metros2,
    piezas: TOTALES_NZ013.piezas,
    pesoKg: 0,
    cargoPalets: { cantidad: 1, importe: 9 },
  });
  expect([f.obra, f.pesoNetoKg, f.pesoBrutoKg, f.observaciones]).toEqual([OBRA, TOTALES_NZ013.pesoNetoKg, TOTALES_NZ013.pesoBrutoKg, TOTALES_NZ013.observaciones]);
}

/** Los datos de ceramica de cada linea, para comparar la proforma con su factura. */
const ceramicaDeLineas = (f: Resp) =>
  f.lineas.map((l) => [l.descripcion, l.textoAdicional, l.palets, l.cajas, l.metros2, l.piezas, l.formato, l.calidad, l.unidadPrecio, l.cargoPalets, l.cuenta, l.cantidad, l.precioUnitario]);

/** Una proforma que no ha pasado a factura: sigue PENDIENTE y sin factura enlazada. */
async function sigueSinPasar(empresa: string, id: string) {
  expect(await prisma.incomeInvoice.count({ where: { companyId: empresa, proformaId: id } })).toBe(0);
  const p = await incomeInvoicesService.obtenerPorId(empresa, id);
  expect([p.estado, p.facturaGeneradaId ?? null]).toEqual(['PENDIENTE', null]);
}

beforeAll(async () => {
  for (const id of EMPRESAS) {
    await prisma.company.create({ data: { id, name: `Proformas ${id}`, fsBaseUrl: 'http://localhost:8080', fsApiKeyEnc: 'k' } });
  }
  for (const id of ESPANOLAS) {
    await prisma.legalConfig.create({ data: { companyId: id, tipoSociedad: 'SL', denominacion: `PROFORMAS ${id.toUpperCase()} SL`, nif: 'B12345674' } });
    clientes[id] = (
      await prisma.customer.create({
        data: { companyId: id, nombreFiscal: 'CLIENTE FICTICIO SL', nifCif: '00000000T', direccion: 'CALLE FALSA, 1', cp: '46000', municipio: 'VALENCIA', provincia: 'VALENCIA' },
      })
    ).id;
  }
  await prisma.legalConfig.create({ data: { companyId: US, tipoSociedad: 'LLC', pais: 'US', monedaCuenta: 'USD', denominacion: 'PROFORMAS TEST LLC', nif: '12-3456789' } });
  // NEWZELAND: el plan (para la cuenta del cargo de palets) y las dos casillas ANTES de abrir las series.
  await asegurarPlanContableEmpresa(NZ);
  const r = await guardarAjustes(NZ, { ieepnrRepercute: true, vendeCeramica: true, cuentaPalets: '704' });
  expect(r.status).toBe(200);
});

describe('empresa de servicios sin casillas (como IFBIOSOLUCIONES)', () => {
  it('solo la PC en proformas: predeterminada, activa, «Proformas de servicios» y la plantilla C por su código', async () => {
    const proformas = await series(SERV, 'PROFORMA');
    expect(proformas).toEqual([
      expect.objectContaining({
        codigo: 'PC',
        descripcion: 'Proformas de servicios',
        tipoDocumento: 'PROFORMA',
        activa: true,
        porDefecto: true,
        plantilla: 'C',
        plantillaElegida: null,
        motivoPlantilla: 'serieC',
        numeroSiguiente: 1,
        documentos: 0,
      }),
    ]);
    // Facturas: la A (predeterminada, estándar sin el IEEPNR) y la C; rectificativas: la R.
    const todas = await series(SERV);
    expect(todas.map((s) => [s.tipoDocumento, s.codigo, s.porDefecto, s.plantilla])).toEqual([
      ['FACTURA', 'A', true, 'default'],
      ['FACTURA', 'C', false, 'C'],
      ['PROFORMA', 'PC', true, 'C'],
      ['RECTIFICATIVA', 'R', true, 'default'],
    ]);
  });

  it('la primera proforma sin indicar la serie es la PC-1, con la plantilla C; la PA y la PB no existen', async () => {
    const p = await proforma(SERV);
    expect([p.serie, p.numeroCompleto, p.plantillaId, p.estadoDocumento, p.estado]).toEqual(['PC', 'PC-1', 'C', 'PROFORMA', 'PENDIENTE']);
    for (const codigo of ['PA', 'PB']) await expect(proforma(SERV, { serie: codigo })).rejects.toMatchObject({ statusCode: 400 });
  });

  it('PC → C: borrador en la C con la plantilla C, el mismo descuento y los mismos importes; la proforma queda aceptada', async () => {
    // 3 × 10 € al 5 %: base 28,50. El IVA (5,985) cae en medio céntimo: se compara con el de la proforma.
    const p = await proforma(SERV, { lineas: [{ descripcion: 'Mantenimiento', cantidad: 3, precioUnitario: 10, descuentoPorcentaje: 5, tipoIva: 21 }] });
    expect([p.serie, p.plantillaId, p.baseTotal]).toEqual(['PC', 'C', 28.5]);
    const f = await incomeInvoicesService.pasarProformaAFactura(SERV, p.id);
    expect([f.serie, f.plantillaId, f.estadoDocumento, f.numero, f.proformaId]).toEqual(['C', 'C', 'BORRADOR', null, p.id]);
    expect([f.baseTotal, f.ivaTotal, f.totalFactura]).toEqual([p.baseTotal, p.ivaTotal, p.totalFactura]);
    expect(f.lineas.map((l) => [l.descripcion, l.cantidad, l.precioUnitario, l.descuentoPorcentaje, l.tipoIva])).toEqual([['Mantenimiento', 3, 10, 5, 21]]);
    expect((await prisma.incomeInvoice.findUniqueOrThrow({ where: { id: f.id } })).origen).toBe('copia');
    expect(await incomeInvoicesService.obtenerPorId(SERV, p.id)).toMatchObject({ estado: 'ACEPTADA', facturaGeneradaId: f.id });
    // Al emitirla, C-1 con los mismos importes.
    const emitida = await incomeInvoicesService.finalizar(SERV, f.id);
    expect([emitida.numeroCompleto, emitida.baseTotal, emitida.ivaTotal, emitida.totalFactura]).toEqual(['C-1', p.baseTotal, p.ivaTotal, p.totalFactura]);
  });

  it('el PDF de la PC sale con el dibujo de siempre, su número y el título de proforma', async () => {
    const p = await proforma(SERV);
    const { datos, nombre } = await datosPdfFactura(SERV, p.id);
    expect([nombre, datos.plantilla, datos.verifactu ?? null]).toEqual([`proforma_${p.numeroCompleto}.pdf`, 'C', null]);
    const pdf = await generarPdfFactura(SERV, p.id);
    expect(pdf.nombre).toMatch(/^proforma_PC-\d+\.pdf$/);
    const textos = (await textosDePdf(pdf.contenido)).map((t) => t.texto);
    expect(textos.some((t) => /Factura proforma/i.test(t))).toBe(true);
    expect(textos.some((t) => t.includes(p.numeroCompleto!))).toBe(true);
    expect(textos.some((t) => t.includes('Documento sin validez fiscal. No es una factura.'))).toBe(true);
  });
});

describe('empresa con las dos casillas (como NEWZELAND)', () => {
  let pa1 = '';
  let pb1 = '';

  it('PA, PB y PC con su plantilla y su motivo, cada una con su numeración; la A y la PC, predeterminadas', async () => {
    const por = Object.fromEntries((await series(NZ)).map((s) => [s.codigo, [s.tipoDocumento, s.descripcion, s.porDefecto, s.plantilla, s.motivoPlantilla, s.numeroSiguiente]]));
    expect(por).toEqual({
      A: ['FACTURA', 'Serie general', true, 'A', 'ieepnr', 1],
      B: ['FACTURA', 'Cerámica y materiales de construcción', false, 'B', 'ceramica', 1],
      C: ['FACTURA', 'Prestaciones de servicios', false, 'C', 'serieC', 1],
      PA: ['PROFORMA', 'Proformas de envases', false, 'A', 'ieepnr', 1],
      PB: ['PROFORMA', 'Proformas de cerámica', false, 'B', 'ceramica', 1],
      PC: ['PROFORMA', 'Proformas de servicios', true, 'C', 'serieC', 1],
      R: ['RECTIFICATIVA', 'Facturas rectificativas', true, 'default', 'estandar', 1],
    });
  });

  it('NZ004_26 en la PA: las cifras exactas, el peso bruto, los textos adicionales y el PDF con el dibujo A y «FACTURA PROFORMA»', async () => {
    const p = await proformaNz004(NZ);
    pa1 = p.id;
    cifrasNz004(p);
    expect([p.serie, p.numeroCompleto, p.estadoDocumento, p.pesoBrutoKg]).toEqual(['PA', 'PA-1', 'PROFORMA', TOTALES_NZ004.pesoBrutoKg]);
    const { datos } = await datosPdfFactura(NZ, p.id);
    expect([datos.plantilla, datos.verifactu ?? null]).toEqual(['A', null]);
    const pdf = await generarPdfFactura(NZ, p.id);
    expect(pdf.nombre).toBe('proforma_PA-1.pdf');
    const textos = (await textosDePdf(pdf.contenido)).map((t) => t.texto);
    expect(textos).toEqual(expect.arrayContaining(['FACTURA PROFORMA', 'Nº PROFORMA:', 'PA-1', 'KG.Plast', 'PESO BRUTO(kg)', '8.654,68 €', 'Documento sin validez fiscal. No es una factura.']));
  });

  it('PA → A: borrador en la A con la plantilla A y todo lo de la proforma; al emitirlo, A-1 con las mismas cifras', async () => {
    const p = await incomeInvoicesService.obtenerPorId(NZ, pa1);
    const f = await incomeInvoicesService.pasarProformaAFactura(NZ, pa1);
    cifrasNz004(f);
    expect([f.serie, f.estadoDocumento, f.proformaId, f.pesoBrutoKg, f.ieepnrPorKg]).toEqual(['A', 'BORRADOR', pa1, TOTALES_NZ004.pesoBrutoKg, 0.45]);
    expect(f.lineas.map((l) => [l.descripcion, l.precioUnitario, l.tipoIva])).toEqual(p.lineas.map((l) => [l.descripcion, l.precioUnitario, l.tipoIva]));
    expect((await prisma.incomeInvoice.findUniqueOrThrow({ where: { id: f.id } })).origen).toBe('copia');
    expect(await incomeInvoicesService.obtenerPorId(NZ, pa1)).toMatchObject({ estado: 'ACEPTADA', facturaGeneradaId: f.id });
    const emitida = await incomeInvoicesService.finalizar(NZ, f.id);
    cifrasNz004(emitida);
    expect([emitida.numeroCompleto, emitida.pesoBrutoKg]).toEqual(['A-1', TOTALES_NZ004.pesoBrutoKg]);
  });

  it('NZ013_26 en la PB: las cifras exactas, la obra, los pesos, las observaciones y el cargo de palets; el PDF con el dibujo B y «PROFORMA:»', async () => {
    const p = await proformaNz013(NZ);
    pb1 = p.id;
    cifrasNz013(p);
    expect([p.serie, p.numeroCompleto]).toEqual(['PB', 'PB-1']);
    expect(p.lineas[2]).toMatchObject({ cargoPalets: true, unidadPrecio: 'UNIDAD', cuenta: '704' });
    const { datos } = await datosPdfFactura(NZ, p.id);
    expect([datos.plantilla, datos.verifactu ?? null, datos.obra, datos.pesoNetoKg, datos.pesoBrutoKg]).toEqual(['B', null, OBRA, 353, 373]);
    const pdf = await generarPdfFactura(NZ, p.id);
    expect(pdf.nombre).toBe('proforma_PB-1.pdf');
    const textos = (await textosDePdf(pdf.contenido)).map((t) => t.texto);
    expect(textos).toEqual(expect.arrayContaining(['PROFORMA:', 'PB-1']));
    expect(textos.some((t) => t.includes('Documento sin validez fiscal. No es una factura.'))).toBe(true);
    expect(textos.some((t) => t.includes('726,90'))).toBe(true);
  });

  it('PB → B: borrador en la B con la plantilla B, la obra, los pesos, las observaciones y los datos de cerámica de cada línea', async () => {
    const p = await incomeInvoicesService.obtenerPorId(NZ, pb1);
    const f = await incomeInvoicesService.pasarProformaAFactura(NZ, pb1);
    cifrasNz013(f);
    expect([f.serie, f.estadoDocumento, f.proformaId]).toEqual(['B', 'BORRADOR', pb1]);
    expect(ceramicaDeLineas(f)).toEqual(ceramicaDeLineas(p));
    expect(await incomeInvoicesService.obtenerPorId(NZ, pb1)).toMatchObject({ estado: 'ACEPTADA', facturaGeneradaId: f.id });
  });

  it('numeración independiente: PC-1 y PA-2 no tocan la PB; por HTTP, una proforma en la serie que se pide', async () => {
    const pc = await proforma(NZ);
    expect([pc.numeroCompleto, pc.plantillaId]).toEqual(['PC-1', 'C']);
    const pa2 = await proformaNz004(NZ);
    expect(pa2.numeroCompleto).toBe('PA-2');
    const res = await request(app)
      .post(`/companies/${NZ}/income-invoices`)
      .send({ confirmarSinPlanAnterior: true, proforma: true, serie: 'PB', customer: { id: clientes[NZ] }, fechaEmision: HOY, lineas: lineasNz013(), obra: OBRA });
    expect(res.status).toBe(201);
    expect([res.body.data.invoice.numeroCompleto, res.body.data.invoice.plantillaId]).toEqual(['PB-2', 'B']);
    const siguiente = Object.fromEntries((await series(NZ, 'PROFORMA')).map((s) => [s.codigo, [s.numeroSiguiente, s.documentos]]));
    expect(siguiente).toEqual({ PA: [3, 2], PB: [3, 2], PC: [2, 1] });
  });

  it('PC → C en esta empresa también', async () => {
    const p = await proforma(NZ, { lineas: [servicio(250)] });
    const f = await incomeInvoicesService.pasarProformaAFactura(NZ, p.id);
    expect([f.serie, f.plantillaId, f.totalFactura]).toEqual(['C', 'C', 302.5]);
  });

  it('una PB con solo texto adicional y peso bruto (sin datos de cerámica) pasa igual a la B: misma plantilla', async () => {
    const p = await proforma(NZ, { serie: 'PB', lineas: [servicio(40, { textoAdicional: 'Rejuntado incluido' })], pesoBrutoKg: 12.5 });
    expect([p.plantillaId, p.pesoBrutoKg]).toEqual(['B', 12.5]);
    const f = await incomeInvoicesService.pasarProformaAFactura(NZ, p.id);
    expect([f.serie, f.plantillaId, f.pesoBrutoKg, f.lineas[0].textoAdicional, f.totalFactura]).toEqual(['B', 'B', 12.5, 'Rejuntado incluido', p.totalFactura]);
  });

  it('duplicar una PA da otra PA con las mismas cifras; no cambia de serie al editarla, y con líneas se recalcula en la suya', async () => {
    const copia = await incomeInvoicesService.duplicar(NZ, pa1);
    cifrasNz004(copia);
    expect([copia.serie, copia.estadoDocumento, copia.estado, copia.pesoBrutoKg]).toEqual(['PA', 'PROFORMA', 'PENDIENTE', TOTALES_NZ004.pesoBrutoKg]);
    expect(copia.numeroCompleto).toMatch(/^PA-\d+$/);
    await expect(incomeInvoicesService.actualizarBorrador(NZ, copia.id, { serie: 'PB' })).rejects.toMatchObject({ statusCode: 400, message: expect.stringMatching(/no cambia de serie/) });
    const editada = await incomeInvoicesService.actualizarBorrador(NZ, copia.id, { lineas: lineasNz004() });
    cifrasNz004(editada);
    expect([editada.serie, editada.numeroCompleto]).toEqual(['PA', copia.numeroCompleto]);
  });
});

describe('errores al pasar a factura: 400 sin crear nada y la proforma sigue pendiente', () => {
  it('la A desactivada: SIN_SERIE_ENVASES con la serie de destino', async () => {
    const p = await proformaNz004(NZ);
    // La A es la predeterminada: antes se marca otra.
    await cambiarSerie(NZ, 'C', { porDefecto: true });
    await cambiarSerie(NZ, 'A', { activa: false });
    try {
      const res = await pasarPorHttp(NZ, p.id);
      expect([res.status, res.body.details]).toEqual([400, { codigo: 'SIN_SERIE_ENVASES', campo: 'serie', serieDestino: 'A' }]);
      expect(String(res.body.message ?? res.body.error)).toMatch(new RegExp(`La proforma ${p.numeroCompleto} pasa a factura en la serie A, que está desactivada\\. Actívala en Configuración > Series`));
      await sigueSinPasar(NZ, p.id);
    } finally {
      await cambiarSerie(NZ, 'A', { activa: true });
      await cambiarSerie(NZ, 'A', { porDefecto: true });
    }
    // Activa otra vez, pasa.
    expect((await incomeInvoicesService.pasarProformaAFactura(NZ, p.id)).serie).toBe('A');
  });

  it('la B desactivada: SIN_SERIE_CERAMICA; la C desactivada: SIN_SERIE_SERVICIOS (sin buscar otra serie)', async () => {
    const pb = await proformaNz013(NZ);
    const pc = await proforma(NZ);
    await cambiarSerie(NZ, 'B', { activa: false });
    await cambiarSerie(NZ, 'C', { activa: false });
    try {
      let res = await pasarPorHttp(NZ, pb.id);
      expect([res.status, res.body.details]).toEqual([400, { codigo: 'SIN_SERIE_CERAMICA', campo: 'serie', serieDestino: 'B' }]);
      res = await pasarPorHttp(NZ, pc.id);
      expect([res.status, res.body.details]).toEqual([400, { codigo: 'SIN_SERIE_SERVICIOS', campo: 'serie', serieDestino: 'C' }]);
      expect(String(res.body.message ?? res.body.error)).toMatch(/serie C, que está desactivada/);
      await sigueSinPasar(NZ, pb.id);
      await sigueSinPasar(NZ, pc.id);
    } finally {
      await cambiarSerie(NZ, 'B', { activa: true });
      await cambiarSerie(NZ, 'C', { activa: true });
    }
  });

  it('la serie de destino con otra plantilla elegida que no admite lo que trae la proforma: SIN_SERIE_ENVASES, SIN_SERIE_CERAMICA o SIN_SERIE_DESCUENTO', async () => {
    const pa = await proformaNz004(NZ);
    const pb = await proformaNz013(NZ);
    const pc = await proforma(NZ, { lineas: [servicio(100, { descuentoPorcentaje: 10 })] });
    await cambiarSerie(NZ, 'A', { plantilla: 'default' });
    await cambiarSerie(NZ, 'B', { plantilla: 'default' });
    await cambiarSerie(NZ, 'C', { plantilla: 'A' });
    try {
      let res = await pasarPorHttp(NZ, pa.id);
      expect([res.status, res.body.details]).toEqual([400, { codigo: 'SIN_SERIE_ENVASES', campo: 'serie', serieDestino: 'A' }]);
      expect(String(res.body.message ?? res.body.error)).toMatch(
        /lleva datos de la plantilla A \(packs, kg de plástico, IEEPNR, texto adicional o peso bruto\), y la serie A de facturas no usa la plantilla A\. Elige la plantilla A \(envases\) en la serie A/,
      );
      res = await pasarPorHttp(NZ, pb.id);
      expect([res.status, res.body.details]).toEqual([400, { codigo: 'SIN_SERIE_CERAMICA', campo: 'serie', serieDestino: 'B' }]);
      res = await pasarPorHttp(NZ, pc.id);
      expect([res.status, res.body.details]).toEqual([400, { codigo: 'SIN_SERIE_DESCUENTO', campo: 'serie', serieDestino: 'C' }]);
      expect(String(res.body.message ?? res.body.error)).toMatch(/lleva descuento por línea, y la serie C de facturas usa la plantilla A \(envases\), que no lo admite/);
      for (const p of [pa, pb, pc]) await sigueSinPasar(NZ, p.id);
    } finally {
      await cambiarSerie(NZ, 'A', { plantilla: null });
      await cambiarSerie(NZ, 'B', { plantilla: null });
      await cambiarSerie(NZ, 'C', { plantilla: null });
    }
  });

  it('sin la casilla del IEEPNR, la A pasa a la estándar: el aviso pide marcarla (también con una PA que solo lleva texto adicional)', async () => {
    const pa = await proformaNz004(NZ);
    // Sin packs, kg ni IEEPNR: solo el texto adicional, que la estándar tampoco lleva.
    const soloTexto = await proforma(NZ, { serie: 'PA', lineas: [servicio(100, { textoAdicional: 'Lote ficticio 1' })] });
    expect(soloTexto.lineas.map((l) => [l.packs ?? null, l.kgPlastico ?? null, l.textoAdicional])).toEqual([[null, null, 'Lote ficticio 1']]);
    expect((await guardarAjustes(NZ, { ieepnrRepercute: false })).status).toBe(200);
    try {
      const res = await pasarPorHttp(NZ, pa.id);
      expect([res.status, res.body.details?.codigo]).toEqual([400, 'SIN_SERIE_ENVASES']);
      expect(String(res.body.message ?? res.body.error)).toMatch(/Marca «Repercuto el IEEPNR» en Configuración > Facturación y vuelve a pasar la proforma a factura\./);
      await sigueSinPasar(NZ, pa.id);
      // El aviso no dice que lleve packs: dice qué datos de la plantilla A pueden ser.
      const res2 = await pasarPorHttp(NZ, soloTexto.id);
      expect([res2.status, res2.body.details]).toEqual([400, { codigo: 'SIN_SERIE_ENVASES', campo: 'serie', serieDestino: 'A' }]);
      expect(String(res2.body.message ?? res2.body.error)).toMatch(
        new RegExp(`La proforma ${soloTexto.numeroCompleto} lleva datos de la plantilla A \\(packs, kg de plástico, IEEPNR, texto adicional o peso bruto\\)`),
      );
      await sigueSinPasar(NZ, soloTexto.id);
    } finally {
      expect((await guardarAjustes(NZ, { ieepnrRepercute: true })).status).toBe(200);
    }
  });
});

describe('casillas marcadas después y empresa extranjera', () => {
  it('marcar el IEEPNR crea la PA (y no la PB); desmarcarlo la deja activa con la estándar', async () => {
    expect((await series(CASILLAS, 'PROFORMA')).map((s) => s.codigo)).toEqual(['PC']);
    expect((await guardarAjustes(CASILLAS, { ieepnrRepercute: true })).status).toBe(200);
    const pa = (await series(CASILLAS, 'PROFORMA')).find((s) => s.codigo === 'PA');
    expect(pa).toMatchObject({ descripcion: 'Proformas de envases', activa: true, porDefecto: false, plantilla: 'A', plantillaElegida: null, motivoPlantilla: 'ieepnr' });
    expect((await series(CASILLAS)).map((s) => s.codigo).sort()).toEqual(['A', 'C', 'PA', 'PC', 'R']);
    await guardarAjustes(CASILLAS, { ieepnrRepercute: false });
    expect(await serie(CASILLAS, 'PA')).toMatchObject({ activa: true, plantilla: 'default', motivoPlantilla: 'sinIeepnr' });
  });

  it('marcar «Vendo cerámica» crea la B y la PB; desmarcarlo las deja activas con la estándar', async () => {
    const res = await guardarAjustes(CASILLAS, { vendeCeramica: true });
    expect(res.body.data.serieCeramica).toEqual({ codigo: 'B', estado: 'creada', aviso: null });
    expect(await serie(CASILLAS, 'PB')).toMatchObject({ descripcion: 'Proformas de cerámica', tipoDocumento: 'PROFORMA', activa: true, porDefecto: false, plantilla: 'B', motivoPlantilla: 'ceramica' });
    await guardarAjustes(CASILLAS, { vendeCeramica: false });
    expect(await serie(CASILLAS, 'PB')).toMatchObject({ activa: true, plantilla: 'default', motivoPlantilla: 'sinCeramica' });
    expect((await series(CASILLAS, 'PROFORMA')).filter((s) => s.porDefecto).map((s) => s.codigo)).toEqual(['PC']);
  });

  it('empresa de EE. UU.: las casillas no se guardan y solo tiene la PC (con la C)', async () => {
    const res = await guardarAjustes(US, { ieepnrRepercute: true, vendeCeramica: true });
    expect(res.body.data).toMatchObject({ ieepnrRepercute: false, vendeCeramica: false });
    expect((await series(US, 'PROFORMA')).map((s) => [s.codigo, s.porDefecto, s.plantilla])).toEqual([['PC', true, 'C']]);
  });
});

describe('empresas de antes con la serie P', () => {
  /** Las series de una empresa de antes: A, R y P, predeterminadas, como las creaba la semilla. La P, con sus observaciones por defecto. */
  async function seriesDeAntes(empresa: string, ultimoNumeroP: number, observacionesP: string | null = null) {
    for (const [codigo, descripcion, tipoDocumento, ultimoNumero] of [
      ['A', 'Serie general', 'FACTURA', 0],
      ['R', 'Facturas rectificativas', 'RECTIFICATIVA', 0],
      ['P', 'Facturas proforma', 'PROFORMA', ultimoNumeroP],
    ] as const) {
      await prisma.invoiceSeries.create({
        data: { companyId: empresa, codigo, descripcion, tipoDocumento, activa: true, porDefecto: true, ultimoNumero, ...(codigo === 'P' ? { observacionesDefecto: observacionesP } : {}) },
      });
    }
  }
  const OBS_P = 'Validez de la oferta: 30 días. Pago por transferencia a la cuenta ficticia ES00 0000 0000 0000 0000 0000.';

  it('con proformas en la P: recibe la PC, pero la P sigue siendo la predeterminada (y las proformas nuevas siguen en la P y pasan como siempre)', async () => {
    await seriesDeAntes(ANTES_CON, 2, OBS_P);
    for (const numero of [1, 2]) {
      await prisma.incomeInvoice.create({
        data: {
          companyId: ANTES_CON,
          customerId: clientes[ANTES_CON],
          serie: 'P',
          numero,
          numeroCompleto: `P-${numero}`,
          fechaEmision: '2026-09-01',
          fechaVencimiento: '2026-10-01',
          estadoDocumento: 'PROFORMA',
          estado: 'PENDIENTE',
        },
      });
    }
    const proformas = await series(ANTES_CON, 'PROFORMA');
    expect(proformas.map((s) => [s.codigo, s.descripcion, s.activa, s.porDefecto, s.plantilla, s.documentos])).toEqual([
      ['P', 'Facturas proforma', true, true, 'default', 2],
      ['PC', 'Proformas de servicios', true, false, 'C', 0],
    ]);
    // Aunque no sea la predeterminada, la PC se lleva las observaciones por defecto de la P.
    expect(proformas.map((s) => [s.codigo, s.observacionesDefecto])).toEqual([
      ['P', OBS_P],
      ['PC', OBS_P],
    ]);
    // Otra vez: nada cambia.
    expect((await series(ANTES_CON, 'PROFORMA')).map((s) => [s.codigo, s.porDefecto])).toEqual([
      ['P', true],
      ['PC', false],
    ]);
    const p3 = await proforma(ANTES_CON);
    expect([p3.numeroCompleto, p3.plantillaId]).toEqual(['P-3', 'default']);
    const f = await incomeInvoicesService.pasarProformaAFactura(ANTES_CON, p3.id);
    expect([f.serie, f.plantillaId, f.totalFactura]).toEqual(['A', 'default', 121]);
    // La PC se puede usar eligiéndola.
    expect((await proforma(ANTES_CON, { serie: 'PC' })).numeroCompleto).toBe('PC-1');
  });

  it('con la P vacía (aunque tenga número inicial): la PC pasa a ser la predeterminada y la P sigue activa', async () => {
    await seriesDeAntes(ANTES_VACIA, 5, OBS_P);
    const proformas = await series(ANTES_VACIA, 'PROFORMA');
    expect(proformas.map((s) => [s.codigo, s.activa, s.porDefecto, s.numeroSiguiente, s.observacionesDefecto, s.plantillaElegida])).toEqual([
      ['P', true, false, 6, OBS_P, null],
      ['PC', true, true, 1, OBS_P, null],
    ]);
    expect((await series(ANTES_VACIA, 'PROFORMA')).map((s) => [s.codigo, s.porDefecto])).toEqual([
      ['P', false],
      ['PC', true],
    ]);
    // La primera proforma va a la PC con las observaciones que llevaban las de la P.
    const pc1 = await proforma(ANTES_VACIA);
    expect([pc1.numeroCompleto, pc1.plantillaId, pc1.observaciones]).toEqual(['PC-1', 'C', OBS_P]);
  });

  it('abrir las series varias veces a la vez: una sola PC y una sola predeterminada de proformas', async () => {
    await seriesDeAntes(ANTES_CARRERA, 0);
    const respuestas = await Promise.all([0, 1, 2, 3].map(() => request(app).get(`/companies/${ANTES_CARRERA}/series`)));
    expect(respuestas.map((r) => r.status)).toEqual([200, 200, 200, 200]);
    expect(await prisma.invoiceSeries.count({ where: { companyId: ANTES_CARRERA, codigo: 'PC' } })).toBe(1);
    const pred = await prisma.invoiceSeries.findMany({ where: { companyId: ANTES_CARRERA, tipoDocumento: 'PROFORMA', porDefecto: true }, select: { codigo: true } });
    expect(pred).toEqual([{ codigo: 'PC' }]);
  });
});

describe('sin efectos fiscales', () => {
  it('ni asiento ni registro de VERI*FACTU; la red de seguridad no bloquea crear ni pasar a factura PA, PB y PC; fuera de la lista de facturas y de impuestos', async () => {
    await asegurarPlanContableEmpresa(RED);
    expect((await guardarAjustes(RED, { ieepnrRepercute: true, vendeCeramica: true, cuentaPalets: '704' })).status).toBe(200);
    const asientos = await prisma.journalEntry.count({ where: { companyId: RED } });
    const registros = await prisma.verifactuRegistro.count({ where: { companyId: RED } });
    const reloj = process.env.VERIFACTU_RED_RELOJ_PRUEBAS;
    // 6-10-2028 a las 00:00 de Madrid: la red ya bloquea la emisión de una empresa sin VERI*FACTU.
    process.env.VERIFACTU_RED_RELOJ_PRUEBAS = '2028-10-05T22:00:00Z';
    try {
      await expect(incomeInvoicesService.crearIngreso({ companyId: RED, customer: { id: clientes[RED] }, fechaEmision: HOY, lineas: [servicio()] })).rejects.toMatchObject({
        statusCode: 409,
        details: { codigo: CODIGO_VERIFACTU_INACTIVO },
      });
      const pa = await proformaNz004(RED);
      const pb = await proformaNz013(RED);
      const pc = await proforma(RED);
      expect([pa.numeroCompleto, pb.numeroCompleto, pc.numeroCompleto]).toEqual(['PA-1', 'PB-1', 'PC-1']);
      const pasadas = [];
      for (const p of [pa, pb, pc]) pasadas.push(await incomeInvoicesService.pasarProformaAFactura(RED, p.id));
      expect(pasadas.map((f) => [f.serie, f.estadoDocumento])).toEqual([
        ['A', 'BORRADOR'],
        ['B', 'BORRADOR'],
        ['C', 'BORRADOR'],
      ]);
      expect(await prisma.journalEntry.count({ where: { companyId: RED } })).toBe(asientos);
      expect(await prisma.verifactuRegistro.count({ where: { companyId: RED } })).toBe(registros);
      // Fuera de la lista de facturas (solo con el filtro de proformas) y de los impuestos.
      const lista = await incomeInvoicesService.listar(RED, { take: 100 });
      expect(lista.items.some((x) => x.estadoDocumento === 'PROFORMA')).toBe(false);
      const solo = await incomeInvoicesService.listar(RED, { estadoDocumento: 'PROFORMA', take: 100 });
      expect(solo.items.map((x) => x.numeroCompleto).sort()).toEqual(['PA-1', 'PB-1', 'PC-1']);
      const fiscales = (await obtenerFacturasFiscales(RED, '2026-01-01', '2026-12-31')).map((x) => x.idFactura);
      for (const p of [pa, pb, pc]) expect(fiscales).not.toContain(p.numeroCompleto);
    } finally {
      process.env.VERIFACTU_RED_RELOJ_PRUEBAS = reloj;
    }
  });
});

describe('lector', () => {
  it('una venta de otro programa con serie PA, PB o PC no se guarda en las series de proformas: 409', async () => {
    for (const codigo of ['PA', 'PB', 'PC']) {
      await expect(
        incomeInvoicesService.crearIngreso({ companyId: NZ, customer: { id: clientes[NZ] }, serie: codigo, numero: 70, fechaEmision: HOY, lineas: [servicio()] }, { origen: 'lector' }),
      ).rejects.toMatchObject({ statusCode: 409, details: { campo: 'serie' } });
    }
    expect(await prisma.incomeInvoice.count({ where: { companyId: NZ, numero: 70 } })).toBe(0);
  });
});
