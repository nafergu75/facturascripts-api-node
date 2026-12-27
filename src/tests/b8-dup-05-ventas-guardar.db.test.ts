/**
 * B8-DUP-05. Al GUARDAR una venta leída cuyo número ya está grabado (la segunda
 * lectura se hizo antes de registrar la primera, así que al leer no avisó), el
 * error dice el cliente y el importe de la grabada, si el importe coincide, y
 * lleva su id para enlazarla. Sigue siendo 400 FACTURA_DUPLICADA en el número.
 * Y dos confirmaciones a la vez: una entra y la otra recibe ese mismo error,
 * no un fallo de base de datos.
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
import { clientesService } from '../services/clientes.service';
import { _reiniciarPausa } from '../services/lectura/azure-di.client';
import { borrarEmpresas } from './b7-c1-limpieza';
import { aceptado, CLAVE, ENDPOINT, NIF_EMISOR, NIF_EMPRESA, respuesta, resultado } from './fixtures/azure-di';

const E = `b8-dup-05-${Date.now()}`;
const CARRERA = `${E}-carrera`;
const PDF = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Page >>\nfactura emitida');
const CLIENTE = 'COMERCIAL DEMO SL';

function app(companyId: string) {
  const a = express();
  a.use(express.json({ limit: '20mb' }));
  a.use((req, _res, next) => {
    req.user = { userId: 'u-dup', email: 'dup@test.local', roles: ['ventas'], companies: [companyId], rolesPorEmpresa: { [companyId]: ['ventas'] } } as never;
    req.companyId = companyId;
    next();
  });
  a.use('/ingresos-extractor', ingresosRoutes);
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

async function leer(companyId: string): Promise<Record<string, any>> {
  const p = await request(app(companyId)).post('/ingresos-extractor/lecturas').attach('archivo', PDF, 'emitida.pdf');
  expect(p.status).toBe(202);
  const id = p.body.data.lecturaId;
  await prisma.lecturaDocumento.update({ where: { id }, data: { azureProximaConsulta: new Date(Date.now() - 1000) } });
  colaGet.push(() => resultado('resultado-simple'));
  const r = await request(app(companyId)).get(`/ingresos-extractor/lecturas/${id}`);
  expect(r.status).toBe(200);
  expect(r.body.data.estado).toBe('LISTA');
  return r.body.data;
}

const confirmar = (companyId: string, documentId: string) => request(app(companyId)).post('/ingresos-extractor/confirmar').send({ documentId });

beforeAll(async () => {
  for (const id of [E, CARRERA]) {
    await prisma.company.create({ data: { id, name: 'Imprenta Levante SL', fsBaseUrl: 'http://localhost:8080', fsApiKeyEnc: 'k' } });
    await prisma.legalConfig.create({ data: { companyId: id, denominacion: 'Imprenta Levante SL', nif: NIF_EMISOR } });
    await clientesService.create(id, { nombreFiscal: CLIENTE, nifCif: NIF_EMPRESA });
  }
});
afterAll(async () => {
  await borrarEmpresas([E, CARRERA]);
}, 120_000);

describe('B8-DUP-05 · guardar una venta leída con el número de una ya grabada', () => {
  let facturaId: string;
  let tercera: Record<string, any>;

  it('dice el cliente y el importe de la grabada, que el importe es el mismo, y lleva su id', async () => {
    // Dos lecturas de la misma factura abiertas a la vez: ninguna avisa al leer.
    const primera = await leer(E);
    const segunda = await leer(E);
    tercera = await leer(E);
    const r1 = await confirmar(E, primera.ingreso.documentId);
    expect(r1.status).toBe(201);
    facturaId = r1.body.data.facturaId;

    const r = await confirmar(E, segunda.ingreso.documentId);

    expect(r.status).toBe(400);
    expect(r.body.message).toBe(`La factura F2026/0012 ya existe: cliente ${CLIENTE}, de 242,00 €. Mismo importe.`);
    expect(r.body.details).toMatchObject({ codigo: 'FACTURA_DUPLICADA', campo: 'numero', facturaId });
    expect(await prisma.incomeInvoice.count({ where: { companyId: E } })).toBe(1);
  });

  it('si el importe de la grabada es otro, dice los dos', async () => {
    await prisma.incomeInvoice.update({ where: { id: facturaId }, data: { totalFactura: 1331, totalFacturaDoc: 1331 } });

    const r = await confirmar(E, tercera.ingreso.documentId);

    expect(r.status).toBe(400);
    expect(r.body.message).toBe(`La factura F2026/0012 ya existe: cliente ${CLIENTE}, de 1.331,00 €. El importe es distinto: 242,00 € aquí, 1.331,00 € en la grabada.`);
    expect(r.body.details).toMatchObject({ codigo: 'FACTURA_DUPLICADA', campo: 'numero', facturaId });
  });

  it('dos confirmaciones a la vez de dos lecturas con el mismo número: una 201 y la otra FACTURA_DUPLICADA, nunca 500', async () => {
    const a = await leer(CARRERA);
    const b = await leer(CARRERA);

    const r = await Promise.all([confirmar(CARRERA, a.ingreso.documentId), confirmar(CARRERA, b.ingreso.documentId)]);

    expect(r.map((x) => x.status).sort()).toEqual([201, 400]);
    const pierde = r.find((x) => x.status === 400)!;
    const gana = r.find((x) => x.status === 201)!;
    expect(pierde.body.details).toMatchObject({ codigo: 'FACTURA_DUPLICADA', campo: 'numero', facturaId: gana.body.data.facturaId });
    expect(pierde.body.message).toBe(`La factura F2026/0012 ya existe: cliente ${CLIENTE}, de 242,00 €. Mismo importe.`);
    expect(await prisma.incomeInvoice.count({ where: { companyId: CARRERA } })).toBe(1);
  });
});
