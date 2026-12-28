/**
 * B8-DUP-07, parte (a). El panel del lector de gastos («Puede que esta factura
 * ya esté grabada…», el número en rojo, «He revisado») salía de la foto guardada
 * al leer, y el recuadro con el enlace se calcula en cada consulta: si la
 * factura grabada se anulaba después de leer, el recuadro desaparecía pero el
 * panel seguía avisando y pidiendo la revisión.
 *
 * Ahora, si la lectura avisaba de una repetida y ya no lo es (o es otra), el
 * panel, los avisos, el estado y lo guardado se ponen al día en la consulta.
 * Las partes b y c (una coincidencia que aparece después de leer, o por una
 * corrección en el formulario) se resolvieron con D5: se mira otra vez al guardar
 * y se pide confirmar esa factura (src/tests/d5-repetida-al-guardar.db.test.ts).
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
import { aceptado, CLAVE, ENDPOINT, NIF_EMISOR, NIF_EMPRESA, respuesta, resultado } from './fixtures/azure-di';

const BASE = `b8-dup-07-${Date.now()}`;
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

const anular = (id: string) => prisma.expenseInvoice.update({ where: { id }, data: { estado: 'ANULADA', anuladaEn: '2026-03-10', numeroProveedorActivo: null } });
const consultar = async (E: string, lecturaId: string): Promise<Record<string, any>> => {
  const r = await request(app(E)).get(`/gastos-extractor/lecturas/${lecturaId}`);
  expect(r.status).toBe(200);
  return r.body.data;
};

describe('B8-DUP-07 (a) · el panel dice lo mismo que el recuadro de la repetida', () => {
  it('posible repetida que se anula después de leer: ni recuadro, ni aviso en el panel, ni «He revisado»', async () => {
    const { E, sup } = await nuevaEmpresa('anulada');
    const f = await grabada(E, sup, { numero: 'F2026/0O12', total: 242 });
    const leida = await leer(E);
    expect(leida.gasto.posibleRepetida).toMatchObject({ facturaId: f.id });
    expect(leida.lectura).toMatchObject({ estado: 'revisar', requiereRevision: true });

    await anular(f.id);
    const data = await consultar(E, leida.lecturaId);

    expect(data.gasto.posibleRepetida).toBeNull();
    expect(data.lectura).toMatchObject({ estado: 'ok', requiereRevision: false, generales: [], avisos: [] });
    expect(data.gasto.errores).toEqual([]);
    // Lo guardado también se pone al día: al confirmar ya no se exige la casilla que la pantalla no enseña.
    expect(await codigos(leida.lecturaId)).toEqual([]);
    const r = await request(app(E)).post('/gastos-extractor/confirmar').send(cuerpo(leida.lecturaId, sup));
    expect(r.status).toBe(201);
  });

  it('duplicada que se anula después de leer: el número deja de estar en rojo', async () => {
    const { E, sup } = await nuevaEmpresa('dup-anulada');
    const f = await grabada(E, sup, { numero: 'F2026/0012', total: 242 });
    const leida = await leer(E);
    expect(leida.gasto.duplicada).toMatchObject({ facturaId: f.id });
    expect(leida.lectura.campos.numero).toMatchObject({ estado: 'error', codigos: ['DUPLICADA'] });

    await anular(f.id);
    const data = await consultar(E, leida.lecturaId);

    expect(data.gasto.duplicada).toBeNull();
    expect(data.gasto.posibleRepetida).toBeNull();
    expect(data.lectura.campos.numero.estado).toBe('ok');
    expect(data.lectura.campos.numero.codigos ?? []).not.toContain('DUPLICADA');
    expect(data.lectura).toMatchObject({ estado: 'ok', requiereRevision: false, generales: [] });
    expect(data.gasto.errores).toEqual([]);
    expect(await codigos(leida.lecturaId)).toEqual([]);
  });

  it('si queda otra igual, el panel cita la misma que el recuadro', async () => {
    const { E, sup } = await nuevaEmpresa('otra');
    const vieja = await grabada(E, sup, { numero: 'VIEJA-1', total: 242, creada: new Date('2026-03-05T10:00:00Z') });
    const reciente = await grabada(E, sup, { numero: 'RECIENTE', total: 242, creada: new Date('2026-03-07T10:00:00Z') });
    const leida = await leer(E);
    expect(leida.gasto.posibleRepetida).toMatchObject({ facturaId: reciente.id, otras: 1 });

    await anular(reciente.id);
    const data = await consultar(E, leida.lecturaId);

    expect(data.gasto.posibleRepetida).toMatchObject({ facturaId: vieja.id, otras: 0 });
    const mensaje = data.gasto.posibleRepetida.mensaje as string;
    expect(mensaje).toContain(vieja.numeroCompleto);
    expect(data.lectura).toMatchObject({ estado: 'revisar', requiereRevision: true, generales: [{ nivel: 'revisar', mensaje }] });
    expect(data.lectura.avisos).toEqual([mensaje]);
    expect(await codigos(leida.lecturaId)).toEqual([expect.objectContaining({ codigo: 'POSIBLE_REPETIDA', nivel: 'revisar', mensaje })]);
  });

  it('la duplicada que deja de serlo pero sigue pareciéndose (se le corrige el número): pasa a posible repetida', async () => {
    const { E, sup } = await nuevaEmpresa('dup-a-posible');
    const f = await grabada(E, sup, { numero: 'F2026/0012', total: 242 });
    const leida = await leer(E);
    expect(leida.lectura.estado).toBe('error');

    await prisma.expenseInvoice.update({ where: { id: f.id }, data: { numeroFacturaProveedor: 'F2026/0013', numeroProveedorActivo: 'F2026/0013' } });
    const data = await consultar(E, leida.lecturaId);

    expect(data.gasto.duplicada).toBeNull();
    expect(data.gasto.posibleRepetida).toMatchObject({ facturaId: f.id });
    expect(data.lectura.campos.numero.estado).toBe('ok');
    expect(data.lectura).toMatchObject({ estado: 'revisar', requiereRevision: true, generales: [{ nivel: 'revisar', mensaje: data.gasto.posibleRepetida.mensaje }] });
  });

  it('sin cambios en lo grabado, la consulta no toca nada', async () => {
    const { E, sup } = await nuevaEmpresa('igual');
    await grabada(E, sup, { numero: 'F2026/0O12', total: 242 });
    const leida = await leer(E);
    const antes = await prisma.lecturaDocumento.findUniqueOrThrow({ where: { id: leida.lecturaId } });

    const data = await consultar(E, leida.lecturaId);

    expect(data.lectura).toEqual(leida.lectura);
    expect(data.gasto).toEqual(leida.gasto);
    const despues = await prisma.lecturaDocumento.findUniqueOrThrow({ where: { id: leida.lecturaId } });
    expect(despues.updatedAt).toEqual(antes.updatedAt);
  });
});
