/**
 * AUTZB-04 (cierre): lo que cada perfil ve y toca en el OCR y en el panel.
 *
 * - OCR: las estadisticas (/ocr/stats y /analytics/kpis|timeline|distribution)
 *   cuentan solo los tipos que el usuario puede leer (compras -> gasto,
 *   ventas -> ingreso, contabilidad -> los dos), y los POST de reintento y
 *   envio al lector solo tocan los tipos que puede escribir (compras:write ->
 *   gasto, ventas:write -> ingreso).
 * - Panel: Tesoreria no ve el detalle de facturas por proveedor, por cliente ni
 *   las ultimas facturas; cada area ve solo su lado.
 *
 * Perfiles: tesoreria (a medida), compras (a medida), ventas (rol), solo ventas
 * (a medida, sin contabilidad) y admin ('*').
 */
const llamadas = new Map<string, jest.Mock>();
function fn(clave: string): jest.Mock {
  let m = llamadas.get(clave);
  if (!m) {
    m = jest.fn(async (_a?: unknown) => {
      if (clave.endsWith('.count')) return 0;
      if (clave.endsWith('.aggregate')) return { _avg: { processingTimeSeconds: null }, _sum: {} };
      if (clave.endsWith('.findFirst')) return null;
      return [];
    });
    llamadas.set(clave, m);
  }
  return m;
}
jest.mock('../config/database', () => ({
  prisma: new Proxy(
    {},
    {
      get: (_t, modelo: string) =>
        new Proxy({}, { get: (_t2, metodo: string) => fn(`${modelo}.${metodo}`) }),
    },
  ),
}));

import express, { Express } from 'express';
import request from 'supertest';
import ocrSessionsRoutes from '../routes/ocr-sessions.routes';
import ocrAnalyticsRoutes from '../routes/ocr-analytics.routes';
import movementsRoutes from '../routes/movements.routes';
import { errorMiddleware } from '../middleware/error.middleware';
import { permisosDeRoles } from '../services/rbac.service';
import type { AuthUser } from '../types/express';

const EMPRESA = 'emp-autzb04';
const PERFILES: Record<string, string[]> = {
  tesoreria: ['tesoreria:read', 'tesoreria:write'],
  compras: ['compras:read', 'compras:write'],
  ventas: permisosDeRoles(['ventas']),
  soloVentas: ['ventas:read', 'ventas:write'],
  admin: ['*'],
};

function appDe(perfil: keyof typeof PERFILES): Express {
  const a = express();
  a.use(express.json());
  a.use(
    '/companies/:companyId',
    (req, _res, next) => {
      req.user = { userId: 'u1', roles: [], permisosPorEmpresa: { [EMPRESA]: PERFILES[perfil] }, companies: [EMPRESA] } as AuthUser;
      req.companyId = EMPRESA;
      next();
    },
    ocrSessionsRoutes,
    ocrAnalyticsRoutes,
  );
  a.use(
    '/companies/:companyId/movements',
    (req, _res, next) => {
      req.user = { userId: 'u1', roles: [], permisosPorEmpresa: { [EMPRESA]: PERFILES[perfil] }, companies: [EMPRESA] } as AuthUser;
      req.companyId = EMPRESA;
      next();
    },
    movementsRoutes,
  );
  a.use(errorMiddleware);
  return a;
}

type Args = { where: Record<string, unknown> };
const wheres = (clave: string) => (llamadas.get(clave)?.mock.calls ?? []).map((c) => (c[0] as Args).where);
const llamado = (clave: string) => (llamadas.get(clave)?.mock.calls.length ?? 0) > 0;
const URL = `/companies/${EMPRESA}`;

beforeEach(() => llamadas.forEach((m) => m.mockClear()));

describe('AUTZB-04: estadisticas del OCR por perfil', () => {
  const VISIBLES: Array<[keyof typeof PERFILES, string[]]> = [
    ['compras', ['expense']],
    ['soloVentas', ['income']],
    ['ventas', ['expense', 'income']], // el rol Ventas trae contabilidad:read
    ['admin', ['expense', 'income']],
  ];

  it.each(VISIBLES)('%s: /ocr/stats cuenta solo %j', async (perfil, tipos) => {
    await request(appDe(perfil)).get(`${URL}/ocr/stats`).expect(200);
    const ws = [...wheres('oCRSession.count'), ...wheres('oCRSession.aggregate')];
    expect(ws.length).toBeGreaterThan(0);
    for (const w of ws) expect(w.invoiceType).toEqual({ in: tipos });
  });

  it.each(VISIBLES)('%s: /analytics/kpis, timeline y distribution cuentan solo %j', async (perfil, tipos) => {
    for (const ruta of ['kpis', 'timeline', 'distribution']) {
      llamadas.forEach((m) => m.mockClear());
      await request(appDe(perfil)).get(`${URL}/analytics/${ruta}`).expect(200);
      const ws = [...wheres('oCRSession.count'), ...wheres('oCRSession.findMany')];
      expect(ws.length).toBeGreaterThan(0);
      for (const w of ws) expect(w.invoiceType).toEqual({ in: tipos });
    }
  });

  it('tesoreria no lee las estadisticas del OCR (403)', async () => {
    await request(appDe('tesoreria')).get(`${URL}/ocr/stats`).expect(403);
    await request(appDe('tesoreria')).get(`${URL}/analytics/kpis`).expect(403);
    expect(llamado('oCRSession.count')).toBe(false);
  });
});

