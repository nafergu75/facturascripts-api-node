/**
 * B7-DUP-01. El lector de gastos dice si la factura leida ya esta grabada y
 * QUE coincide, sobre BD real y sin llamar a Azure ni a Anthropic:
 *
 *  - mismo proveedor y mismo numero: bloquea, y dice si el importe coincide;
 *  - mismo proveedor, mismo importe y misma fecha con otro numero: avisa
 *    (POSIBLE_REPETIDA, «revisar») y deja guardar;
 *  - no avisa con otro proveedor, otra empresa, una anulada ni un proveedor nuevo.
 *
 * Cada caso crea su empresa y al final se borran todas.
 * La lectura es siempre el fixture resultado-simple: F2026/0012, 04-03-2026, 242,00 €.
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
import { gastoPosibleRepetida } from '../services/lectura/contexto';
import { borrarEmpresas } from './b7-c1-limpieza';
import { aceptado, CLAVE, ENDPOINT, NIF_EMISOR, NIF_EMPRESA, respuesta, resultado } from './fixtures/azure-di';

const BASE = `b7-dup-01-${Date.now()}`;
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

/** La lectura no dice nada de repetidas. */
function sinAviso(data: Record<string, any>): void {
  expect(data.gasto.duplicada).toBeNull();
  expect(data.gasto.posibleRepetida).toBeNull();
  expect(data.lectura).toMatchObject({ estado: 'ok', requiereRevision: false, generales: [], avisos: [] });
  expect(data.gasto.errores).toEqual([]);
}

describe('B7-DUP-01 mismo proveedor y mismo número: bloquea y dice qué coincide', () => {
  it('con el mismo importe: «número de factura repetido, mismo proveedor y mismo importe»', async () => {
    const { E, sup } = await nuevaEmpresa('igual');
    const f = await grabada(E, sup, { numero: 'f2026/0012', total: 242 });
    const data = await leer(E);
    const mensaje = `Esta factura ya está grabada (${f.numeroCompleto}): número de factura repetido (f2026/0012), mismo proveedor (${PROVEEDOR}) y mismo importe (242,00 €).`;
    expect(data.gasto.duplicada).toEqual({
      facturaId: f.id,
      numeroCompleto: f.numeroCompleto,
      numeroFacturaProveedor: 'f2026/0012',
      proveedor: PROVEEDOR,
      total: 242,
      coincide: { numero: true, proveedor: true, importe: true },
      mensaje,
    });
    // La duplicada ya lo dice todo: no hay, ademas, una «posible repetida».
    expect(data.gasto.posibleRepetida).toBeNull();
    expect(data.lectura.estado).toBe('error');
    expect(data.lectura.campos.numero).toMatchObject({ estado: 'error', motivos: [mensaje], codigos: ['DUPLICADA'] });
    expect(data.gasto.errores).toEqual([mensaje]);
    expect(await codigos(data.lecturaId)).toEqual([expect.objectContaining({ codigo: 'DUPLICADA', nivel: 'error', mensaje })]);

    // Y al guardar: 409, con el importe de la grabada.
    const r = await request(app(E)).post('/gastos-extractor/confirmar').send(cuerpo(data.lecturaId, sup, { revisado: true }));
    expect(r.status).toBe(409);
    expect(r.body.message).toBe(`Esta factura ya está registrada: ${PROVEEDOR}, nº f2026/0012, de 242,00 € (registro ${f.numeroCompleto}). Mismo importe.`);
    expect(r.body.details).toMatchObject({ campo: 'numeroFacturaProveedor', facturaId: f.id });
    expect(await prisma.expenseInvoice.count({ where: { companyId: E } })).toBe(1);
  });

  it('con otro importe: lo dice, con los dos importes y el punto de miles', async () => {
    const { E, sup } = await nuevaEmpresa('importe');
    const f = await grabada(E, sup, { numero: 'F2026/0012', total: 1331 });
    const data = await leer(E);
    const mensaje = `Esta factura ya está grabada (${f.numeroCompleto}): número de factura repetido (F2026/0012) y mismo proveedor (${PROVEEDOR}); el importe es distinto (242,00 € aquí, 1.331,00 € en la grabada).`;
    expect(data.gasto.duplicada).toMatchObject({ facturaId: f.id, total: 1331, coincide: { numero: true, proveedor: true, importe: false }, mensaje });
    expect(data.gasto.posibleRepetida).toBeNull();
    expect(data.lectura.estado).toBe('error');
    expect(data.lectura.campos.numero.motivos).toEqual([mensaje]);

    const r = await request(app(E)).post('/gastos-extractor/confirmar').send(cuerpo(data.lecturaId, sup, { revisado: true }));
    expect(r.status).toBe(409);
    expect(r.body.message).toBe(`Esta factura ya está registrada: ${PROVEEDOR}, nº F2026/0012, de 1.331,00 € (registro ${f.numeroCompleto}). El importe es distinto: 242,00 € aquí, 1.331,00 € en la grabada.`);
  });
});

