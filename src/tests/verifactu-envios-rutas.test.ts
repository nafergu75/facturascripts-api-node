/**
 * Disparadores y rutas del envio a VERI*FACTU (plan F3, B3), sin BD ni AEAT:
 *  - /cron/verifactu-envio (GET y POST): 503 sin CRON_SECRET, 401 si no casa y
 *    el resumen sin ids de empresa si casa; 503 (con el resumen) si no se ha
 *    podido leer la base, para que el planificador externo avise;
 *  - emitir (crear directa, rectificativa al momento y finalizar) dispara el
 *    envio en segundo plano sin retrasar la respuesta, y solo si la factura
 *    lleva registro; un borrador no dispara nada;
 *  - GET /verifactu/envios (ventas:read) con puedeReintentar segun config:write;
 *  - POST /verifactu/envios/reintentar (config:write): 403, 429 y el disparo.
 *  - segundoPlano pasa la promesa a waitUntil de Vercel y nunca rechaza.
 * El trabajador (enviarPendientes) y los servicios de ventas son simulados.
 */
const mockPrisma = {
  incomeInvoice: { findFirst: jest.fn() },
};
jest.mock('../config/database', () => ({ prisma: mockPrisma }));
jest.mock('../services/verifactu/envio.service', () => ({
  ...jest.requireActual('../services/verifactu/envio.service'),
  enviarPendientes: jest.fn(),
}));
jest.mock('../services/verifactu/estadoEnvios.service', () => ({
  ...jest.requireActual('../services/verifactu/estadoEnvios.service'),
  estadoEnvios: jest.fn(),
  reintentarEnvios: jest.fn(),
}));
jest.mock('../services/income-invoices.service', () => ({
  ...jest.requireActual('../services/income-invoices.service'),
  incomeInvoicesService: { crearIngreso: jest.fn(), finalizar: jest.fn(), crearRectificativa: jest.fn() },
}));
jest.mock('../services/accounting-hooks.service', () => ({ accountingHooksService: { onIncomeInvoiceConfirmed: jest.fn() } }));
jest.mock('../services/archivoFacturas.service', () => ({ archivarVentaSinRomper: jest.fn() }));
jest.mock('../services/auditoria.service', () => ({ registrarAuditoria: jest.fn() }));
jest.mock('../middleware/planAnterior.middleware', () => ({ exigirPlanAnterior: (_req: unknown, _res: unknown, next: () => void) => next() }));

import { describe, it, expect, beforeEach } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import { config } from '../config/env';
import { createApp } from '../app';
import { errorMiddleware } from '../middleware/error.middleware';
import verifactuRoutes from '../routes/verifactu.routes';
import incomeInvoicesRoutes from '../routes/income-invoices.routes';
import { esperarSegundoPlano, segundoPlano } from '../config/segundoPlano';
import { enviarPendientes, type ResumenEnvio } from '../services/verifactu/envio.service';
import { estadoEnvios, reintentarEnvios, type EnviosEntorno } from '../services/verifactu/estadoEnvios.service';
import { incomeInvoicesService } from '../services/income-invoices.service';
import { accountingHooksService } from '../services/accounting-hooks.service';
import { PRESUPUESTO_CRON_MS, PRESUPUESTO_DISPARO_MS } from '../services/verifactu/disparoEnvio';
import { HttpError } from '../utils/http-errors';

const E = 'empresa-envios-rutas';
const enviar = enviarPendientes as jest.MockedFunction<typeof enviarPendientes>;
const estado = estadoEnvios as jest.MockedFunction<typeof estadoEnvios>;
const reintentar = reintentarEnvios as jest.MockedFunction<typeof reintentarEnvios>;
const ventas = incomeInvoicesService as unknown as Record<'crearIngreso' | 'finalizar' | 'crearRectificativa', jest.Mock>;

const RESUMEN: ResumenEnvio = {
  cadenas: 2,
  lotes: 3,
  registros: 7,
  aceptados: 5,
  conErrores: 1,
  rechazados: 1,
  temporales: 0,
  bloqueados: 0,
  omitidas: [
    { companyId: 'empresa-secreta-1', entorno: 'PRUEBAS', motivo: 'SIN_CERTIFICADO' },
    { companyId: 'empresa-secreta-2', entorno: 'PRODUCCION', motivo: 'SIN_CERTIFICADO' },
    { companyId: 'empresa-secreta-3', entorno: 'PRODUCCION', motivo: 'PRODUCCION_BLOQUEADA' },
  ],
};

