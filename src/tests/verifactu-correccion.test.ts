/**
 * F5-03 / F5-08 (bloque 6), sin BD ni AEAT:
 *  - indicadores de la subsanacion y de la anulacion (spec verifactu, 7.1);
 *  - comprobaciones puras de la verificacion: cabeza de la cadena y QR del PDF;
 *  - /cron/verifactu-verificacion (GET y POST): 503 sin CRON_SECRET, 401 si no
 *    casa y el resumen sin ids de empresa si casa: 200 si todo cuadra y 500 si
 *    hay problemas, para que el planificador externo avise (solo mira el codigo);
 *  - rutas de la ficha: registros (ventas:read) y subsanar (config:write).
 */
jest.mock('../services/verifactu/verificacion.service', () => ({
  ...jest.requireActual('../services/verifactu/verificacion.service'),
  verificarCadenas: jest.fn(),
}));

import { describe, it, expect, beforeEach } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import { config } from '../config/env';
import { createApp } from '../app';
import { errorMiddleware } from '../middleware/error.middleware';
import verifactuRoutes from '../routes/verifactu.routes';
import { indicadoresAnulacion, indicadoresSubsanacion } from '../services/verifactu/correccion.service';
import { comprobarCabeza, comprobarQrFacturas, verificarCadenas } from '../services/verifactu/verificacion.service';
import { HttpError } from '../utils/http-errors';

const verificar = verificarCadenas as jest.MockedFunction<typeof verificarCadenas>;

const codigoDe = (fn: () => unknown): string | undefined => {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(HttpError);
    return ((e as HttpError).details as { codigo?: string } | undefined)?.codigo;
  }
  return undefined;
};

describe('indicadoresSubsanacion', () => {
  const alta = (estadoEnvio: string, corregidoPorId: string | null = null) => ({ estadoEnvio, corregidoPorId });

  it('aceptado con errores: Subsanacion=S sin RechazoPrevio', () => {
    expect(indicadoresSubsanacion([alta('ACEPTADO_CON_ERRORES')])).toEqual({ subsanacion: true, rechazoPrevio: null });
  });
  it('rechazado y la AEAT no tiene ningún alta: RechazoPrevio=X', () => {
    expect(indicadoresSubsanacion([alta('RECHAZADO')])).toEqual({ subsanacion: true, rechazoPrevio: 'X' });
    expect(indicadoresSubsanacion([alta('RECHAZADO', 'x'), alta('RECHAZADO')])).toEqual({ subsanacion: true, rechazoPrevio: 'X' });
  });
  it('subsanación rechazada de un alta que la AEAT sí tiene: RechazoPrevio=S', () => {
    expect(indicadoresSubsanacion([alta('ACEPTADO_CON_ERRORES', 'x'), alta('RECHAZADO')])).toEqual({ subsanacion: true, rechazoPrevio: 'S' });
  });
  it('sin alta, aceptado, sin respuesta o ya corregido: 409 con su código', () => {
    expect(codigoDe(() => indicadoresSubsanacion([]))).toBe('VERIFACTU_SIN_REGISTRO');
    expect(codigoDe(() => indicadoresSubsanacion([alta('ACEPTADO')]))).toBe('VERIFACTU_NO_SUBSANABLE');
    for (const e of ['PENDIENTE', 'ENVIANDO', 'ERROR_TEMPORAL', 'BLOQUEADO']) expect(codigoDe(() => indicadoresSubsanacion([alta(e)]))).toBe('VERIFACTU_SIN_RESPUESTA');
    expect(codigoDe(() => indicadoresSubsanacion([alta('RECHAZADO', 'otro')]))).toBe('VERIFACTU_YA_CORREGIDO');
  });
});