describe('B7-DUP-01 mismo proveedor, importe y fecha con otro número: avisa y deja guardar', () => {
  it('POSIBLE_REPETIDA en «revisar», con la grabada para enlazarla; se guarda marcando «He revisado»', async () => {
    const { E, sup } = await nuevaEmpresa('posible');
    const f = await grabada(E, sup, { numero: 'F2026/0O12', total: 242 });
    const data = await leer(E);
    const mensaje = `Puede que esta factura ya esté grabada (${f.numeroCompleto}, nº F2026/0O12, de 04/03/2026): mismo proveedor (${PROVEEDOR}) y mismo importe (242,00 €). Comprueba el número antes de guardar.`;
    expect(data.gasto.duplicada).toBeNull();
    expect(data.gasto.posibleRepetida).toEqual({
      facturaId: f.id,
      numeroCompleto: f.numeroCompleto,
      numeroFacturaProveedor: 'F2026/0O12',
      fecha: '2026-03-04',
      total: 242,
      otras: 0,
      proveedor: PROVEEDOR,
      mensaje,
    });
    // No es un error: queda para revisar, como aviso general.
    expect(data.lectura).toMatchObject({ estado: 'revisar', requiereRevision: true, generales: [{ nivel: 'revisar', mensaje }] });
    expect(data.lectura.avisos).toContain(mensaje);
    expect(data.lectura.campos.numero).toMatchObject({ estado: 'ok' });
    expect(await codigos(data.lecturaId)).toEqual([expect.objectContaining({ codigo: 'POSIBLE_REPETIDA', nivel: 'revisar', campos: [], mensaje })]);

    // Sin «He revisado» no se guarda; con ella y el id de la que se vio (G1-02), si: no bloquea.
    const sin = await request(app(E)).post('/gastos-extractor/confirmar').send(cuerpo(data.lecturaId, sup));
    expect(sin.status).toBe(400);
    expect(sin.body.details.codigo).toBe('FALTA_REVISION');
    const con = await request(app(E)).post('/gastos-extractor/confirmar').send(cuerpo(data.lecturaId, sup, { revisado: true, repetidaVista: f.id }));
    expect(con.status).toBe(201);
    expect(con.body.data.factura).toMatchObject({ numeroFacturaProveedor: 'F2026/0012', estado: 'DRAFT' });
    expect(await prisma.expenseInvoice.count({ where: { companyId: E } })).toBe(2);
  });

  it('con varias: la más reciente y cuántas más', async () => {
    const { E, sup } = await nuevaEmpresa('varias');
    await grabada(E, sup, { numero: 'VIEJA-1', total: 242, creada: new Date('2026-03-05T10:00:00Z') });
    await grabada(E, sup, { numero: 'VIEJA-2', total: 242, creada: new Date('2026-03-06T10:00:00Z') });
    const reciente = await grabada(E, sup, { numero: 'RECIENTE', total: 242, creada: new Date('2026-03-07T10:00:00Z') });
    const data = await leer(E);
    expect(data.gasto.posibleRepetida).toMatchObject({ facturaId: reciente.id, numeroFacturaProveedor: 'RECIENTE', otras: 2 });
    expect(data.gasto.posibleRepetida.mensaje).toBe(
      `Puede que esta factura ya esté grabada (${reciente.numeroCompleto}, nº RECIENTE, de 04/03/2026): mismo proveedor (${PROVEEDOR}) y mismo importe (242,00 €). Comprueba el número antes de guardar. Hay 2 más con el mismo proveedor, importe y fecha.`,
    );
  });

  it('otra fecha u otro importe (aunque sea un céntimo): no avisa', async () => {
    const { E, sup } = await nuevaEmpresa('casi');
    await grabada(E, sup, { numero: 'OTRA-FECHA', total: 242, fecha: '2026-03-05' });
    await grabada(E, sup, { numero: 'OTRO-IMPORTE', total: 242.01 });
    sinAviso(await leer(E));
  });

  it('la factura de la propia lectura no cuenta', async () => {
    const { E, sup } = await nuevaEmpresa('propia');
    const f = await grabada(E, sup, { numero: 'PROPIA-1', total: 242 });
    const datos = { numero: 'F2026/0012', fecha: '2026-03-04', total: 242 };
    expect(await gastoPosibleRepetida(E, sup, datos)).toMatchObject({ facturaId: f.id });
    expect(await gastoPosibleRepetida(E, sup, { ...datos, excluirFacturaId: f.id })).toBeNull();
    // Sin número leído también se compara; sin fecha o sin total, no hay con qué.
    expect(await gastoPosibleRepetida(E, sup, { ...datos, numero: null })).toMatchObject({ facturaId: f.id });
    expect(await gastoPosibleRepetida(E, sup, { ...datos, fecha: null })).toBeNull();
    expect(await gastoPosibleRepetida(E, sup, { ...datos, total: null })).toBeNull();
  });
});