/** Una promesa que se resuelve a mano: el trabajador «tarda» lo que diga el test. */
function diferido<T>() {
  let resolver!: (v: T) => void;
  const promesa = new Promise<T>((r) => (resolver = r));
  return { promesa, resolver };
}

function app(permisos: string[]) {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => {
    req.user = { userId: 'u1', email: 'u@test.local', roles: [], companies: [E], rolesPorEmpresa: { [E]: [] }, permisosPorEmpresa: { [E]: permisos } } as never;
    req.companyId = E;
    next();
  });
  a.use('/verifactu', verifactuRoutes);
  a.use('/income-invoices', incomeInvoicesRoutes);
  a.use(errorMiddleware);
  return a;
}

beforeEach(async () => {
  await esperarSegundoPlano();
  jest.clearAllMocks();
  enviar.mockResolvedValue(RESUMEN);
  (accountingHooksService.onIncomeInvoiceConfirmed as jest.Mock).mockResolvedValue({ contabilizada: true });
  mockPrisma.incomeInvoice.findFirst.mockResolvedValue({ verifactuEstado: 'PENDIENTE' });
});

describe('/cron/verifactu-envio', () => {
  const cfg = config as unknown as { cronSecret?: string };

  it.each(['get', 'post'] as const)('%s: 503 con el resumen si no se ha podido leer la base', async (metodo) => {
    const antes = cfg.cronSecret;
    const servidor = createApp();
    enviar.mockResolvedValue({ ...RESUMEN, cadenas: 0, lotes: 0, registros: 0, aceptados: 0, conErrores: 0, rechazados: 0, omitidas: [], sinBaseDeDatos: true });
    try {
      cfg.cronSecret = 'secreto-de-prueba-largo';
      const r = await request(servidor)[metodo]('/cron/verifactu-envio').set('Authorization', 'Bearer secreto-de-prueba-largo');
      expect(r.status).toBe(503);
      expect(r.body.ok).toBe(false);
      expect(r.body.message).toMatch(/base de datos/);
      expect(r.body.data).toEqual({ cadenas: 0, lotes: 0, registros: 0, aceptados: 0, conErrores: 0, rechazados: 0, temporales: 0, bloqueados: 0, omitidas: {} });
    } finally {
      cfg.cronSecret = antes;
    }
  });

  it.each(['get', 'post'] as const)('%s: 503 sin secreto, 401 si no casa y el resumen sin ids de empresa si casa', async (metodo) => {
    const antes = cfg.cronSecret;
    const servidor = createApp();
    try {
      cfg.cronSecret = undefined;
      expect((await request(servidor)[metodo]('/cron/verifactu-envio')).status).toBe(503);
      cfg.cronSecret = 'secreto-de-prueba-largo';
      expect((await request(servidor)[metodo]('/cron/verifactu-envio')).status).toBe(401);
      expect((await request(servidor)[metodo]('/cron/verifactu-envio').set('Authorization', 'Bearer otro-secreto-cualquiera')).status).toBe(401);
      expect(enviar).not.toHaveBeenCalled();

      const ok = await request(servidor)[metodo]('/cron/verifactu-envio').set('Authorization', 'Bearer secreto-de-prueba-largo');
      expect(ok.status).toBe(200);
      expect(enviar).toHaveBeenCalledTimes(1);
      expect(enviar).toHaveBeenCalledWith({ presupuestoMs: PRESUPUESTO_CRON_MS });
      expect(ok.body.data).toEqual({
        cadenas: 2,
        lotes: 3,
        registros: 7,
        aceptados: 5,
        conErrores: 1,
        rechazados: 1,
        temporales: 0,
        bloqueados: 0,
        omitidas: { SIN_CERTIFICADO: 2, PRODUCCION_BLOQUEADA: 1 },
      });
      expect(JSON.stringify(ok.body)).not.toMatch(/empresa-secreta/);
    } finally {
      cfg.cronSecret = antes;
    }
  });

  it('cabe en los 30 s de un planificador gratuito', () => {
    expect(PRESUPUESTO_CRON_MS).toBeLessThanOrEqual(25_000);
  });
});

