/**
 * D3 (lectura y gastos). El aviso de factura repetida dice en qué estado está la que
 * ya consta, para que quien lo lee sepa si es una factura firme o no:
 *
 *  - gastos: «en borrador» si la grabada la dejó el lector y aún no se ha contabilizado,
 *    tanto al leer (DUPLICADA) como al guardar (409);
 *  - ventas, al leer: «anulada» solo si la grabada está anulada entera por sus
 *    rectificativas (una rectificada en parte no lleva la marca).
 *
 * El aviso de ventas al guardar es de otra prueba. Sobre BD real, sin llamar a Azure
 * ni a Anthropic. Crea sus empresas y al final las borra.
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
import { normalizarNumeroProveedor } from '../domain/factura-gasto.model';
import { errorMiddleware } from '../middleware/error.middleware';
import gastosRoutes from '../routes/gastos-extractor.routes';
import { _reiniciarPausa } from '../services/lectura/azure-di.client';
import { contextoValidacion } from '../services/lectura/contexto';
import { lecturaVacia } from '../services/lectura/tipos';
import { mensajeDuplicada } from '../services/lectura/validaciones';
import { borrarEmpresas } from './b7-c1-limpieza';
import { BD_DE_PRUEBAS, empresaDePrueba, linea, type EmpresaDePrueba } from './b9-ayuda-ventas';
import { aceptado, CLAVE, ENDPOINT, NIF_EMISOR, NIF_EMPRESA, respuesta, resultado } from './fixtures/azure-di';

const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

const BASE = `d3-g-${Date.now()}`;
const PDF = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Page >>\nfactura de prueba');
const PROVEEDOR = 'Imprenta Levante SL';
const empresas: string[] = [];

function app(companyId: string) {
  const a = express();
  a.use(express.json({ limit: '20mb' }));
  a.use((req, _res, next) => {
    req.user = { userId: 'u-d3', email: 'd3@test.local', roles: ['contable'], companies: [companyId], rolesPorEmpresa: { [companyId]: ['contable'] } } as never;
    req.companyId = companyId;
    next();
  });
  a.use('/gastos-extractor', gastosRoutes);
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
  fetchMock.mockRestore();
  delete process.env.AZURE_DOCUMENT_INTELLIGENCE_ENDPOINT;
  delete process.env.AZURE_DOCUMENT_INTELLIGENCE_KEY;
});

async function nuevaEmpresa(sufijo: string): Promise<{ E: string; sup: string }> {
  const E = `${BASE}-${sufijo}`;
  empresas.push(E);
  await prisma.company.create({ data: { id: E, name: `D3 ${sufijo}`, fsBaseUrl: 'http://localhost:8080', fsApiKeyEnc: 'k' } });
  await prisma.legalConfig.create({ data: { companyId: E, denominacion: 'Comercial Demo SL', nif: NIF_EMPRESA } });
  const sup = (await prisma.supplier.create({ data: { companyId: E, nombreFiscal: PROVEEDOR, nifCif: NIF_EMISOR } })).id;
  return { E, sup };
}

/** Una factura de gasto ya grabada con el número del fixture, puesta directamente en la BD. */
async function grabada(E: string, supplierId: string, estado: 'DRAFT' | 'PENDING'): Promise<{ id: string; numeroCompleto: string }> {
  const f = await prisma.expenseInvoice.create({
    data: {
      companyId: E,
      supplierId,
      serie: 'G',
      numero: 1,
      numeroCompleto: 'G-1',
      fechaEmision: '2026-03-04',
      fechaVencimiento: '2026-03-04',
      estado,
      baseTotal: 242,
      totalFactura: 242,
      numeroFacturaProveedor: 'F2026/0012',
      numeroProveedorActivo: normalizarNumeroProveedor('F2026/0012'),
    },
  });
  return { id: f.id, numeroCompleto: f.numeroCompleto };
}

/** Lee el fixture resultado-simple (F2026/0012, 04-03-2026, 242,00 €) y devuelve la respuesta LISTA. */
async function leer(E: string): Promise<Record<string, any>> {
  const p = await request(app(E)).post('/gastos-extractor/lecturas').attach('archivo', PDF, 'factura.pdf');
  expect(p.status).toBe(202);
  const id = p.body.data.lecturaId as string;
  await prisma.lecturaDocumento.update({ where: { id }, data: { azureProximaConsulta: new Date(Date.now() - 1000) } });
  colaGet.push(() => resultado('resultado-simple'));
  const r = await request(app(E)).get(`/gastos-extractor/lecturas/${id}`);
  expect(r.status).toBe(200);
  expect(r.body.data.estado).toBe('LISTA');
  return r.body.data;
}