describe('AUTZB-04: reintento y envio al lector solo sobre los tipos que se pueden escribir', () => {
  const ESCRIBIBLES: Array<[keyof typeof PERFILES, string[]]> = [
    ['compras', ['expense']],
    ['ventas', ['income']], // contabilidad:read no da escritura en compras
    ['soloVentas', ['income']],
    ['admin', ['expense', 'income']],
  ];

  it.each(ESCRIBIBLES)('%s: retry busca la sesion solo entre %j', async (perfil, tipos) => {
    const r = await request(appDe(perfil)).post(`${URL}/ocr/sessions/ses-1/retry`);
    expect(r.status).toBe(404);
    expect(wheres('oCRSession.findFirst')[0]).toMatchObject({ id: 'ses-1', companyId: EMPRESA, invoiceType: { in: tipos } });
    expect(llamado('oCRSession.update')).toBe(false);
  });

  it.each(ESCRIBIBLES)('%s: send-to-reader busca la sesion solo entre %j', async (perfil, tipos) => {
    const r = await request(appDe(perfil)).post(`${URL}/ocr/sessions/ses-1/send-to-reader`).send({ readerType: 'expense' });
    expect(r.status).toBe(404);
    expect(wheres('oCRSession.findFirst')[0]).toMatchObject({ id: 'ses-1', companyId: EMPRESA, invoiceType: { in: tipos } });
  });

  it('con solo ventas:write no se reintenta una sesion de gasto (404, sin update)', async () => {
    fn('oCRSession.findFirst').mockImplementationOnce(async (a?: unknown) => {
      const w = (a as Args).where as { invoiceType: { in: string[] } };
      return w.invoiceType.in.includes('expense') ? { id: 'ses-1', status: 'FAILED', invoiceType: 'expense' } : null;
    });
    await request(appDe('soloVentas')).post(`${URL}/ocr/sessions/ses-1/retry`).expect(404);
    expect(llamado('oCRSession.update')).toBe(false);
  });

  it('tesoreria no reintenta ni envia (403)', async () => {
    await request(appDe('tesoreria')).post(`${URL}/ocr/sessions/ses-1/retry`).expect(403);
    await request(appDe('tesoreria')).post(`${URL}/ocr/sessions/ses-1/send-to-reader`).expect(403);
    expect(llamado('oCRSession.findFirst')).toBe(false);
  });
});

describe('AUTZB-04: el panel segun el perfil', () => {
  it('tesoreria: ultimas facturas, gastos por proveedor e ingresos por cliente vacios, sin leer facturas', async () => {
    const app = appDe('tesoreria');
    for (const ruta of ['ultimas-facturas', 'gastos-por-proveedor', 'ingresos-por-cliente']) {
      const r = await request(app).get(`${URL}/movements/stats/${ruta}`).expect(200);
      expect(r.body.data).toEqual([]);
    }
    expect(llamado('incomeInvoice.findMany')).toBe(false);
    expect(llamado('expenseInvoice.findMany')).toBe(false);
    expect(llamado('expenseInvoice.groupBy')).toBe(false);
  });

  it('tesoreria sigue viendo el resumen del panel (totales)', async () => {
    await request(appDe('tesoreria')).get(`${URL}/movements/stats/summary`).expect(200);
  });

  it('compras: no ve el panel (sin contabilidad ni tesoreria: 403)', async () => {
    await request(appDe('compras')).get(`${URL}/movements/stats/ultimas-facturas`).expect(403);
  });

  it('solo ventas: ingresos por cliente si, y sin tocar las de gasto', async () => {
    await request(appDe('soloVentas')).get(`${URL}/movements/stats/ingresos-por-cliente`).expect(200);
    expect(llamado('expenseInvoice.findMany')).toBe(false);
    expect(llamado('expenseInvoice.groupBy')).toBe(false);
  });

  it.each(['ventas', 'admin'] as const)('%s: ultimas facturas lee las de venta y las de gasto', async (perfil) => {
    await request(appDe(perfil)).get(`${URL}/movements/stats/ultimas-facturas`).expect(200);
    expect(llamado('incomeInvoice.findMany')).toBe(true);
    expect(llamado('expenseInvoice.findMany')).toBe(true);
  });

  it.each(['ventas', 'admin'] as const)('%s: gastos por proveedor agrupa las de gasto', async (perfil) => {
    await request(appDe(perfil)).get(`${URL}/movements/stats/gastos-por-proveedor`).expect(200);
    expect(llamado('expenseInvoice.groupBy')).toBe(true);
  });
});
