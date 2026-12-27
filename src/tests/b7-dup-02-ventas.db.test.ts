/**
 * B7-DUP-02. El lector de ventas, cuando el numero de la factura leida ya esta
 * grabado, dice QUE coincide con la grabada: el numero, el cliente (por NIF) y
 * el importe, o lo que no coincide. Sobre BD real y sin llamar a Azure ni a
 * Anthropic. Las empresas no se mezclan.
 *
 * La lectura es siempre el fixture resultado-simple: F2026/0012, cliente
 * COMERCIAL DEMO SL, 242,00 €. Crea sus empresas y al final las borra.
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

const E = `b7-dup-02-${Date.now()}`;
const OTRA = `${E}-otra`;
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

const deDuplicada = (data: Record<string, any>): string[] => (data.ingreso.errores as string[]).filter((e) => /ya está grabada|Ya registraste/.test(e));

let facturaId: string;
beforeAll(async () => {
  for (const id of [E, OTRA]) {
    await prisma.company.create({ data: { id, name: 'Imprenta Levante SL', fsBaseUrl: 'http://localhost:8080', fsApiKeyEnc: 'k' } });
    // En ventas la empresa es la emisora de los fixtures.
    await prisma.legalConfig.create({ data: { companyId: id, denominacion: 'Imprenta Levante SL', nif: NIF_EMISOR } });
    await clientesService.create(id, { nombreFiscal: CLIENTE, nifCif: NIF_EMPRESA });
  }
});
afterAll(async () => {
  await borrarEmpresas([E, OTRA]);
}, 120_000);

describe('B7-DUP-02 el lector de ventas dice qué coincide con la factura ya grabada', () => {
  it('la primera vez no dice nada y se registra', async () => {
    const data = await leer(E);
    expect(deDuplicada(data)).toEqual([]);
    expect(data.lectura.estado).toBe('ok');
    const r = await request(app(E)).post('/ingresos-extractor/confirmar').send({ documentId: data.ingreso.documentId });
    expect(r.status).toBe(201);
    facturaId = r.body.data.facturaId;
  });

  it('la misma otra vez: número de factura repetido, mismo cliente y mismo importe', async () => {
    const data = await leer(E);
    const mensaje = `Esta factura ya está grabada: número de factura repetido (F2026/0012), mismo cliente (${CLIENTE}) y mismo importe (242,00 €).`;
    expect(deDuplicada(data)).toEqual([mensaje]);
    expect(data.lectura.estado).toBe('error');
    expect(data.lectura.campos.numero).toMatchObject({ estado: 'error', motivos: [mensaje], codigos: ['DUPLICADA'] });
  });

  it('en otra empresa esa factura no está grabada: no avisa', async () => {
    const data = await leer(OTRA);
    expect(deDuplicada(data)).toEqual([]);
    expect(data.lectura.estado).toBe('ok');
  });

  it('si el importe de la grabada es otro, lo dice con los dos importes', async () => {
    await prisma.incomeInvoice.update({ where: { id: facturaId }, data: { totalFactura: 1331, totalFacturaDoc: 1331 } });
    const data = await leer(E);
    expect(deDuplicada(data)).toEqual([
      `Esta factura ya está grabada: número de factura repetido (F2026/0012) y mismo cliente (${CLIENTE}); el importe es distinto (242,00 € aquí, 1.331,00 € en la grabada).`,
    ]);
    await prisma.incomeInvoice.update({ where: { id: facturaId }, data: { totalFactura: 242, totalFacturaDoc: 242 } });
  });

  it('si la grabada es de otro cliente, lo dice con los dos nombres', async () => {
    const otro = await clientesService.create(E, { nombreFiscal: 'Otro Cliente SL', nifCif: 'A58818501' });
    await prisma.incomeInvoice.update({ where: { id: facturaId }, data: { customerId: String((otro as { id: string }).id) } });
    const data = await leer(E);
    expect(deDuplicada(data)).toEqual([
      `Esta factura ya está grabada: número de factura repetido (F2026/0012) y mismo importe (242,00 €); el cliente es distinto (${CLIENTE} aquí, Otro Cliente SL en la grabada).`,
    ]);
    expect(data.lectura.estado).toBe('error');
  });
});
