/**
 * D5. El lector de gastos mira OTRA VEZ, al guardar, si hay una factura parecida ya
 * grabada (mismo proveedor, mismo importe y misma fecha con otro número). Antes solo
 * se miraba al leer: una parecida que apareciera después (otra lectura abierta a la
 * vez) o que lo fuera por una corrección de fecha o importe en el formulario entraba
 * sin aviso.
 *
 * La confirmación va ligada a la factura parecida concreta: el cuerpo trae
 * `repetidaVista` con su id, también cuando ya avisó de ella la lectura. Un «He
 * revisado» sin ese id no vale: no dice qué factura se vio (G1-02).
 *
 * Sobre BD real y sin llamar a Azure ni a Anthropic. Fixture resultado-simple:
 * F2026/0012, 04-03-2026, 242,00 €.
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
import { borrarEmpresas } from './b7-c1-limpieza';
import { BD_DE_PRUEBAS } from './b9-ayuda-ventas';
import { aceptado, CLAVE, ENDPOINT, NIF_EMISOR, NIF_EMPRESA, respuesta, resultado } from './fixtures/azure-di';

const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

const BASE = `d5-${Date.now()}`;
const PDF = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Page >>\nfactura de prueba');
const PROVEEDOR = 'Imprenta Levante SL';
const empresas: string[] = [];

function app(companyId: string) {
  const a = express();
  a.use(express.json({ limit: '20mb' }));
  a.use((req, _res, next) => {
    req.user = { userId: 'u-d5', email: 'd5@test.local', roles: ['contable'], companies: [companyId], rolesPorEmpresa: { [companyId]: ['contable'] } } as never;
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
  await prisma.company.create({ data: { id: E, name: `D5 ${sufijo}`, fsBaseUrl: 'http://localhost:8080', fsApiKeyEnc: 'k' } });
  await prisma.legalConfig.create({ data: { companyId: E, denominacion: 'Comercial Demo SL', nif: NIF_EMPRESA } });
  const sup = (await prisma.supplier.create({ data: { companyId: E, nombreFiscal: PROVEEDOR, nifCif: NIF_EMISOR } })).id;
  return { E, sup };
}

let correlativo = 0;
/** Una factura de gasto ya grabada (otro número), puesta directamente en la BD. */
async function grabada(E: string, supplierId: string, d: { numero: string; total: number; fecha: string }): Promise<{ id: string; numeroCompleto: string }> {
  const n = ++correlativo;
  const f = await prisma.expenseInvoice.create({
    data: {
      companyId: E,
      supplierId,
      serie: 'G',
      numero: 900 + n,
      numeroCompleto: `G-${900 + n}`,
      fechaEmision: d.fecha,
      fechaVencimiento: d.fecha,
      estado: 'PENDING',
      baseTotal: d.total,
      totalFactura: d.total,
      numeroFacturaProveedor: d.numero,
      numeroProveedorActivo: normalizarNumeroProveedor(d.numero),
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

const cuerpo = (lecturaId: string, sup: string, extra: Record<string, unknown> = {}) => ({
  proveedor: { id: sup },
  numeroFacturaProveedor: 'F2026/0012',
  fechaEmision: '2026-03-04',
  tipoGasto: 'SUMINISTROS',
  cuentaGasto: '629',
  lineas: [{ descripcion: 'Folletos', cantidad: 1, precioUnitario: 200, tipoIva: 21, tipoRetencion: 0 }],
  totalDocumento: 242,
  tipoDocumento: 'factura',
  lecturaId,
  ...extra,
});
const confirmar = (E: string, c: Record<string, unknown>) => request(app(E)).post('/gastos-extractor/confirmar').send(c);
const cuantas = (E: string) => prisma.expenseInvoice.count({ where: { companyId: E } });

/** El 400 que pide confirmar la parecida, con ella dentro para enseñarla. */
function pideConfirmar(r: { status: number; body: any }, f: { id: string; numeroCompleto: string }): void {
  expect(r.status).toBe(400);
  expect(r.body.details).toMatchObject({
    codigo: 'FALTA_REVISION',
    motivo: 'POSIBLE_REPETIDA',
    posibleRepetida: { facturaId: f.id, numeroCompleto: f.numeroCompleto, proveedor: PROVEEDOR },
  });
  expect(r.body.details.posibleRepetida.mensaje).toMatch(/^Puede que esta factura ya esté grabada/);
  expect(r.body.details.validaciones).toEqual([{ codigo: 'POSIBLE_REPETIDA', nivel: 'revisar', campos: [], mensaje: r.body.details.posibleRepetida.mensaje }]);
}

describeBd('D5: al guardar se vuelve a mirar si hay una factura parecida', () => {
  afterAll(async () => {
    await borrarEmpresas(empresas);
  }, 120_000);

  it('la parecida aparece DESPUÉS de leer: no se guarda sin confirmarla, y con la confirmación sí', async () => {
    const { E, sup } = await nuevaEmpresa('despues');
    const data = await leer(E);
    expect(data.gasto.posibleRepetida).toBeNull();
    expect(data.lectura.requiereRevision).toBe(false);
    const f = await grabada(E, sup, { numero: 'OTRO-1', total: 242, fecha: '2026-03-04' });

    pideConfirmar(await confirmar(E, cuerpo(data.lecturaId, sup)), f);
    expect(await cuantas(E)).toBe(1);
    // Un «He revisado» sin decir de qué factura no vale: la lectura no avisó de esta.
    pideConfirmar(await confirmar(E, cuerpo(data.lecturaId, sup, { revisado: true })), f);
    // Ni la confirmación de otra factura.
    pideConfirmar(await confirmar(E, cuerpo(data.lecturaId, sup, { repetidaVista: 'otra-factura' })), f);
    expect(await cuantas(E)).toBe(1);
    expect((await prisma.lecturaDocumento.findUniqueOrThrow({ where: { id: data.lecturaId } })).estado).toBe('LISTA');

    const r = await confirmar(E, cuerpo(data.lecturaId, sup, { repetidaVista: f.id }));
    expect(r.status).toBe(201);
    expect(await cuantas(E)).toBe(2);
  });

  it('la parecida lo es por una corrección de fecha e importe en el formulario', async () => {
    const { E, sup } = await nuevaEmpresa('correccion');
    const f = await grabada(E, sup, { numero: 'OTRO-2', total: 363, fecha: '2026-03-05' });
    const data = await leer(E);
    expect(data.gasto.posibleRepetida).toBeNull();
    const corregido = { fechaEmision: '2026-03-05', lineas: [{ descripcion: 'Folletos', cantidad: 1, precioUnitario: 300, tipoIva: 21, tipoRetencion: 0 }], totalDocumento: 363 };

    pideConfirmar(await confirmar(E, cuerpo(data.lecturaId, sup, corregido)), f);
    expect(await cuantas(E)).toBe(1);
    expect((await confirmar(E, cuerpo(data.lecturaId, sup, { ...corregido, repetidaVista: f.id }))).status).toBe(201);
    expect(await cuantas(E)).toBe(2);
  });

  it('la que ya avisó la lectura vale con «He revisado» y el id de la que se vio', async () => {
    const { E, sup } = await nuevaEmpresa('avisada');
    const f = await grabada(E, sup, { numero: 'OTRO-3', total: 242, fecha: '2026-03-04' });
    const data = await leer(E);
    expect(data.gasto.posibleRepetida).toMatchObject({ facturaId: f.id });
    expect((await confirmar(E, cuerpo(data.lecturaId, sup))).status).toBe(400);
    expect((await confirmar(E, cuerpo(data.lecturaId, sup, { revisado: true, repetidaVista: f.id }))).status).toBe(201);
    expect(await cuantas(E)).toBe(2);
  });

  it('G1-02: lo revisado vale para la que se vio, no para otra que el aviso pase a señalar al volver a consultar la lectura', async () => {
    const { E, sup } = await nuevaEmpresa('otra-consulta');
    const f1 = await grabada(E, sup, { numero: 'OTRO-5', total: 242, fecha: '2026-03-04' });
    const data = await leer(E);
    expect(data.gasto.posibleRepetida).toMatchObject({ facturaId: f1.id });

    // Después se graba otra parecida, y alguien vuelve a consultar la lectura: el aviso guardado ya habla de F2.
    const f2 = await grabada(E, sup, { numero: 'OTRO-6', total: 242, fecha: '2026-03-04' });
    const otraVez = await request(app(E)).get(`/gastos-extractor/lecturas/${data.lecturaId}`);
    expect(otraVez.body.data.gasto.posibleRepetida).toMatchObject({ facturaId: f2.id });

    pideConfirmar(await confirmar(E, cuerpo(data.lecturaId, sup, { revisado: true })), f2);
    pideConfirmar(await confirmar(E, cuerpo(data.lecturaId, sup, { revisado: true, repetidaVista: f1.id })), f2);
    expect(await cuantas(E)).toBe(2);
    expect((await confirmar(E, cuerpo(data.lecturaId, sup, { revisado: true, repetidaVista: f2.id }))).status).toBe(201);
    expect(await cuantas(E)).toBe(3);
  });

  it('control: sin parecida se guarda sin confirmar nada, y `repetidaVista` no se guarda en la factura', async () => {
    const { E, sup } = await nuevaEmpresa('limpia');
    await grabada(E, sup, { numero: 'OTRO-4', total: 242, fecha: '2026-03-03' }); // otra fecha: no es parecida
    const data = await leer(E);
    const r = await confirmar(E, cuerpo(data.lecturaId, sup, { repetidaVista: 'da-igual' }));
    expect(r.status).toBe(201);
    expect(await cuantas(E)).toBe(2);
  });
});