describe('indicadoresAnulacion', () => {
  const r = (tipo: string, estadoEnvio: string) => ({ tipo, estadoEnvio });

  it('alta aceptada: anulación normal', () => {
    expect(indicadoresAnulacion([r('ALTA', 'ACEPTADO')])).toEqual({ sinRegistroPrevio: false, rechazoPrevio: null });
    expect(indicadoresAnulacion([r('ALTA', 'ACEPTADO_CON_ERRORES')])).toEqual({ sinRegistroPrevio: false, rechazoPrevio: null });
  });
  it('alta rechazada (la AEAT no la tiene): SinRegistroPrevio=S', () => {
    expect(indicadoresAnulacion([r('ALTA', 'RECHAZADO')])).toEqual({ sinRegistroPrevio: true, rechazoPrevio: null });
  });
  it('anulación anterior rechazada: RechazoPrevio=S', () => {
    expect(indicadoresAnulacion([r('ALTA', 'ACEPTADO'), r('ANULACION', 'RECHAZADO')])).toEqual({ sinRegistroPrevio: false, rechazoPrevio: 'S' });
  });
  it('sin alta, sin respuesta o ya anulada: 409', () => {
    expect(codigoDe(() => indicadoresAnulacion([]))).toBe('VERIFACTU_SIN_REGISTRO');
    expect(codigoDe(() => indicadoresAnulacion([r('ALTA', 'PENDIENTE')]))).toBe('VERIFACTU_SIN_RESPUESTA');
    expect(codigoDe(() => indicadoresAnulacion([r('ALTA', 'ACEPTADO'), r('ANULACION', 'ACEPTADO')]))).toBe('VERIFACTU_FACTURA_ANULADA');
  });
});

describe('comprobaciones de la verificación', () => {
  const reg = (o: Partial<Parameters<typeof comprobarQrFacturas>[0][number]>) => ({
    id: 'r1',
    numeroEnCadena: 1,
    registroAnteriorId: null,
    tipo: 'ALTA',
    idEmisor: 'B12345674',
    numSerie: 'A-2026-1',
    fechaExpedicion: '21-12-2026',
    tipoFactura: 'F1',
    cuotaTotal: '21.00',
    importeTotal: '121.00',
    fechaHoraHuso: '2026-12-21T10:00:00+01:00',
    huellaAnterior: null,
    huella: 'H',
    incomeInvoiceId: 'f1',
    subsanacion: false,
    entorno: 'PRUEBAS',
    ...o,
  });
  const facturas = new Map([['f1', { id: 'f1', numeroCompleto: 'A-2026-1', fechaEmision: '2026-12-21' }]]);

  it('QR coherente: sin problemas, también con una subsanación igual', () => {
    expect(comprobarQrFacturas([reg({}), reg({ id: 'r2', numeroEnCadena: 2, subsanacion: true })], facturas)).toEqual([]);
  });
  it('QR incoherente: número o fecha distintos de la factura, subsanación con otro importe, URL imposible', () => {
    expect(comprobarQrFacturas([reg({ numSerie: 'A-2026-2' })], facturas).join(' ')).toMatch(/número de factura/);
    expect(comprobarQrFacturas([reg({ fechaExpedicion: '22-12-2026' })], facturas).join(' ')).toMatch(/fecha de expedición/);
    expect(comprobarQrFacturas([reg({}), reg({ id: 'r2', numeroEnCadena: 2, subsanacion: true, importeTotal: '122.00' })], facturas).join(' ')).toMatch(/QR del PDF no es coherente/);
    expect(comprobarQrFacturas([reg({ importeTotal: '121' })], facturas).join(' ')).toMatch(/URL de cotejo/);
    expect(comprobarQrFacturas([reg({ incomeInvoiceId: 'otra' })], facturas).join(' ')).toMatch(/no está en la base de datos/);
  });
  it('cabeza de la cadena: cuenta, último registro y huella', () => {
    const rs = [
      { id: 'a', numeroEnCadena: 1, huella: 'HA' },
      { id: 'b', numeroEnCadena: 2, huella: 'HB' },
    ];
    expect(comprobarCabeza({ numRegistros: 2, ultimoRegistroId: 'b', ultimaHuella: 'HB' }, rs)).toEqual([]);
    expect(comprobarCabeza({ numRegistros: 1, ultimoRegistroId: 'a', ultimaHuella: 'HA' }, rs)).toHaveLength(3);
    expect(comprobarCabeza({ numRegistros: 0, ultimoRegistroId: null, ultimaHuella: null }, [])).toEqual([]);
  });
});

