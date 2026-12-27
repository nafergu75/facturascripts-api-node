/**
 * B8-DUP-07-R1. Al poner al dia el aviso de repetida, el GET /lecturas/:id escribia la fila con
 * lo que habia cargado al empezar. Si entre la carga y la escritura se cambiaba el origen del
 * proveedor (POST /lecturas/:id/origen-tercero), el GET lo pisaba con su copia vieja: la eleccion
 * se perdia y al confirmar se validaba con el origen de antes.
 *
 * Ahora la escritura del GET solo vale si la fila no ha cambiado desde que se cargo; si cambio,
 * se vuelve a cargar y se responde con lo que hay.
 *
 * El cambio de origen se cuela justo despues de la consulta de repetidas del GET (entre la carga
 * y la escritura), sobre BD real y sin llamar a Azure ni a Anthropic.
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

// El hueco entre la carga de la fila y la escritura del GET: lo que se ponga aqui se ejecuta una vez,
// justo despues de la consulta de repetidas.
const mockHueco: { enMedio: (() => Promise<void>) | null } = { enMedio: null };
jest.mock('../services/lectura/contexto', () => {
  const real = jest.requireActual('../services/lectura/contexto') as typeof import('../services/lectura/contexto');
  return {
    ...real,
    repeticionGasto: async (...a: Parameters<typeof real.repeticionGasto>) => {
      const r = await real.repeticionGasto(...a);
      const f = mockHueco.enMedio;
      mockHueco.enMedio = null;
      if (f) await f();
      return r;
    },
  };
});

import express from 'express';
import request from 'supertest';
import { prisma } from '../config/database';
import { normalizarNumeroProveedor } from '../domain/factura-gasto.model';
import { errorMiddleware } from '../middleware/error.middleware';
import gastosRoutes from '../routes/gastos-extractor.routes';
import { _reiniciarPausa } from '../services/lectura/azure-di.client';
import { borrarEmpresas } from './b7-c1-limpieza';
import { aceptado, CLAVE, ENDPOINT, NIF_EMISOR, NIF_EMPRESA, respuesta, resultado } from './fixtures/azure-di';

const BASE = `b8-dup-07-r1-r1-${Date.now()}`;
const PDF = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Page >>\nfactura de prueba');
const PROVEEDOR = 'Imprenta Levante SL';
const empresas: string[] = [];

function app(companyId: string) {
  const a = express();
  a.use(express.json({ limit: '20mb' }));
  a.use((req, _res, next) => {
    req.user = { userId: 'u-dup', email: 'dup@test.local', roles: ['contable'], companies: [companyId], rolesPorEmpresa: { [companyId]: ['contable'] } } as never;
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
afterAll(async () => {
  await borrarEmpresas(empresas);
}, 120_000);

/** Empresa nueva (la receptora de los fixtures) y, si se pide, el proveedor de los fixtures dado de alta. */
async function nuevaEmpresa(sufijo: string, conProveedor = true): Promise<{ E: string; sup: string }> {
  const E = `${BASE}-${sufijo}`;
  empresas.push(E);
  await prisma.company.create({ data: { id: E, name: `Dup ${sufijo}`, fsBaseUrl: 'http://localhost:8080', fsApiKeyEnc: 'k' } });
  await prisma.legalConfig.create({ data: { companyId: E, denominacion: 'Comercial Demo SL', nif: NIF_EMPRESA } });
  const sup = conProveedor ? await proveedor(E, PROVEEDOR, NIF_EMISOR) : '';
  return { E, sup };
}
const proveedor = async (E: string, nombreFiscal: string, nifCif: string) => (await prisma.supplier.create({ data: { companyId: E, nombreFiscal, nifCif } })).id;

let correlativo = 0;
/** Una factura de gasto ya grabada, puesta directamente en la BD. */
async function grabada(E: string, supplierId: string, d: { numero: string; total: number; fecha?: string; anulada?: boolean; creada?: Date }): Promise<{ id: string; numeroCompleto: string }> {
  const n = ++correlativo;
  const f = await prisma.expenseInvoice.create({
    data: {
      companyId: E,
      supplierId,
      serie: 'G',
      numero: n,
      numeroCompleto: `G-${n}`,
      fechaEmision: d.fecha ?? '2026-03-04',
      fechaVencimiento: d.fecha ?? '2026-03-04',
      estado: d.anulada ? 'ANULADA' : 'PENDING',
      baseTotal: d.total,
      totalFactura: d.total,
      numeroFacturaProveedor: d.numero,
      numeroProveedorActivo: d.anulada ? null : normalizarNumeroProveedor(d.numero),
      anuladaEn: d.anulada ? '2026-03-10' : null,
      ...(d.creada ? { createdAt: d.creada } : {}),
    },
  });
  return { id: f.id, numeroCompleto: f.numeroCompleto };
}

/** Lee el fixture resultado-simple en esa empresa y devuelve la respuesta LISTA. */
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

const codigos = async (lecturaId: string) => {
  const fila = await prisma.lecturaDocumento.findUniqueOrThrow({ where: { id: lecturaId } });
  return ((fila.validaciones ?? []) as Array<{ codigo: string; nivel: string; mensaje: string }>).filter((v) => v.codigo === 'DUPLICADA' || v.codigo === 'POSIBLE_REPETIDA');
};

const anular = (id: string) => prisma.expenseInvoice.update({ where: { id }, data: { estado: 'ANULADA', anuladaEn: '2026-03-10', numeroProveedorActivo: null } });
const consultar = async (E: string, lecturaId: string): Promise<Record<string, any>> => {
  const r = await request(app(E)).get(`/gastos-extractor/lecturas/${lecturaId}`);
  expect(r.status).toBe(200);
  return r.body.data;
};

describe('B8-DUP-07-R1 · el GET no pisa un cambio hecho entretanto', () => {
  it('el origen del proveedor elegido mientras el GET ponía al día el aviso se conserva', async () => {
    const { E, sup } = await nuevaEmpresa('carrera');
    const f = await grabada(E, sup, { numero: 'F2026/0O12', total: 242 });
    const leida = await leer(E);
    expect(leida.gasto.posibleRepetida).toMatchObject({ facturaId: f.id });
    await anular(f.id);

    // Mientras el GET tiene su copia de la fila, llega el cambio de origen y se confirma.
    mockHueco.enMedio = async () => {
      const c = await request(app(E)).post(`/gastos-extractor/lecturas/${leida.lecturaId}/origen-tercero`).send({ origen: 'UE', pais: 'FR' });
      expect(c.status).toBe(200);
    };
    const data = await consultar(E, leida.lecturaId);
    expect(mockHueco.enMedio).toBeNull();

    const fila = await prisma.lecturaDocumento.findUniqueOrThrow({ where: { id: leida.lecturaId } });
    expect((fila.resultado as { origenTercero?: unknown }).origenTercero).toEqual({ origen: 'UE', pais: 'FR' });
    // Y la respuesta del GET es la de la fila tal como quedó: sin el aviso de la anulada y con el origen elegido.
    expect(data.gasto.posibleRepetida).toBeNull();
    expect(await codigos(leida.lecturaId)).toEqual([]);
    expect(data).toEqual(await consultar(E, leida.lecturaId));
  });
});