describe('B7-DUP-01 cuándo no avisa', () => {
  it('el mismo importe y la misma fecha con OTRO proveedor', async () => {
    const { E } = await nuevaEmpresa('otro-proveedor');
    const otro = await proveedor(E, 'Otro Proveedor SL', 'A58818501');
    await grabada(E, otro, { numero: 'F2026/0012', total: 242 });
    sinAviso(await leer(E));
  });

  it('la misma factura en OTRA empresa: las empresas no se mezclan', async () => {
    const { E } = await nuevaEmpresa('esta');
    const otra = await nuevaEmpresa('ajena');
    await grabada(otra.E, otra.sup, { numero: 'F2026/0012', total: 242 });
    await grabada(otra.E, otra.sup, { numero: 'OTRO-NUMERO', total: 242 });
    sinAviso(await leer(E));
    // En la otra empresa, la suya si es la duplicada.
    expect((await leer(otra.E)).gasto.duplicada).toMatchObject({ coincide: { numero: true, proveedor: true, importe: true } });
  });

  it('una factura ANULADA, con el mismo número o con otro', async () => {
    const { E, sup } = await nuevaEmpresa('anulada');
    await grabada(E, sup, { numero: 'F2026/0012', total: 242, anulada: true });
    await grabada(E, sup, { numero: 'OTRO-NUMERO', total: 242, anulada: true });
    sinAviso(await leer(E));
  });

  it('un proveedor que aún no existe: no hay con qué comparar', async () => {
    const { E } = await nuevaEmpresa('nuevo', false);
    const data = await leer(E);
    expect(data.gasto.proveedorExistente).toBeNull();
    expect(data.gasto.duplicada).toBeNull();
    expect(data.gasto.posibleRepetida).toBeNull();
    expect(await codigos(data.lecturaId)).toEqual([]);
  });
});
