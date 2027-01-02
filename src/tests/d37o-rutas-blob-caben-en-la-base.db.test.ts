/**
 * D37 (NOM-1): en producción lo que se guarda de cada fichero es su URL entera de Vercel Blob (57
 * caracteres de servidor), y casi todas las columnas de destino son VARCHAR(191). El nombre propio que
 * se dio a cada subida (un UUID de 36) hacía que ya no cupiera: la base rechazaba el libro, el
 * expediente, la diligencia, las cuentas anuales o el PDF de nóminas con un nombre corriente (P2000).
 *
 * Aquí el almacén es un Blob simulado que devuelve URL de largo real, y se guarda contra la base con
 * lo más largo de cada caso: identificadores de 25, el tipo de libro más largo, versión de cuentas de
 * dos cifras y nombres de fichero largos. Todas las rutas miden 191 o menos y se pueden leer.
 *
 * Necesita MySQL. Datos inventados; no se llama a Blob ni a ninguna IA.
 */
process.env.BLOB_READ_WRITE_TOKEN = 'token-de-prueba';
process.env.VERCEL_ENV = 'production';
process.env.ANTHROPIC_API_KEY = 'sk-ant-prueba-0123456789abcdefghijklmnopqrstuv';

const SERVIDOR = 'https://abcdefghijklmnop.private.blob.vercel-storage.com/';
const almacen = new Map<string, Buffer>();
jest.mock('@vercel/blob', () => ({
  put: async (clave: string, datos: Buffer) => {
    almacen.set(SERVIDOR + clave, datos);
    return { url: SERVIDOR + clave };
  },
  get: async (ref: string) => {
    const datos = almacen.get(ref.startsWith('https://') ? ref : SERVIDOR + ref);
    return datos ? { statusCode: 200, stream: new Response(new Uint8Array(datos)).body } : null;
  },
  del: async (refs: string | string[]) => {
    for (const r of [refs].flat()) almacen.delete(r.startsWith('https://') ? r : SERVIDOR + r);
  },
  list: async ({ prefix }: { prefix: string }) => ({
    blobs: [...almacen.keys()].map((u) => u.slice(SERVIDOR.length)).filter((k) => k.startsWith(prefix)).map((pathname) => ({ pathname, uploadedAt: new Date() })),
    hasMore: false,
  }),
}));
const leerConIA = jest.fn();
jest.mock('@anthropic-ai/sdk', () => ({ __esModule: true, default: jest.fn().mockImplementation(() => ({ messages: { create: leerConIA } })) }));

import { prisma } from '../config/database';
import { TIPOS_LIBRO } from '../domain/registroMercantil.model';
import { subirArchivoCierre } from '../services/accounting-closure.service';
import { annualAccountsService } from '../services/annualAccountsService';
import { archivarFacturaGasto } from '../services/archivoFacturas.service';
import { booksService } from '../services/booksService';
import { incomeReaderService } from '../services/income-reader.service';
import { invoiceExtractorService } from '../services/invoice-extractor.service';
import { iniciarLectura, rellenarAMano } from '../services/lectura/lectura.service';
import { legalizationService } from '../services/legalizationService';
import { subirDocumentoNominas } from '../services/nominas/documentos';
import { getObject } from '../utils/storage';
import { fixtureClaude } from './fixtures/azure-di';
import { BD_DE_PRUEBAS, prepararEntorno, type Entorno } from './d37k-ayuda';

const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

const ANCHO_COLUMNA = 191;
const LARGO = 'Documento con un nombre muy largo de los que pone el programa de la gestoria, con la empresa y el periodo completos 2026';
const pdf = (texto: string) => Buffer.from(`%PDF-1.4\n1 0 obj << /Type /Page >>\n${texto}\n%%EOF`);

let x: Entorno;
let fyId = '';

/** La ruta guardada cabe, es la de Blob y el fichero está. */
async function cabe(ruta: string | null | undefined): Promise<void> {
  expect(ruta?.startsWith(SERVIDOR)).toBe(true);
  expect(ruta!.length).toBeLessThanOrEqual(ANCHO_COLUMNA);
  expect((await getObject(ruta!)).length).toBeGreaterThan(0);
}

