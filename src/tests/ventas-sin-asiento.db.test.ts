/**
 * CAL-02: ventas emitidas sin asiento. La emision no espera al asiento (si la
 * contabilidad falla, la factura queda emitida y el motivo se ve en su ficha),
 * asi que hace falta un control global:
 *  - servicio y ruta GET /income-invoices/control/sin-asiento (panel);
 *  - el cierre del ejercicio BLOQUEA (vista y, dentro de la transaccion, la
 *    venta que entre entre la vista y el cierre): despues ya no se podrian
 *    contabilizar;
 *  - el borrador del 303 sin presentar AVISA (las casillas no cambian).
 *
 * Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterEach, jest } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import { prisma } from '../config/database';
import { errorMiddleware } from '../middleware/error.middleware';
import incomeInvoicesRoutes from '../routes/income-invoices.routes';
import { ventasEmitidasSinAsiento } from '../services/ventasSinAsiento.service';
import { ejecutarCierreEjercicio, previsualizarCierre } from '../services/cierreEjercicio.service';
import { calcularBorrador303, periodoFiscalDe } from '../services/impuestosModulo.service';
import { calcularModelo303 } from '../services/impuestosCalculo.service';
import * as periodos from '../services/periodos.service';
import { incomeInvoicesService, type CrearFacturaIngresoDTO } from '../services/income-invoices.service';
import { AccountingEngineController } from '../controllers/accounting-engine.controller';
import { asegurarPlanContableEmpresa } from '../services/chart-of-accounts.service';
import { ORIGENES_APERTURA, ORIGENES_CIERRE } from '../domain/asientosCierre';
import { controlCif } from '../utils/nif';

const SUF = Date.now();
const E = `sin-asiento-${SUF}`;
const OTRA = `sin-asiento-otra-${SUF}`;
const E3 = `sin-asiento-sust-${SUF}`;
const ENLACE = '/dashboard/facturas';
const ANIO = { desde: '2026-01-01', hasta: '2026-12-31' };

function cif(semilla: number): string {
  const siete = String(2000000 + ((SUF + semilla * 7919) % 7999999)).slice(0, 7);
  return `B${siete}${controlCif(siete).cifra}`;
}

const ids: Record<string, string> = {};
const numerosDe: Record<string, string | null> = {};
const clientes: Record<string, string> = {};
let n = 0;
let nAsiento = 0;

type Asiento = { estado: string; origen?: string };
interface DatosVenta {
  fecha: string;
  base: number;
  iva: number;
  retencion?: number;
  estadoDocumento?: string;
  asientos?: Asiento[];
  companyId?: string;
}

async function asientoDe(companyId: string, invoiceId: string, fecha: string, base: number, iva: number, a: Asiento) {
  nAsiento += 1;
  const tesoreria = a.origen === 'TESORERIA';
  const lineas: Array<[string, number, number]> = tesoreria
    ? [['5720000000', base + iva, 0], ['4300000001', 0, base + iva]]
    : [['4300000001', base + iva, 0], ['7000000000', 0, base], ['4770000000', 0, iva]];
  return prisma.journalEntry.create({
    data: {
      companyId,
      fecha: new Date(`${fecha}T00:00:00Z`),
      numeroAsiento: `SA-${SUF}-${nAsiento}`,
      descripcion: `Asiento ${invoiceId}`,
      origen: a.origen ?? 'FACTURA_INGRESO',
      estado: a.estado,
      invoiceId,
      invoiceType: 'INGRESO',
      lineas: { create: lineas.map(([accountCode, debe, haber]) => ({ accountCode, accountName: accountCode, debe, haber, companyId })) },
    },
  });
}

async function venta(clave: string, d: DatosVenta) {
  n += 1;
  const companyId = d.companyId ?? E;
  const estadoDocumento = d.estadoDocumento ?? 'FINAL';
  const borrador = estadoDocumento === 'BORRADOR';
  const proforma = estadoDocumento === 'PROFORMA';
  const f = await prisma.incomeInvoice.create({
    data: {
      companyId,
      customerId: clientes[companyId],
      serie: proforma ? 'PA' : 'SA',
      numero: borrador ? null : n,
      numeroCompleto: borrador ? null : `${proforma ? 'PA' : 'SA'}-${n}`,
      estadoDocumento,
      estado: borrador ? 'DRAFT' : proforma ? 'PENDIENTE' : 'PENDING',
      fechaEmision: d.fecha,
      fechaVencimiento: d.fecha,
      tipoOperacion: 'NACIONAL',
      baseTotal: d.base,
      ivaTotal: d.iva,
      retencionTotal: d.retencion ?? 0,
      totalFactura: d.base + d.iva - (d.retencion ?? 0),
      lineas: { create: [{ descripcion: 'Venta', cantidad: 1, precioUnitario: d.base, baseLine: d.base, ivaImporte: d.iva, tipoIva: 21 }] },
    },
  });
  ids[clave] = f.id;
  numerosDe[clave] = f.numeroCompleto;
  for (const a of d.asientos ?? []) {
    const as = await asientoDe(companyId, f.id, d.fecha, d.base, d.iva, a);
    ids[`${clave}-asiento`] = as.id;
  }
  return f;
}

function app(companyId: string, permisos?: string[]) {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => {
    req.user = {
      userId: 'u-sin-asiento',
      email: 'contable@test.local',
      roles: ['contable'],
      companies: [companyId],
      rolesPorEmpresa: { [companyId]: ['contable'] },
      ...(permisos ? { permisosPorEmpresa: { [companyId]: permisos } } : {}),
    } as never;
    req.companyId = companyId;
    next();
  });
  a.use('/income-invoices', incomeInvoicesRoutes);
  a.use(errorMiddleware);
  return a;
}

beforeAll(async () => {
  for (const [id, nombre, semilla] of [[E, 'Sin Asiento', 1], [OTRA, 'Sin Asiento Otra', 2]] as const) {
    await prisma.company.create({ data: { id, name: `${nombre} SL`, fsBaseUrl: 'http://localhost:8080', fsApiKeyEnc: 'k' } });
    await prisma.legalConfig.create({ data: { companyId: id, denominacion: `${nombre}, S.L.`, nif: cif(semilla) } });
    clientes[id] = (await prisma.customer.create({ data: { companyId: id, nombreFiscal: 'Cliente Turia, S.L.', nifCif: cif(semilla + 10), pais: 'ES' } })).id;
  }
  await prisma.companyCierreConfig.create({ data: { companyId: E, exigirCuadreBancos: false, toleranciaCuadre: 0.01 } });
  await prisma.fiscalYear.create({ data: { companyId: E, label: '2026', fechaInicio: '2026-01-01', fechaFin: '2026-12-31', estado: 'OPEN' } });
  // 2024 lo llevó la gestoría: sus ventas no se contabilizan en la app.
  await prisma.fiscalYear.create({ data: { companyId: E, label: '2024', fechaInicio: '2024-01-01', fechaFin: '2024-12-31', llevanza: 'EXTERNA' } });

  await venta('V1', { fecha: '2026-03-10', base: 1000, iva: 210, asientos: [{ estado: 'POSTED' }] });
  await venta('V2', { fecha: '2026-05-20', base: 500, iva: 105 });
  await venta('V3', { fecha: '2026-06-01', base: 200, iva: 42, asientos: [{ estado: 'DRAFT' }] });
  await venta('V4', { fecha: '2026-07-01', base: 80, iva: 16.8, estadoDocumento: 'BORRADOR' });
  await venta('V5', { fecha: '2026-08-10', base: 300, iva: 63, asientos: [{ estado: 'POSTED', origen: 'TESORERIA' }] });
  await venta('V6', { fecha: '2025-12-31', base: 100, iva: 21 });
  await venta('V7', { fecha: '2026-09-01', base: 0, iva: 0 });
  await venta('V8', { fecha: '2026-11-03', base: 400, iva: 84, asientos: [{ estado: 'REVERSED' }] });
  await venta('V9', { fecha: '2026-04-01', base: 90, iva: 18.9, estadoDocumento: 'PROFORMA' });
  await venta('V10', { fecha: '2024-06-01', base: 50, iva: 10.5 });
  await venta('OTRA1', { fecha: '2026-05-01', base: 700, iva: 147, companyId: OTRA });
});

afterEach(() => {
  jest.restoreAllMocks();
});

const numeros = (...claves: string[]) => claves.map((c) => numerosDe[c]);

describe('servicio ventasEmitidasSinAsiento', () => {
  it('T1 año 2026: sin asiento, con solo el cobro o con el asiento anulado; ni borradores, ni proformas, ni a cero, ni de otra empresa', async () => {
    const r = await ventasEmitidasSinAsiento(E, ANIO);
    expect(r.total).toBe(3);
    expect(r.importe).toBe(1452);
    expect(r.facturas.map((f) => f.id)).toEqual([ids.V2, ids.V5, ids.V8]);
    expect(r.facturas.map((f) => f.numeroCompleto)).toEqual(numeros('V2', 'V5', 'V8'));
    expect(r.facturas[0]).toEqual({
      id: ids.V2,
      numeroCompleto: numeros('V2')[0],
      fechaEmision: '2026-05-20',
      totalFactura: 605,
      moneda: 'EUR',
      enlace: `/dashboard/facturas/${ids.V2}`,
    });
  });

  it('T2 segundo trimestre: solo V2', async () => {
    const r = await ventasEmitidasSinAsiento(E, { desde: '2026-04-01', hasta: '2026-06-30' });
    expect([r.total, r.importe, r.facturas.map((f) => f.id)]).toEqual([1, 605, [ids.V2]]);
  });

  it('T3 año de la gestoría: ninguna', async () => {
    expect((await ventasEmitidasSinAsiento(E, { desde: '2024-01-01', hasta: '2024-12-31' })).total).toBe(0);
  });

  it('T4 límite: cuenta todas y devuelve solo las primeras', async () => {
    const r = await ventasEmitidasSinAsiento(E, ANIO, prisma, 2);
    expect(r.total).toBe(3);
    expect(r.facturas).toHaveLength(2);
    const solo = await ventasEmitidasSinAsiento(E, ANIO, prisma, 0);
    expect([solo.total, solo.importe, solo.facturas]).toEqual([3, 1452, []]);
  });
});

describe('ruta GET /income-invoices/control/sin-asiento', () => {
  it('T5 con el año, con un rango mal escrito y sin permiso', async () => {
    const ok = await request(app(E)).get('/income-invoices/control/sin-asiento?anio=2026');
    expect(ok.status).toBe(200);
    expect([ok.body.data.total, ok.body.data.importe]).toEqual([3, 1452]);
    const rango = await request(app(E)).get('/income-invoices/control/sin-asiento?desde=2026-04-01&hasta=2026-06-30');
    expect([rango.status, rango.body.data.total]).toEqual([200, 1]);
    expect((await request(app(E)).get('/income-invoices/control/sin-asiento?desde=2026-13-01')).status).toBe(400);
    expect((await request(app(E)).get('/income-invoices/control/sin-asiento?desde=2026-06-30&hasta=2026-04-01')).status).toBe(400);
    expect((await request(app(E, [])).get('/income-invoices/control/sin-asiento?anio=2026')).status).toBe(403);
  });
});

describe('303 sin presentar: avisa sin tocar las casillas', () => {
  it('T10 2T avisa de V2; 1T no; las casillas son las de las facturas', async () => {
    const p2 = periodoFiscalDe({ ejercicio: 2026, periodo: '2T' });
    const { borrador } = await calcularBorrador303(E, p2);
    const aviso = borrador.advertencias.join(' ');
    expect(aviso).toMatch(/1 factura\(s\) de venta del periodo \(SA-\d+\) están en este 303 pero no tienen asiento/);
    const calculado = await calcularModelo303(E, p2);
    // V2 (sin asiento) y V3 (asiento en borrador) cuentan en el IVA devengado.
    expect([borrador.datos.totalBaseDevengada, borrador.datos.totalCuotaDevengada]).toEqual([700, 147]);
    expect([borrador.datos.totalBaseDevengada, borrador.datos.totalCuotaDevengada]).toEqual([calculado.totalBaseDevengada, calculado.totalCuotaDevengada]);
    const p1 = periodoFiscalDe({ ejercicio: 2026, periodo: '1T' });
    expect((await calcularBorrador303(E, p1)).borrador.advertencias.join(' ')).not.toMatch(/sin asiento|no tienen asiento/);
  });
});

describe('cierre del ejercicio', () => {
  it('T6 la vista bloquea y dice cuáles', async () => {
    const v = await previsualizarCierre(E, 2026);
    expect(v.puedeCerrar).toBe(false);
    const motivos = v.motivosBloqueo.join(' ');
    expect(motivos).toMatch(/3 factura\(s\) de venta emitidas en 2026 sin asiento \(SA-\d+, SA-\d+, SA-\d+\)/);
    expect(motivos).toMatch(/en borrador/); // V3
    expect(v.ventasSinAsiento).toEqual({ total: 3, importe: 1452, enlace: ENLACE });
  });

  it('T7 la ejecución se rechaza sin tocar nada', async () => {
    const antes = await prisma.journalEntry.count({ where: { companyId: E } });
    await expect(ejecutarCierreEjercicio(E, 2026)).rejects.toThrow(/sin asiento|en borrador/);
    expect(await prisma.journalEntry.count({ where: { companyId: E } })).toBe(antes);
    expect((await prisma.fiscalYear.findFirstOrThrow({ where: { companyId: E, label: '2026' } })).estado).toBe('OPEN');
    expect((await periodos.listarPeriodos(E, 2026)).every((p) => p.estado === 'abierto')).toBe(true);
  });

  it('T8 contabilizadas y aprobado el borrador, ya no bloquea', async () => {
    await asientoDe(E, ids.V2, '2026-05-20', 500, 105, { estado: 'POSTED' });
    await asientoDe(E, ids.V5, '2026-08-10', 300, 63, { estado: 'POSTED' });
    await asientoDe(E, ids.V8, '2026-11-03', 400, 84, { estado: 'POSTED' });
    await prisma.journalEntry.update({ where: { id: ids['V3-asiento'] }, data: { estado: 'POSTED' } });
    const v = await previsualizarCierre(E, 2026);
    expect(v.motivosBloqueo.join(' ')).not.toMatch(/sin asiento/);
    expect(v.ventasSinAsiento).toEqual({ total: 0, importe: 0, enlace: ENLACE });
    expect(v.puedeCerrar).toBe(true);
  });

  it('T9 una venta emitida entre la vista y el cierre: 409 dentro de la transacción, sin asientos de cierre', async () => {
    const real = periodos.cambiarEstadoPeriodo;
    let creada = false;
    jest.spyOn(periodos, 'cambiarEstadoPeriodo').mockImplementation(async (...args: Parameters<typeof real>) => {
      if (!creada) {
        creada = true;
        await venta('V11', { fecha: '2026-12-15', base: 10, iva: 2.1 });
      }
      return real(...args);
    });
    const err = await ejecutarCierreEjercicio(E, 2026).catch((e: unknown) => e as { statusCode?: number; message?: string });
    expect(creada).toBe(true);
    expect(err).toMatchObject({ statusCode: 409 });
    expect(String((err as { message?: string }).message)).toMatch(/1 factura\(s\) de venta de 2026 sin asiento/);
    expect(String((err as { message?: string }).message)).toMatch(/desbloquea/);
    const deCierre = await prisma.journalEntry.count({ where: { companyId: E, origen: { in: [...ORIGENES_CIERRE, ...ORIGENES_APERTURA] } } });
    expect(deCierre).toBe(0);
    expect((await prisma.fiscalYear.findFirstOrThrow({ where: { companyId: E, label: '2026' } })).estado).toBe('OPEN');
    // Los meses SÍ quedan bloqueados (se bloquean antes de la transacción; C1 de la especificación):
    // por eso el mensaje pide desbloquear el mes antes de contabilizar.
    expect((await periodos.listarPeriodos(E, 2026)).every((p) => p.estado !== 'abierto')).toBe(true);
    expect((await ventasEmitidasSinAsiento(E, ANIO, prisma, 0)).total).toBe(1);
  });
});

describe('sustitución sin diferencia (C3)', () => {
  it('el motor deja asiento (a cero) y la factura sale de la lista', async () => {
    await prisma.company.create({ data: { id: E3, name: 'Sin Asiento Sustitucion SL', fsBaseUrl: 'http://localhost', fsApiKeyEnc: 'k' } });
    await prisma.legalConfig.create({ data: { companyId: E3, denominacion: 'Sin Asiento Sustitucion, S.L.', nif: cif(3) } });
    await asegurarPlanContableEmpresa(E3);
    const cliente = (await prisma.customer.create({ data: { companyId: E3, nombreFiscal: 'Cliente Sustitucion SL', nifCif: cif(13) } })).id;
    const linea = { descripcion: 'Servicio', cantidad: 1, precioUnitario: 100, tipoIva: 21 };
    const original = await incomeInvoicesService.crearIngreso({ companyId: E3, customer: { id: cliente }, fechaEmision: '2026-09-15', lineas: [linea] } as CrearFacturaIngresoDTO);
    const motor = new AccountingEngineController();
    await motor.contabilizarFacturaIngreso(E3, original.id);
    const sust = await incomeInvoicesService.crearIngreso({
      companyId: E3,
      customer: {},
      fechaEmision: '2026-09-20',
      lineas: [linea],
      rectificativa: { ticket: false, forma: 'S', motivo: 'ERROR', explicacion: 'Faltaba el pedido', originales: [{ id: original.id }] },
    } as unknown as CrearFacturaIngresoDTO);
    expect(sust.totalFactura).toBe(121);
    const antes = await ventasEmitidasSinAsiento(E3, ANIO);
    expect(antes.facturas.map((f) => f.id)).toEqual([sust.id]);
    const r = await motor.contabilizarFacturaIngreso(E3, sust.id);
    const as = await prisma.journalEntry.findUniqueOrThrow({ where: { id: r.journalEntryId }, include: { lineas: true } });
    expect(as.invoiceId).toBe(sust.id);
    expect(as.lineas.every((l) => Number(l.debe) === 0 && Number(l.haber) === 0)).toBe(true);
    expect((await ventasEmitidasSinAsiento(E3, ANIO)).total).toBe(0);
  });
});