const cuerpo = (lecturaId: string, sup: string) => ({
  proveedor: { id: sup },
  numeroFacturaProveedor: 'F2026/0012',
  fechaEmision: '2026-03-04',
  tipoGasto: 'SUMINISTROS',
  cuentaGasto: '629',
  lineas: [{ descripcion: 'Folletos', cantidad: 1, precioUnitario: 200, tipoIva: 21, tipoRetencion: 0 }],
  totalDocumento: 242,
  tipoDocumento: 'factura',
  lecturaId,
  revisado: true,
});

describeBd('D3: el aviso de repetida dice si la grabada está en borrador (gastos)', () => {
  afterAll(async () => {
    await borrarEmpresas(empresas);
  }, 120_000);

  it('grabada en borrador: lo dice al leer y al guardar', async () => {
    const { E, sup } = await nuevaEmpresa('borrador');
    const f = await grabada(E, sup, 'DRAFT');
    const data = await leer(E);
    const mensaje = `Esta factura ya está grabada (G-1, en borrador): número de factura repetido (F2026/0012), mismo proveedor (${PROVEEDOR}) y mismo importe (242,00 €).`;
    expect(data.gasto.duplicada).toMatchObject({ facturaId: f.id, mensaje });
    expect(data.lectura.campos.numero.motivos).toEqual([mensaje]);
    expect(data.gasto.errores).toEqual([mensaje]);

    const r = await request(app(E)).post('/gastos-extractor/confirmar').send(cuerpo(data.lecturaId, sup));
    expect(r.status).toBe(409);
    expect(r.body.message).toBe(`Esta factura ya está registrada (en borrador): ${PROVEEDOR}, nº F2026/0012, de 242,00 € (registro G-1). Mismo importe.`);
    expect(r.body.details).toMatchObject({ campo: 'numeroFacturaProveedor', facturaId: f.id });
    expect(await prisma.expenseInvoice.count({ where: { companyId: E } })).toBe(1);
  });

  it('control: grabada que no es borrador, el texto de siempre', async () => {
    const { E, sup } = await nuevaEmpresa('firme');
    await grabada(E, sup, 'PENDING');
    const data = await leer(E);
    expect(data.gasto.duplicada.mensaje).toBe(`Esta factura ya está grabada (G-1): número de factura repetido (F2026/0012), mismo proveedor (${PROVEEDOR}) y mismo importe (242,00 €).`);
    const r = await request(app(E)).post('/gastos-extractor/confirmar').send(cuerpo(data.lecturaId, sup));
    expect(r.status).toBe(409);
    expect(r.body.message).toBe(`Esta factura ya está registrada: ${PROVEEDOR}, nº F2026/0012, de 242,00 € (registro G-1). Mismo importe.`);
  });
});

describeBd('D3: al leer una venta, el aviso dice si la grabada está anulada entera', () => {
  let e: EmpresaDePrueba;
  beforeAll(async () => {
    e = await empresaDePrueba('d3-v');
  }, 120_000);
  afterAll(async () => {
    await e.limpiar();
  }, 120_000);

  /** Lo que el lector de ventas sabe de la repetida al leer una factura con ese número. */
  async function repetida(numero: string, fecha: string) {
    const l = lecturaVacia();
    l.numero.valor = numero;
    l.fechaEmision.valor = fecha;
    return (await contextoValidacion(e.id, 'VENTA', l)).duplicado.factura;
  }

  it('anulada entera: «(anulada)»; rectificada solo en parte o sin rectificar: sin marca', async () => {
    const alta = async () => {
      const r = await e.pide('post', '/income-invoices', { customer: { id: e.clienteId }, lineas: [linea(100)] });
      expect(r.status).toBe(201);
      return r.body.data.invoice as { id: string; numeroCompleto: string; fechaEmision: string };
    };
    const entera = await alta();
    const viva = await alta();
    expect((await e.pide('post', `/income-invoices/${entera.id}/credit-note`, { motivo: 'Se anula la operación' })).status).toBe(201);

    const anulada = await repetida(entera.numeroCompleto, entera.fechaEmision);
    expect(anulada).toMatchObject({ facturaId: entera.id, estado: 'anulada' });
    expect(mensajeDuplicada(anulada!)).toMatch(/^Esta factura ya está grabada \(anulada\): número de factura repetido/);

    const sinTocar = await repetida(viva.numeroCompleto, viva.fechaEmision);
    expect(sinTocar).toMatchObject({ facturaId: viva.id });
    expect(sinTocar!.estado ?? null).toBeNull();
    expect(mensajeDuplicada(sinTocar!)).toMatch(/^Esta factura ya está grabada: número de factura repetido/);
  });
});
