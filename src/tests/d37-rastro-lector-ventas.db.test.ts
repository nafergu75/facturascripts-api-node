/**
 * D37 (lectores de ventas): el rastro del alta de una venta LEÍDA se graba dentro de
 * la transacción que crea la factura. Antes, registrar una venta leída no dejaba fila
 * de alta, y las filas propias del lector (corregida, no es rectificativa, 303
 * pendiente) se escribían después y aparte: si fallaban, la factura quedaba sin rastro.
 *
 *  A) con el rastro bien: UNA fila CREAR_FACTURA_INGRESO sobre la factura, de quien la
 *     registra, que dice que viene del lector; y la fila LECTOR_VENTA_CORREGIDA de siempre;
 *  B) si el rastro no se puede grabar: 500, sin factura, sin gastar la serie y con el
 *     documento y la lectura como estaban.
 *
 * Lo mismo para el lector antiguo (POST /income-reader/:id/verify).
 *
 * Sobre BD real y sin llamar a Azure ni a Anthropic. Fixture resultado-simple:
 * F2026/0012, cliente COMERCIAL DEMO SL, 242,00 €.
 */
process.env.ANTHROPIC_API_KEY = 'sk-ant-prueba-0123456789abcdefghijklmnopqrstuv';

jest.mock('@anthropic-ai/sdk', () => ({
  __esModule: true,
  default: jest.fn().mockImplementation(() => ({ messages: { create: jest.fn() } })),
}));

const almacen = new Map<string, Buffer>();
jest.mock('../utils/storage', () => ({
  putObject: jest.fn(async (key: string, data: Buffer) => {
    almacen.set(`mem://${key}`, data);
    return `mem://${key}`;
  }),
  getObject: jest.fn(async (ref: string) => {
    const b = almacen.get(ref);
    if (!b) throw new Error('no existe');
    return b;
  }),
  deleteObject: jest.fn(async (ref: string) => {
    almacen.delete(ref);
  }),
  deleteObjects: jest.fn(async () => undefined),
  getObjectByKey: jest.fn(async () => null),
  listObjects: jest.fn(async () => []),
}));

import express from 'express';
import request from 'supertest';
import { prisma } from '../config/database';
import { errorMiddleware } from '../middleware/error.middleware';
import ingresosRoutes from '../routes/ingresos-extractor.routes';
import incomeReaderRoutes from '../routes/income-reader.routes';
import * as auditoria from '../services/auditoria.service';
import { clientesService } from '../services/clientes.service';
import { _reiniciarPausa } from '../services/lectura/azure-di.client';
import { borrarEmpresas } from './b7-c1-limpieza';
import { aceptado, CLAVE, ENDPOINT, NIF_EMISOR, NIF_EMPRESA, respuesta, resultado } from './fixtures/azure-di';

const E = `d37-lv-${Date.now()}`;
const USUARIO = 'u-d37-lector';
const PDF = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Page >>\nfactura emitida');
const CLIENTE = 'COMERCIAL DEMO SL';

function app(companyId: string) {
  const a = express();
  a.use(express.json({ limit: '20mb' }));
  a.use((req, _res, next) => {
    req.user = { userId: USUARIO, email: 'd37@test.local', roles: ['ventas'], companies: [companyId], rolesPorEmpresa: { [companyId]: ['ventas'] } } as never;
    req.companyId = companyId;
    next();
  });
  a.use('/ingresos-extractor', ingresosRoutes);
  a.use('/income-reader', incomeReaderRoutes);
  a.use(errorMiddleware);
  return a;
}

let fetchMock: jest.SpyInstance;
let colaGet: Array<() => Response>;
beforeEach(() => {
  _reiniciarPausa();
  process.env.AZURE_DOCUMENT_INTELLIGENCE_ENDPOINT = ENDPOINT;
  process.env.AZURE_DOCUMENT_INTELLIGENCE_KEY = CLAVE;
  colaGet = [];
  fetchMock = jest.spyOn(global, 'fetch').mockImplementation(async (_url, init) => {
    const metodo = (init as RequestInit).method;
    if (metodo === 'DELETE') return respuesta(null, 204);
    if (metodo === 'POST') return aceptado();
    const siguiente = colaGet.shift();
    if (!siguiente) throw new Error('GET no esperado');
    return siguiente();
  });
});
afterEach(() => {
  jest.restoreAllMocks();
  delete process.env.AZURE_DOCUMENT_INTELLIGENCE_ENDPOINT;
  delete process.env.AZURE_DOCUMENT_INTELLIGENCE_KEY;
});