describeBd('D37: la ruta de Blob de cada fichero cabe en su columna', () => {
  beforeAll(async () => {
    x = await prepararEntorno();
    fyId = (await prisma.fiscalYear.create({ data: { companyId: x.E, label: '2024', fechaInicio: '2024-01-01', fechaFin: '2024-12-31', estado: 'CLOSED', closingDate: '2024-12-31' } })).id;
    expect([x.E.length, fyId.length]).toEqual([25, 25]);
  }, 120_000);
  afterAll(async () => {
    await x?.limpiar();
  }, 120_000);

  it('los libros (también el de nombre más largo), el expediente y la diligencia', async () => {
    const libros = await booksService.generar(fyId, TIPOS_LIBRO, x.admin);
    const conPdf = libros.filter((l) => l.status === 'GENERATED');
    expect(conPdf.map((l) => l.type)).toEqual(['DIARIO', 'INVENTARIOS_CUENTAS_ANUALES']);
    for (const l of await prisma.legalBook.findMany({ where: { fiscalYearId: fyId, status: 'GENERATED' } })) await cabe(l.filePath);

    const { packageId } = await legalizationService.crearPaquete(fyId, undefined, x.admin);
    await cabe((await legalizationService.obtener(packageId)).zipPath);
    await legalizationService.actualizarPresentacion(packageId, { status: 'FILED', filedAt: '2025-03-01' }, x.admin);
    await cabe((await legalizationService.guardarDiligencia(packageId, pdf('diligencia'), x.admin)).diligencePath);
  }, 60_000);

  it('las cuentas anuales, con una versión de dos cifras', async () => {
    await prisma.annualAccounts.create({ data: { companyId: x.E, fiscalYearId: fyId, version: 11, filePath: '', hash: '' } });
    const r = await annualAccountsService.generar(fyId, 'ABREVIADO', x.admin);
    expect(r.version).toBe(12);
    await cabe((await prisma.annualAccounts.findUniqueOrThrow({ where: { id: r.accountId } })).filePath);
  }, 60_000);

  it.each(['nomina', 'rlc', 'rnt'])('los documentos de nóminas (%s), con el nombre que ve la persona entero', async (clase) => {
    for (const nombre of ['Recibo liquidacion cotizaciones 03-2026.pdf', `${LARGO}.pdf`]) {
      const d = await subirDocumentoNominas(x.E, 2026, 12, { buffer: pdf(`${clase} ${nombre}`), originalname: nombre, mimetype: 'application/pdf' }, { clase, userId: x.admin });
      const fila = await prisma.documentoArchivo.findUniqueOrThrow({ where: { id: d.id } });
      await cabe(fila.archivoPath);
      expect(fila.archivoPath).toMatch(/\.pdf$/);
      expect(fila.archivoNombre).toBe(nombre.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120));
    }
  }, 60_000);

  it('el archivo del cierre', async () => {
    const r = await subirArchivoCierre(x.E, 2024, { buffer: pdf('balance'), originalname: `${LARGO}.pdf`, mimetype: 'application/pdf' }, 'BALANCE_GENERAL', x.admin);
    await cabe((await prisma.accountingClosureFile.findUniqueOrThrow({ where: { id: r.id } })).storagePath);
  }, 60_000);

  it('el lector antiguo de ventas', async () => {
    const d = await incomeReaderService.subirDesdeWeb(x.E, x.admin, { buffer: Buffer.from('<Facturae></Facturae>'), originalname: `${LARGO}.xml`, mimetype: 'application/xml' });
    const fila = await prisma.incomeReaderDocument.findUniqueOrThrow({ where: { id: d.id } });
    await cabe(fila.storagePath);
    expect(fila.originalFileName).toBe(`${LARGO}.xml`);
    // La lectura en segundo plano ha terminado (si no, escribiría sobre una empresa ya borrada).
    for (let i = 0; i < 100; i++) {
      if (!['UPLOADED', 'PROCESSING'].includes((await prisma.incomeReaderDocument.findUniqueOrThrow({ where: { id: d.id } })).status)) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error('la lectura en segundo plano no ha terminado');
  }, 60_000);

  it('el extractor de facturas: al subirla y al confirmarla', async () => {
    const venta = fixtureClaude<{ content: Array<{ type: string; input?: Record<string, unknown> }> }>('vision-venta');
    for (const b of venta.content) {
      if (b.type === 'tool_use') Object.assign(b.input!, { series: 'SERIE-LARGA-DE-EXPORTACION', number: '2026/000000012345678', customer_name: 'Compañía Inventada de Suministros Industriales del Mediterráneo SL', vendor_name: 'Compañía Inventada de Suministros Industriales del Mediterráneo SL' });
    }
    leerConIA.mockResolvedValue(venta);
    const { documentId, extraccion } = await invoiceExtractorService.extraer(x.E, x.admin, { buffer: pdf('factura'), originalname: `${LARGO}.pdf`, mimetype: 'application/pdf' });
    await cabe((await prisma.incomeReaderDocument.findUniqueOrThrow({ where: { id: documentId } })).storagePath);
    await invoiceExtractorService.confirmar(x.E, documentId, extraccion.validation.errors);
    const { storagePath, status } = await prisma.incomeReaderDocument.findUniqueOrThrow({ where: { id: documentId } });
    expect(status).toBe('VERIFIED');
    await cabe(storagePath);
  }, 60_000);

  it('la lectura de una venta: la ruta pasa también al documento del lector', async () => {
    leerConIA.mockRejectedValue(new Error('sin servicio'));
    const { data } = await iniciarLectura(x.E, x.admin, 'VENTA', { buffer: pdf('lectura'), originalname: `${LARGO}.pdf`, mimetype: 'application/pdf' });
    await rellenarAMano(x.E, 'VENTA', data.lecturaId, x.admin);
    const { incomeReaderDocumentId } = await prisma.lecturaDocumento.findUniqueOrThrow({ where: { id: data.lecturaId } });
    await cabe((await prisma.incomeReaderDocument.findUniqueOrThrow({ where: { id: incomeReaderDocumentId! } })).storagePath);
  }, 60_000);

  it('el archivo de facturas', async () => {
    const proveedor = await prisma.supplier.create({ data: { companyId: x.E, nombreFiscal: LARGO, nifCif: 'B20000006' } });
    const f = await prisma.expenseInvoice.create({ data: { companyId: x.E, supplierId: proveedor.id, serie: 'G', numero: 1, numeroCompleto: 'FACTURA-LARGA-2026/000000012345678', fechaEmision: '2026-03-10', fechaVencimiento: '2026-04-10' } });
    const id = await archivarFacturaGasto(x.E, f.id, { buffer: pdf('gasto'), nombre: `${LARGO}.pdf`, mime: 'application/pdf' });
    await cabe((await prisma.documentoArchivo.findUniqueOrThrow({ where: { id: id! } })).archivoPath);
  }, 60_000);
});