describe('/cron/verifactu-verificacion', () => {
  const cfg = config as unknown as { cronSecret?: string };
  beforeEach(() => {
    jest.clearAllMocks();
    verificar.mockResolvedValue({ cadenas: 3, registros: 40, conProblemas: 1, problemas: 2 });
  });

  it.each(['get', 'post'] as const)('%s: 503 sin secreto, 401 si no casa y el resumen si casa', async (metodo) => {
    const antes = cfg.cronSecret;
    const servidor = createApp();
    try {
      cfg.cronSecret = undefined;
      expect((await request(servidor)[metodo]('/cron/verifactu-verificacion')).status).toBe(503);
      cfg.cronSecret = 'secreto-de-prueba-largo';
      expect((await request(servidor)[metodo]('/cron/verifactu-verificacion')).status).toBe(401);
      expect((await request(servidor)[metodo]('/cron/verifactu-verificacion').set('Authorization', 'Bearer secreto-de-prueba-larga')).status).toBe(401);
      expect((await request(servidor)[metodo]('/cron/verifactu-verificacion').set('Authorization', 'secreto-de-prueba-largo')).status).toBe(401);
      expect(verificar).not.toHaveBeenCalled();
      const ok = await request(servidor)[metodo]('/cron/verifactu-verificacion').set('Authorization', 'Bearer secreto-de-prueba-largo');
      expect(ok.status).toBe(500);
      expect(verificar).toHaveBeenCalledTimes(1);
      expect(ok.body.ok).toBe(false);
      expect(ok.body.message).toMatch(/problemas/);
      expect(ok.body.data).toEqual({ cadenas: 3, registros: 40, conProblemas: 1, problemas: 2 });
    } finally {
      cfg.cronSecret = antes;
    }
  });

  it('200 con el resumen cuando todas las cadenas cuadran', async () => {
    const antes = cfg.cronSecret;
    const servidor = createApp();
    verificar.mockResolvedValue({ cadenas: 3, registros: 40, conProblemas: 0, problemas: 0 });
    try {
      cfg.cronSecret = 'secreto-de-prueba-largo';
      const ok = await request(servidor).get('/cron/verifactu-verificacion').set('Authorization', 'Bearer secreto-de-prueba-largo');
      expect(ok.status).toBe(200);
      expect(ok.body).toEqual({ ok: true, data: { cadenas: 3, registros: 40, conProblemas: 0, problemas: 0 } });
    } finally {
      cfg.cronSecret = antes;
    }
  });
});

describe('rutas de la ficha', () => {
  const E = 'empresa-correccion-rutas';
  function app(permisos: string[]) {
    const a = express();
    a.use(express.json());
    a.use((req, _res, next) => {
      req.user = { userId: 'u1', email: 'u@test.local', roles: [], companies: [E], rolesPorEmpresa: { [E]: [] }, permisosPorEmpresa: { [E]: permisos } } as never;
      req.companyId = E;
      next();
    });
    a.use('/verifactu', verifactuRoutes);
    a.use(errorMiddleware);
    return a;
  }

  it('subsanar exige config:write; ver los registros, ventas:read', async () => {
    expect((await request(app(['ventas:read'])).post('/verifactu/facturas/f1/subsanar').send({})).status).toBe(403);
    expect((await request(app([])).get('/verifactu/facturas/f1/registros')).status).toBe(403);
  });
});
