// Rutas retiradas (decision del propietario, bloque 5) y rutas que piden sesion.
//
// Se quitan del servidor las rutas que nadie usa (la web no las llama) y las que
// solo respondian 501: ahora dan 404 hasta con un administrador global. El plan
// contable base deja de ser publico y los lectores de facturas siguen pidiendo
// sesion (401 sin token).
jest.mock('../config/database', () => ({
  prisma: {
    user: { findUnique: jest.fn(), findMany: jest.fn(async () => []), count: jest.fn(async () => 0) },
    company: {
      findUnique: jest.fn(async ({ where }: { where: { id: string } }) => ({ id: where.id, name: `Empresa ${where.id}`, fsBaseUrl: '', isActive: true })),
    },
    revokedToken: {
      findUnique: jest.fn(async () => null),
      deleteMany: jest.fn(async () => ({ count: 0 })),
      create: jest.fn(async ({ data }: { data: unknown }) => data),
    },
  },
  connectDatabase: jest.fn(),
  disconnectDatabase: jest.fn(),
}));
jest.mock('../services/auditoria.service', () => ({ registrarAuditoria: jest.fn(), auditarDescarga: jest.fn() }));

import { existsSync, readdirSync, readFileSync, statSync } from 'fs';
import { join } from 'path';
import request from 'supertest';
import { app } from '../app';
import { prisma } from '../config/database';
import { authService, huellaContrasena } from '../services/auth.service';
import incomeReaderRoutes from '../routes/income-reader.routes';
import invoiceExtractorRoutes from '../routes/invoice-extractor.routes';

const findUnique = prisma.user.findUnique as unknown as jest.Mock;
const HASH = 'sal:hash-actual';

beforeEach(() => {
  // Administrador global y administrador de la empresa A: si la ruta existiera, pasaria.
  findUnique.mockImplementation(async () => ({
    id: 'u1',
    email: 'u1@test.local',
    createdAt: new Date('2026-01-01'),
    isActive: true,
    isGlobalAdmin: true,
    passwordHash: HASH,
    memberships: [{ companyId: 'A', role: 'admin', company: { id: 'A', codigo: 'A', name: 'A', isActive: true } }],
  }));
});

const token = () =>
  authService.generateToken({
    userId: 'u1',
    email: 'u1@test.local',
    roles: ['admin'],
    companies: ['A'],
    rolesPorEmpresa: { A: ['admin'] },
    huellaContrasena: huellaContrasena(HASH),
  });

type Metodo = 'get' | 'post' | 'put' | 'delete';

async function respuesta(metodo: Metodo, ruta: string, conSesion = true) {
  let r = request(app)[metodo](ruta);
  if (conSesion) r = r.set('Authorization', `Bearer ${token()}`);
  if (metodo === 'post' || metodo === 'put') r = r.send({});
  return r;
}

const estado = async (metodo: Metodo, ruta: string, conSesion = true): Promise<number> => (await respuesta(metodo, ruta, conSesion)).status;

const RETIRADAS: Array<[Metodo, string]> = [
  // Stubs que solo respondian 501.
  ['post', '/companies/A/accounting/journal-entries/x/recalculate'],
  ['post', '/companies/A/income-invoices/x/send-email'],
  ['post', '/companies/A/income-invoices/x/make-recurring'],
  // API antigua de usuarios: la sustituye /admin/usuarios.
  ['get', '/users'],
  ['get', '/users/u2'],
  ['post', '/users'],
  ['put', '/users/u2'],
  ['delete', '/users/u2'],
  // API heredada /reports: los informes de la web van por /informes-contables.
  ['get', '/companies/A/reports/balance?from=2026-01-01&to=2026-12-31'],
  ['get', '/companies/A/reports/profit-and-loss?from=2026-01-01&to=2026-12-31'],
  ['get', '/companies/A/reports/ledger?accountCode=570&from=2026-01-01&to=2026-12-31'],
  ['get', '/companies/A/reports/analytics/monthly?year=2026'],
  ['get', '/companies/A/reports/analytics/by-customer?from=2026-01-01&to=2026-12-31'],
  ['get', '/companies/A/reports/income'],
  ['get', '/companies/A/reports/expenses'],
  ['get', '/companies/A/reports/result'],
  ['get', '/companies/A/reports/vat'],
  ['get', '/companies/A/reports/retentions'],
  ['get', '/companies/A/reports/treasury'],
  // /tax/vat y /tax/retentions (se queda /tax/export/modelo-303).
  ['get', '/companies/A/tax/vat/books/issued?period=Q1-2026'],
  ['get', '/companies/A/tax/vat/books/received?period=Q1-2026'],
  ['get', '/companies/A/tax/vat/summary?period=Q1-2026'],
  ['get', '/companies/A/tax/retentions/summary?year=2026'],
  // Sugerencias de subcuenta (la web no las pide: el alta asigna la subcuenta).
  ['post', '/companies/A/sugerencias/subcuenta-tercero'],
  ['post', '/companies/A/sugerencias/subcuenta-familia'],
  // Estado del OCR (la web no lo pide; las estadisticas van por /ocr/stats).
  ['get', '/companies/A/ocr/status'],
  // Bandeja OCR de iLovePDF (SOB-04 / SOB-09): retirada entera. La lectura de
  // facturas va por /invoice-extractor, /income-reader y los extractores.
  ['post', '/companies/A/ocr/invoices'],
  ['post', '/companies/A/ocr/cleanup'],
  ['get', '/companies/A/ocr/sessions'],
  ['get', '/companies/A/ocr/sessions/s1'],
  ['get', '/companies/A/ocr/stats'],
  ['post', '/companies/A/ocr/sessions/s1/retry'],
  ['post', '/companies/A/ocr/sessions/s1/send-to-reader'],
  ['get', '/companies/A/analytics/kpis'],
  ['get', '/companies/A/analytics/timeline'],
  ['get', '/companies/A/analytics/distribution'],
  ['get', '/companies/A/analytics/global'],
  // Plantillas de documento en memoria: la web usa /series/plantillas.
  ['get', '/companies/A/plantillas'],
  ['get', '/companies/A/plantillas/tipo/FACTURA/predeterminada'],
  ['get', '/companies/A/plantillas/p1'],
  ['post', '/companies/A/plantillas'],
  ['put', '/companies/A/plantillas/p1'],
  ['delete', '/companies/A/plantillas/p1'],
];