async function leer(): Promise<Record<string, any>> {
  const p = await request(app(E)).post('/ingresos-extractor/lecturas').attach('archivo', PDF, 'emitida.pdf');
  expect(p.status).toBe(202);
  const id = p.body.data.lecturaId;
  await prisma.lecturaDocumento.update({ where: { id }, data: { azureProximaConsulta: new Date(Date.now() - 1000) } });
  colaGet.push(() => resultado('resultado-simple'));
  const r = await request(app(E)).get(`/ingresos-extractor/lecturas/${id}`);
  expect(r.status).toBe(200);
  expect(r.body.data.estado).toBe('LISTA');
  return { ...r.body.data, lecturaId: id };
}

const confirmar = (cuerpo: Record<string, unknown>) => request(app(E)).post('/ingresos-extractor/confirmar').send(cuerpo);
const rastroRoto = () => jest.spyOn(auditoria, 'registrarAuditoriaEnTransaccion').mockRejectedValue(new Error('corte al grabar el rastro'));
const filas = (action: string, resourceId: string) => prisma.auditLog.findMany({ where: { companyId: E, action, resourceId } });

/** Lo que un registro deshecho no puede mover: facturas, series, rastro, documentos y lecturas. */
async function foto() {
  const [facturas, series, rastro, documentos, lecturas] = await Promise.all([
    prisma.incomeInvoice.count({ where: { companyId: E } }),
    // Solo los contadores que han avanzado: la serie histórica se da de alta (a cero) al preparar el alta, antes de la transacción.
    prisma.invoiceSeries.findMany({ where: { companyId: E, ultimoNumero: { gt: 0 } }, select: { codigo: true, ultimoNumero: true }, orderBy: { codigo: 'asc' } }),
    prisma.auditLog.count({ where: { companyId: E, resourceType: 'INCOME_INVOICE' } }),
    prisma.incomeReaderDocument.findMany({ where: { companyId: E }, select: { id: true, status: true, linkedInvoiceId: true }, orderBy: { id: 'asc' } }),
    prisma.lecturaDocumento.findMany({ where: { companyId: E }, select: { id: true, estado: true }, orderBy: { id: 'asc' } }),
  ]);
  return { facturas, series, rastro, documentos, lecturas };
}

beforeAll(async () => {
  await prisma.company.create({ data: { id: E, name: 'Imprenta Levante SL', fsBaseUrl: 'http://localhost:8080', fsApiKeyEnc: 'k' } });
  await prisma.legalConfig.create({ data: { companyId: E, denominacion: 'Imprenta Levante SL', nif: NIF_EMISOR } });
  await clientesService.create(E, { nombreFiscal: CLIENTE, nifCif: NIF_EMPRESA });
});
afterAll(async () => {
  await prisma.auditLog.deleteMany({ where: { companyId: E } });
  await borrarEmpresas([E]);
}, 120_000);

