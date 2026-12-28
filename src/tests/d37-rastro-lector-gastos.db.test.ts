/**
 * D37 (lector de gastos): el rastro del alta de una factura leída
 * (ALTA_FACTURA_GASTO_LECTOR) y la constancia de «no es una rectificativa»
 * (LECTOR_NO_ES_RECTIFICATIVA) se graban DENTRO de la transacción del alta.
 * Antes se escribían después y aparte: la factura quedaba registrada sin rastro.
 *
 *  A) si el rastro no se puede grabar, no queda nada (ni factura, ni asiento,
 *     ni libro de IVA) y la lectura sigue sin registrar;
 *  B) en el caso normal, una sola fila con el detalle de siempre;
 *  C) «no es una rectificativa»: una fila, y si no se puede grabar, tampoco queda la factura.
 *
 * Sobre BD real y sin llamar a Azure ni a Anthropic. Fixture resultado-simple:
 * F2026/0012, 04-03-2026, 242,00 €. Necesita MySQL.
 */
process.env.ANTHROPIC_API_KEY = 'sk-ant-prueba-0123456789abcdefghijklmnopqrstuv';

const crear = jest.fn();
jest.mock('@anthropic-ai/sdk', () => ({
  __esModule: true,
  default: jest.fn().mockImplementation(() => ({ messages: { create: crear } })),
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
import gastosRoutes from '../routes/gastos-extractor.routes';
import * as auditoria from '../services/auditoria.service';
import { _reiniciarPausa } from '../services/lectura/azure-di.client';
import { borrarEmpresas } from './b7-c1-limpieza';
import { aceptado, CLAVE, ENDPOINT, fixtureClaude, NIF_EMISOR, NIF_EMPRESA, respuesta, resultado } from './fixtures/azure-di';

const BASE = `d37-lector-${Date.now()}`;
const PDF = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Page >>\nfactura de prueba');
const empresas: string[] = [];

function app(companyId: string) {
  const a = express();
  a.use(express.json({ limit: '20mb' }));
  a.use((req, _res, next) => {
    req.user = { userId: 'u-d37', email: 'd37@test.local', roles: ['contable'], companies: [companyId], rolesPorEmpresa: { [companyId]: ['contable'] } } as never;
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
  crear.mockReset();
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
afterAll(async () => {
  await borrarEmpresas(empresas);
}, 120_000);

async function nuevaEmpresa(sufijo: string): Promise<{ E: string; sup: string }> {
  const E = `${BASE}-${sufijo}`;
  empresas.push(E);
  await prisma.company.create({ data: { id: E, name: `D37 ${sufijo}`, fsBaseUrl: 'http://localhost:8080', fsApiKeyEnc: 'k' } });
  await prisma.legalConfig.create({ data: { companyId: E, denominacion: 'Comercial Demo SL', nif: NIF_EMPRESA } });
  const sup = (await prisma.supplier.create({ data: { companyId: E, nombreFiscal: 'Imprenta Levante SL', nifCif: NIF_EMISOR } })).id;
  return { E, sup };
}

async function leer(E: string, fixture = 'resultado-simple'): Promise<string> {
  const p = await request(app(E)).post('/gastos-extractor/lecturas').attach('archivo', PDF, 'factura.pdf');
  expect(p.status).toBe(202);
  const id = p.body.data.lecturaId as string;
  await prisma.lecturaDocumento.update({ where: { id }, data: { azureProximaConsulta: new Date(Date.now() - 1000) } });
  colaGet.push(() => resultado(fixture));
  const r = await request(app(E)).get(`/gastos-extractor/lecturas/${id}`);
  expect(r.status).toBe(200);
  expect(r.body.data.estado).toBe('LISTA');
  return id;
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
  revisado: true,
  ...extra,
});

const confirmar = (E: string, c: Record<string, unknown>) => request(app(E)).post('/gastos-extractor/confirmar').send(c);

async function nadaGrabado(E: string, lecturaId: string): Promise<void> {
  expect(await prisma.expenseInvoice.count({ where: { companyId: E } })).toBe(0);
  expect(await prisma.journalEntry.count({ where: { companyId: E } })).toBe(0);
  expect(await prisma.vATBook.count({ where: { companyId: E } })).toBe(0);
  expect(await prisma.auditLog.count({ where: { companyId: E, action: { in: ['ALTA_FACTURA_GASTO_LECTOR', 'LECTOR_NO_ES_RECTIFICATIVA'] } } })).toBe(0);
  expect(await prisma.lecturaDocumento.findUniqueOrThrow({ where: { id: lecturaId } })).toMatchObject({ estado: 'LISTA', expenseInvoiceId: null });
}

describe('D37: el rastro del lector de gastos va en la transacción del alta', () => {
  it('A) si el rastro no se puede grabar, no queda la factura y la lectura sigue sin registrar', async () => {
    const { E, sup } = await nuevaEmpresa('roto');
    const lecturaId = await leer(E);
    const espia = jest.spyOn(auditoria, 'registrarAuditoriaEnTransaccion').mockRejectedValue(new Error('corte al grabar el rastro'));
    const r = await confirmar(E, cuerpo(lecturaId, sup));
    expect(espia).toHaveBeenCalled();
    expect(r.status).toBeGreaterThanOrEqual(500);
    espia.mockRestore();
    await nadaGrabado(E, lecturaId);
  });

  it('B) en el caso normal, una sola fila del alta con el detalle de siempre', async () => {
    const { E, sup } = await nuevaEmpresa('bien');
    const lecturaId = await leer(E);
    const r = await confirmar(E, cuerpo(lecturaId, sup));
    expect(r.status).toBe(201);
    const filas = await prisma.auditLog.findMany({ where: { companyId: E, action: 'ALTA_FACTURA_GASTO_LECTOR' } });
    expect(filas).toHaveLength(1);
    expect(filas[0]).toMatchObject({ userId: 'u-d37', resourceType: 'ExpenseInvoice', resourceId: r.body.data.factura.id });
    expect(filas[0].meta).toEqual({ asientoId: r.body.data.asientoId, proveedorCreado: false });
    expect(await prisma.auditLog.count({ where: { companyId: E, action: 'ALTA_FACTURA_GASTO' } })).toBe(0);
  });

  describe('C) leída como rectificativa y registrada como «no es una rectificativa»', () => {
    it('una fila LECTOR_NO_ES_RECTIFICATIVA con la lectura', async () => {
      const { E, sup } = await nuevaEmpresa('noes');
      crear.mockResolvedValueOnce(fixtureClaude('complemento-rectificativa'));
      const lecturaId = await leer(E, 'resultado-rectificativa');
      const r = await confirmar(E, cuerpo(lecturaId, sup, { numeroFacturaProveedor: 'R-3B', noEsRectificativa: true }));
      expect(r.status).toBe(201);
      const filas = await prisma.auditLog.findMany({ where: { companyId: E, action: 'LECTOR_NO_ES_RECTIFICATIVA' } });
      expect(filas).toHaveLength(1);
      expect(filas[0]).toMatchObject({ userId: 'u-d37', resourceType: 'ExpenseInvoice', resourceId: r.body.data.factura.id });
      expect(filas[0].meta).toEqual({ lecturaId });
    });

    it('si esa constancia no se puede grabar, la factura tampoco queda', async () => {
      const { E, sup } = await nuevaEmpresa('noes-roto');
      crear.mockResolvedValueOnce(fixtureClaude('complemento-rectificativa'));
      const lecturaId = await leer(E, 'resultado-rectificativa');
      const real = auditoria.registrarAuditoriaEnTransaccion;
      const espia = jest.spyOn(auditoria, 'registrarAuditoriaEnTransaccion').mockImplementation(async (tx, log) => {
        if (log.action === 'LECTOR_NO_ES_RECTIFICATIVA') throw new Error('corte al grabar la constancia');
        return real(tx, log);
      });
      const r = await confirmar(E, cuerpo(lecturaId, sup, { numeroFacturaProveedor: 'R-3B', noEsRectificativa: true }));
      expect(espia.mock.calls.map((c) => c[1].action)).toContain('LECTOR_NO_ES_RECTIFICATIVA');
      expect(r.status).toBeGreaterThanOrEqual(500);
      espia.mockRestore();
      await nadaGrabado(E, lecturaId);
    });
  });
});