describe('disparo tras emitir', () => {
  const FINAL = { id: 'f1', companyId: E, estadoDocumento: 'FINAL', numeroCompleto: 'F-1', totalFactura: 121, moneda: 'EUR', totalFacturaDoc: 121, tipoCambio: 1, fuenteTipoCambio: 'EUR' };

  const caminos: Array<[string, 'crearIngreso' | 'finalizar' | 'crearRectificativa', (a: express.Express) => request.Test]> = [
    ['crear directa', 'crearIngreso', (a) => request(a).post('/income-invoices').send({ customer: { id: 'c1' } })],
    ['finalizar', 'finalizar', (a) => request(a).post('/income-invoices/f1/finalizar').send({})],
    ['rectificativa emitida al momento', 'crearRectificativa', (a) => request(a).post('/income-invoices/f0/credit-note').send({ motivo: 'x' })],
  ];

  it.each(caminos)('%s: responde sin esperar al envío y lo lanza con la empresa', async (_nombre, metodo, peticion) => {
    ventas[metodo].mockResolvedValue(FINAL);
    const trabajo = diferido<ResumenEnvio>();
    enviar.mockReturnValue(trabajo.promesa);

    const r = await peticion(app(['ventas:read', 'ventas:write']));
    expect([200, 201]).toContain(r.status);
    expect(r.body.data.invoice.id).toBe('f1');

    // La respuesta ya ha salido y el envio sigue en marcha (no ha terminado).
    await new Promise((ok) => setImmediate(ok));
    await new Promise((ok) => setImmediate(ok));
    expect(mockPrisma.incomeInvoice.findFirst).toHaveBeenCalledWith({ where: { id: 'f1', companyId: E }, select: { verifactuEstado: true } });
    expect(enviar).toHaveBeenCalledWith({ companyId: E, presupuestoMs: PRESUPUESTO_DISPARO_MS });
    trabajo.resolver(RESUMEN);
    await esperarSegundoPlano();
  });

  it('una factura sin registro (verifactuEstado null) no lanza el envío', async () => {
    ventas.finalizar.mockResolvedValue(FINAL);
    mockPrisma.incomeInvoice.findFirst.mockResolvedValue({ verifactuEstado: null });
    expect((await request(app(['ventas:write'])).post('/income-invoices/f1/finalizar').send({})).status).toBe(200);
    await esperarSegundoPlano();
    expect(mockPrisma.incomeInvoice.findFirst).toHaveBeenCalledTimes(1);
    expect(enviar).not.toHaveBeenCalled();
  });

  it('un borrador no dispara nada', async () => {
    ventas.crearIngreso.mockResolvedValue({ ...FINAL, estadoDocumento: 'BORRADOR', numeroCompleto: null });
    expect((await request(app(['ventas:write'])).post('/income-invoices').send({ borrador: true })).status).toBe(201);
    await esperarSegundoPlano();
    expect(mockPrisma.incomeInvoice.findFirst).not.toHaveBeenCalled();
    expect(enviar).not.toHaveBeenCalled();
  });

  it('si el envío falla, la emisión no se entera', async () => {
    ventas.finalizar.mockResolvedValue(FINAL);
    enviar.mockRejectedValue(new Error('se cayó'));
    const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect((await request(app(['ventas:write'])).post('/income-invoices/f1/finalizar').send({})).status).toBe(200);
      await esperarSegundoPlano();
      expect(enviar).toHaveBeenCalledTimes(1);
      expect(error.mock.calls.some((c) => String(c[0]).includes('[segundo plano]'))).toBe(true);
    } finally {
      error.mockRestore();
    }
  });
});