describe('rutas retiradas: 404 aunque entre un administrador', () => {
  it.each(RETIRADAS)('%s %s', async (metodo, ruta) => {
    // El 404 de «ruta no encontrada» (notFoundHandler), no el de un recurso que no existe.
    const r = await respuesta(metodo, ruta);
    expect(`${r.status} ${r.body?.message}`).toBe(`404 Ruta no encontrada: ${metodo.toUpperCase()} ${ruta}`);
  });
});

describe('plan contable base: solo con sesion', () => {
  it.each(['/plan-contable/base/grupos', '/plan-contable/base/subgrupos', '/plan-contable/base/cuentas', '/plan-contable/base/todo'])(
    '%s: 401 sin token y 200 con sesion',
    async (ruta) => {
      expect(await estado('get', ruta, false)).toBe(401);
      expect(await estado('get', ruta)).toBe(200);
    },
  );
});

/** Metodo y ruta de cada endpoint de un Router de Express (los :parametros, como «x»). */
function endpoints(router: unknown): Array<[Metodo, string]> {
  const pila = (router as { stack: Array<{ route?: { path: string; methods: Record<string, boolean> } }> }).stack;
  return pila.flatMap((capa) =>
    capa.route
      ? Object.keys(capa.route.methods).map((m) => [m as Metodo, capa.route!.path.replace(/:\w+/g, 'x')] as [Metodo, string])
      : [],
  );
}

describe('lectores de facturas (/invoice-extractor y /income-reader): se quedan y piden sesion', () => {
  const rutas = [
    ...endpoints(invoiceExtractorRoutes).map(([m, r]) => [m, `/companies/A/invoice-extractor${r}`] as [Metodo, string]),
    ...endpoints(incomeReaderRoutes).map(([m, r]) => [m, `/companies/A/income-reader${r}`] as [Metodo, string]),
  ];

  it('estan todas las rutas que conocemos', () => {
    expect(rutas.length).toBeGreaterThanOrEqual(15);
  });

  it.each(rutas)('%s %s: 401 sin token', async (metodo, ruta) => {
    expect(await estado(metodo, ruta, false)).toBe(401);
  });
});

describe('rutas que se quedan', () => {
  it('GET /tax/export/modelo-303 sigue existiendo (sin periodo: 400, no 404)', async () => {
    expect(await estado('get', '/companies/A/tax/export/modelo-303')).toBe(400);
  });

  it('D21: el resumen en JSON del 303 esta retirado (400), con format=json y sin format', async () => {
    expect(await estado('get', '/companies/A/tax/export/modelo-303?period=Q1-2026&format=json')).toBe(400);
    expect(await estado('get', '/companies/A/tax/export/modelo-303?period=Q1-2026')).toBe(400);
  });
});

/** Ficheros que se quedaron sin uso al retirar sus rutas (relativos a src/). */
const FICHEROS_RETIRADOS = [
  // Solo lo usaban las rutas /reports.
  'services/reports.service.ts',
  // Solo lo usaban las rutas /sugerencias.
  'services/sugerenciasContables.service.ts',
  // Solo los usaban las rutas /plantillas.
  'services/plantillasDocumento.service.ts',
  'domain/plantillas-documento.model.ts',
  // Bandeja OCR de iLovePDF (SOB-04 / SOB-09): rutas, controladores y su pila.
  'routes/ocr.routes.ts',
  'routes/ocr-sessions.routes.ts',
  'routes/ocr-analytics.routes.ts',
  'controllers/ocr.controller.ts',
  'controllers/ocr-sessions.controller.ts',
  'controllers/ocr-analytics.controller.ts',
  'services/ilovepdf.service.ts',
  'services/ocr-persistence.service.ts',
  'config/ilovepdf.config.ts',
  'utils/pdfTextExtractor.ts',
];

/** Todos los .ts de src/, para buscar importaciones. */
function fuentes(dir = join(__dirname, '..')): string[] {
  return readdirSync(dir).flatMap((f) => {
    const ruta = join(dir, f);
    return statSync(ruta).isDirectory() ? fuentes(ruta) : f.endsWith('.ts') ? [ruta] : [];
  });
}

describe('ficheros retirados: no existen y nadie los importa', () => {
  const codigo = fuentes().map((f) => [f, readFileSync(f, 'utf-8')] as const);
  it.each(FICHEROS_RETIRADOS)('%s', (fichero) => {
    expect(existsSync(join(__dirname, '..', fichero))).toBe(false);
    const modulo = fichero.replace(/\.ts$/, '').split('/').pop()!;
    const importan = codigo.filter(([, c]) => new RegExp(`['"][^'"]*/${modulo.replace(/\./g, '\\.')}['"]`).test(c)).map(([f]) => f);
    expect(importan).toEqual([]);
  });
});