describe('D37 · lector de ventas: el rastro del alta va en la transacción de la factura', () => {
  it('si el rastro no se puede grabar: 500, sin factura, sin gastar la serie, y la lectura sigue lista', async () => {
    const lectura = await leer();
    const antes = await foto();
    const espia = rastroRoto();

    const r = await confirmar({ documentId: lectura.ingreso.documentId });

    expect(espia).toHaveBeenCalled();
    expect(r.status).toBeGreaterThanOrEqual(500);
    espia.mockRestore();
    expect(await foto()).toEqual(antes);
    expect(antes.documentos.at(-1)).toMatchObject({ status: 'READY_FOR_VERIFICATION', linkedInvoiceId: null });
    expect(antes.lecturas.at(-1)).toMatchObject({ estado: 'LISTA' });

    // Con el rastro bien, esa misma lectura se registra: una fila de alta, de quien registra, que dice de dónde viene.
    const bien = await confirmar({ documentId: lectura.ingreso.documentId });
    expect(bien.status).toBe(201);
    const alta = await filas('CREAR_FACTURA_INGRESO', bien.body.data.facturaId);
    expect(alta).toHaveLength(1);
    expect(alta[0]).toMatchObject({ userId: USUARIO, companyId: E, resourceType: 'INCOME_INVOICE' });
    expect(alta[0].meta).toMatchObject({ numeroCompleto: 'F2026/0012', total: 242, origen: 'lector', documentId: lectura.ingreso.documentId });
    // Sin correcciones no hay más filas sobre la factura.
    expect(await prisma.auditLog.count({ where: { companyId: E, resourceId: bien.body.data.facturaId, action: { startsWith: 'LECTOR_' } } })).toBe(0);
  });

  it('con datos corregidos: la fila LECTOR_VENTA_CORREGIDA de siempre va en la misma transacción que el alta', async () => {
    const lectura = await leer();
    // revisado: el mismo archivo ya se registró en la prueba anterior y la lectura lo señala.
    const cuerpo = { documentId: lectura.ingreso.documentId, revisado: true, correcciones: { numero: 'F2026/0099' } };
    const antes = await foto();

    // La segunda escritura del rastro (la del lector) falla: tampoco queda la factura ni su fila de alta.
    const real = auditoria.registrarAuditoriaEnTransaccion;
    const espia = jest.spyOn(auditoria, 'registrarAuditoriaEnTransaccion').mockImplementation(async (tx, log) => {
      if (log.action === 'LECTOR_VENTA_CORREGIDA') throw new Error('corte al grabar el rastro');
      return real(tx, log);
    });
    const roto = await confirmar(cuerpo);
    expect(espia.mock.calls.map((c) => c[1].action)).toEqual(['CREAR_FACTURA_INGRESO', 'LECTOR_VENTA_CORREGIDA']);
    expect(roto.status).toBeGreaterThanOrEqual(500);
    espia.mockRestore();
    expect(await foto()).toEqual(antes);

    const r = await confirmar(cuerpo);
    expect(r.status).toBe(201);
    const id = r.body.data.facturaId;
    expect(await filas('CREAR_FACTURA_INGRESO', id)).toHaveLength(1);
    const corregida = await filas('LECTOR_VENTA_CORREGIDA', id);
    expect(corregida).toHaveLength(1);
    expect(corregida[0]).toMatchObject({ userId: USUARIO, resourceType: 'INCOME_INVOICE' });
    expect(corregida[0].meta).toMatchObject({ documentId: lectura.ingreso.documentId, lecturaId: lectura.lecturaId, manual: false, numeroCompleto: 'F2026/0099' });
    expect((corregida[0].meta as { cambios?: unknown }).cambios).toBeTruthy();
  });
});

describe('D37 · lector antiguo de ventas (income-reader): el alta lleva su rastro en la transacción', () => {
  const documento = (numero: string) =>
    prisma.incomeReaderDocument.create({
      data: {
        companyId: E,
        sourceType: 'WEB_UPLOAD',
        originalFileName: 'antigua.pdf',
        mimeType: 'application/pdf',
        fileSize: 10,
        storagePath: 'mem://no-existe',
        status: 'READY_FOR_VERIFICATION',
        parsedData: { numero, fecha: '2026-03-10', nifReceptor: NIF_EMPRESA, nombreReceptor: CLIENTE, lineas: [{ descripcion: 'Servicio', cantidad: 1, precioUnitario: 100, tipoIva: 21 }] },
      },
    });

  it('si el rastro no se puede grabar: 500, sin factura y el documento sin verificar', async () => {
    const doc = await documento('V-2026-0007');
    const antes = await foto();
    const espia = rastroRoto();

    const r = await request(app(E)).post(`/income-reader/${doc.id}/verify`).send({});

    expect(espia).toHaveBeenCalled();
    expect(r.status).toBeGreaterThanOrEqual(500);
    espia.mockRestore();
    expect(await foto()).toEqual(antes);
  });

  it('con el rastro bien: una fila de alta de la factura, de quien verifica, y la del documento', async () => {
    const doc = await documento('V-2026-0008');

    const r = await request(app(E)).post(`/income-reader/${doc.id}/verify`).send({});

    expect(r.status).toBe(201);
    const facturaId = (await prisma.incomeReaderDocument.findUniqueOrThrow({ where: { id: doc.id } })).linkedInvoiceId!;
    expect(facturaId).toBeTruthy();
    const alta = await filas('CREAR_FACTURA_INGRESO', facturaId);
    expect(alta).toHaveLength(1);
    expect(alta[0]).toMatchObject({ userId: USUARIO, resourceType: 'INCOME_INVOICE' });
    expect(alta[0].meta).toMatchObject({ numeroCompleto: 'V-2026-0008', total: 121, origen: 'lector', documentId: doc.id });
    expect(await filas('VERIFICAR_DOCUMENTO_LECTOR', doc.id)).toHaveLength(1);
  });
});