describe('GET /verifactu/envios', () => {
  const DATOS = { entornos: [], puedeReintentar: false };

  it('sin ventas:read: 403', async () => {
    expect((await request(app(['compras:read'])).get('/verifactu/envios')).status).toBe(403);
    expect(estado).not.toHaveBeenCalled();
  });

  it('con ventas:read: el estado, sin poder reintentar', async () => {
    estado.mockResolvedValue(DATOS);
    const r = await request(app(['ventas:read'])).get('/verifactu/envios');
    expect(r.status).toBe(200);
    expect(r.body.data).toEqual(DATOS);
    expect(estado).toHaveBeenCalledWith(E, false);
  });

  it('con config:write: puede reintentar', async () => {
    estado.mockResolvedValue({ ...DATOS, puedeReintentar: true });
    expect((await request(app(['ventas:read', 'config:write'])).get('/verifactu/envios')).status).toBe(200);
    expect(estado).toHaveBeenCalledWith(E, true);
    await esperarSegundoPlano();
    expect(enviar).not.toHaveBeenCalled();
  });

  const entorno = (o: Partial<EnviosEntorno>): EnviosEntorno => ({
    entorno: 'PRUEBAS',
    pendientes: 0,
    desde: null,
    incidenciaDesde: null,
    bloqueados: 0,
    rechazados: 0,
    conErrores: 0,
    motivoParado: null,
    codigoBloqueo: null,
    ultimoEnvioEn: null,
    ...o,
  });

  it('con registros esperando y nada que los pare: lanza el envío de la empresa en segundo plano', async () => {
    estado.mockResolvedValue({ entornos: [entorno({ pendientes: 3, desde: '2027-01-04T09:00:00.000Z', incidenciaDesde: '2027-01-04T09:00:00.000Z' })], puedeReintentar: false });
    expect((await request(app(['ventas:read'])).get('/verifactu/envios')).status).toBe(200);
    await esperarSegundoPlano();
    expect(enviar).toHaveBeenCalledWith({ companyId: E, presupuestoMs: PRESUPUESTO_DISPARO_MS });
  });

  it('parado (bloqueado, sin certificado, candado de producción) o sin pendientes: no lanza nada', async () => {
    estado.mockResolvedValue({
      entornos: [
        entorno({ pendientes: 2, bloqueados: 1, motivoParado: 'BLOQUEADO' }),
        entorno({ entorno: 'PRODUCCION', pendientes: 4, motivoParado: 'PRODUCCION_BLOQUEADA' }),
        entorno({ entorno: 'PRUEBAS', rechazados: 1 }),
      ],
      puedeReintentar: false,
    });
    expect((await request(app(['ventas:read'])).get('/verifactu/envios')).status).toBe(200);
    await esperarSegundoPlano();
    expect(enviar).not.toHaveBeenCalled();
  });
});

describe('POST /verifactu/envios/reintentar', () => {
  it('sin config:write: 403 y no se toca nada', async () => {
    expect((await request(app(['ventas:read', 'ventas:write'])).post('/verifactu/envios/reintentar')).status).toBe(403);
    expect(reintentar).not.toHaveBeenCalled();
    await esperarSegundoPlano();
    expect(enviar).not.toHaveBeenCalled();
  });

  it('con config:write: reactiva y lanza el envío de la empresa en segundo plano', async () => {
    reintentar.mockResolvedValue({ reactivados: 4 });
    const r = await request(app(['config:write'])).post('/verifactu/envios/reintentar');
    expect(r.status).toBe(200);
    expect(r.body.data).toEqual({ reactivados: 4 });
    expect(reintentar).toHaveBeenCalledWith(E, 'u1');
    await esperarSegundoPlano();
    expect(enviar).toHaveBeenCalledWith({ companyId: E, presupuestoMs: PRESUPUESTO_DISPARO_MS });
  });

  it('dentro del minuto: 429 con los segundos y sin envío', async () => {
    reintentar.mockRejectedValue(new HttpError(429, 'Acabas de reintentar el envío. Espera 42 segundos antes de volver a intentarlo.', { esperarSegundos: 42 }));
    const r = await request(app(['config:write'])).post('/verifactu/envios/reintentar');
    expect(r.status).toBe(429);
    expect(r.body.message).toMatch(/Espera 42 segundos/);
    await esperarSegundoPlano();
    expect(enviar).not.toHaveBeenCalled();
  });
});

describe('segundoPlano', () => {
  const CLAVE = Symbol.for('@vercel/request-context');
  const global = globalThis as Record<symbol, unknown>;

  it('en Vercel pasa a waitUntil una promesa que no rechaza aunque la tarea falle', async () => {
    const waitUntil = jest.fn();
    global[CLAVE] = { get: () => ({ waitUntil }) };
    const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      segundoPlano('prueba', async () => {
        throw new Error('fallo');
      });
      expect(waitUntil).toHaveBeenCalledTimes(1);
      await expect(waitUntil.mock.calls[0][0]).resolves.toBeUndefined();
    } finally {
      delete global[CLAVE];
      error.mockRestore();
    }
  });

  it('sin contexto de Vercel la tarea sigue sola, después de volver', async () => {
    const hecho: string[] = [];
    segundoPlano('prueba', async () => {
      hecho.push('tarea');
    });
    hecho.push('vuelta');
    await esperarSegundoPlano();
    expect(hecho).toEqual(['vuelta', 'tarea']);
  });

  it('un contexto raro no rompe nada', async () => {
    global[CLAVE] = {
      get: () => {
        throw new Error('raro');
      },
    };
    try {
      const tarea = jest.fn(async () => undefined);
      expect(() => segundoPlano('prueba', tarea)).not.toThrow();
      await esperarSegundoPlano();
      expect(tarea).toHaveBeenCalledTimes(1);
    } finally {
      delete global[CLAVE];
    }
  });
});
