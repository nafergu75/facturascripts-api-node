/**
 * Importes de la ficha del cliente: GET /clientes/:id/cobros. La ficha los
 * sumaba en la pantalla mirando solo si la factura estaba PAID, y salian mal:
 * un cobro parcial contaba como nada cobrado, una factura sustituida se sumaba
 * con la que la sustituye y un abono dejaba pendiente lo que ya no se debe.
 * Ahora salen del mismo calculo que el panel y la cartera (cobrosDeVentas).
 *
 * Necesita MySQL (en GitHub Actions lo levanta el workflow de tests).
 */
import { describe, it, expect, beforeAll } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import { prisma } from '../config/database';
import { incomeInvoicesService } from '../services/income-invoices.service';
import { anularCobroFactura, registrarCobroFactura } from '../services/cobrosPagos.service';
import { pendientesSegunFacturas } from '../services/informesContables.service';
import { liquidarPartida } from '../services/arranque/partidas.service';
import { facturasPorCobrar } from '../services/cobrosClientes.service';
import { ultimasFacturasPanel } from '../services/panel.service';
import { hoyEspana } from '../utils/fechas';
import clientesRoutes from '../routes/clientes.routes';
import { errorMiddleware } from '../middleware/error.middleware';

const EMPRESA = `ficha-cobros-${Date.now()}`;
const OTRA = `${EMPRESA}-b`;
const ids: Record<string, string> = {};
let cliente: string;
let vecino: string;
let ajeno: string;

const linea = (precioUnitario: number, cantidad = 1) => ({ descripcion: 'Servicio', cantidad, precioUnitario, tipoIva: 21 });
const emitir = async (customerId: string, base: number, fechaEmision: string, fechaVencimiento = '2099-12-31') =>
  (await incomeInvoicesService.crearIngreso({ companyId: EMPRESA, customer: { id: customerId }, fechaEmision, fechaVencimiento, lineas: [linea(base)] })).id;
const cobrar = (id: string, fecha: string, importe?: number) => registrarCobroFactura(EMPRESA, 'INGRESO', id, { fecha, caja: true, ...(importe !== undefined ? { importe } : {}) });

function app(roles: string[] = ['ventas'], companyId = EMPRESA) {
  const a = express();
  a.use((req, _res, next) => {
    req.user = { userId: 'u-ficha', email: 'ficha@test.es', roles } as never;
    req.companyId = companyId;
    next();
  });
  a.use('/companies/:companyId/clientes', clientesRoutes);
  a.use(errorMiddleware);
  return a;
}
const pedir = (consulta = '', id = cliente, roles?: string[]) => request(app(roles)).get(`/companies/${EMPRESA}/clientes/${id}/cobros${consulta}`);

beforeAll(async () => {
  for (const [id, nif] of [[EMPRESA, 'B40000002'], [OTRA, 'B50000009']]) {
    await prisma.company.create({ data: { id, name: 'Ficha Cobros SL', fsBaseUrl: 'http://localhost:8080', fsApiKeyEnc: 'k' } });
    await prisma.legalConfig.create({ data: { companyId: id, denominacion: 'Ficha Cobros SL', nif } });
  }
  cliente = (await prisma.customer.create({ data: { companyId: EMPRESA, nombreFiscal: 'Cliente Ficha SL', nifCif: 'B50000009' } })).id;
  vecino = (await prisma.customer.create({ data: { companyId: EMPRESA, nombreFiscal: 'Otro Cliente SL', nifCif: 'B40000002' } })).id;
  ajeno = (await prisma.customer.create({ data: { companyId: OTRA, nombreFiscal: 'Cliente Ajeno SL', nifCif: 'B40000002' } })).id;

  ids.vieja = await emitir(cliente, 100, '2025-11-20', '2025-12-20'); // 121, vencida
  ids.parcial = await emitir(cliente, 1000, '2026-01-10'); // 1210, con 900 cobrados
  await cobrar(ids.parcial, '2026-01-20', 900);
  ids.sustituida = await emitir(cliente, 1000, '2026-02-01'); // 1210, con 500 cobrados
  await cobrar(ids.sustituida, '2026-02-02', 500);
  ids.sustituta = (
    await incomeInvoicesService.crearRectificativa(EMPRESA, ids.sustituida, { motivo: 'Precio mal', tipoRectificativa: 'S', lineas: [linea(800)] })
  ).id; // 968
  ids.conAbono = await emitir(cliente, 1000, '2026-03-01'); // 1210
  ids.abono = (await incomeInvoicesService.crearRectificativa(EMPRESA, ids.conAbono, { motivo: 'Descuento acordado', lineas: [linea(100, -1)] })).id; // -121
  ids.cobrada = await emitir(cliente, 200, '2026-04-01'); // 242
  await cobrar(ids.cobrada, '2026-04-02');
  ids.aMano = await emitir(cliente, 10, '2026-05-01'); // 12,10, cobrada antes de existir los cobros
  await prisma.incomeInvoice.update({ where: { id: ids.aMano }, data: { estado: 'PAID' } });
  ids.vecina = await emitir(vecino, 5000, '2026-06-01');
  await incomeInvoicesService.crearIngreso({ companyId: EMPRESA, customer: { id: cliente }, fechaEmision: '2026-07-01', lineas: [linea(9000)], borrador: true });
  await incomeInvoicesService.crearIngreso({ companyId: EMPRESA, customer: { id: cliente }, fechaEmision: '2026-07-01', lineas: [linea(7000)], proforma: true });
});

const nuevoCliente = async (nif: string) => (await prisma.customer.create({ data: { companyId: EMPRESA, nombreFiscal: `Cliente ${nif}`, nifCif: nif } })).id;
const fichaDe = async (id: string) => (await pedir('', id)).body.data;
const cargaDe2025 = async () =>
  (await prisma.cargaArranque.findFirst({ where: { companyId: EMPRESA } })) ??
  (await prisma.cargaArranque.create({ data: { companyId: EMPRESA, ejercicio: 2026, version: 1, tipo: 'PROVISIONAL', estado: 'CONFIRMADA', ficheros: [], createdBy: 'test' } }));
const partidaDe = async (customerId: string, importePendiente: number, incomeInvoiceId?: string) =>
  prisma.partidaPendiente.create({
    data: { companyId: EMPRESA, cargaId: (await cargaDe2025()).id, tipo: 'COBRO', subcuenta: '4300000001', customerId, numeroDocumento: `F-${customerId.slice(-6)}`, fechaDocumento: '2025-11-20', importePendiente, incomeInvoiceId },
  });

describe('casos en que lo cobrado se contaba mal', () => {
  it('una factura ya cobrada y sustituida: lo cobrado cuenta una vez', async () => {
    const c = await nuevoCliente('B10000016');
    const o = await emitir(c, 1000, '2026-06-02'); // 1210
    await cobrar(o, '2026-06-03');
    const s1 = (await incomeInvoicesService.crearRectificativa(EMPRESA, o, { motivo: 'Precio mal', tipoRectificativa: 'S', lineas: [linea(800)] })).id; // 968, nace cobrada
    const d = await fichaDe(c);
    expect(d.facturas.find((f: { id: string }) => f.id === s1)).toMatchObject({ total: 968, cobrado: 1210, pendiente: 0, estado: 'Cobrada' });
    expect(d.totales).toEqual({ facturado: 968, cobrado: 1210, pendiente: 0 });
    expect(d.aFavor).toBe(242);
  });

  it('devolver un abono y anular la devolución deja otra vez el importe a favor del cliente', async () => {
    const c = await nuevoCliente('B10000024');
    const f = await emitir(c, 1000, '2026-06-02'); // 1210
    await cobrar(f, '2026-06-03', 1200);
    const abono = (await incomeInvoicesService.crearRectificativa(EMPRESA, f, { motivo: 'Descuento', lineas: [linea(100, -1)] })).id; // -121: 10 rebajan la factura y 111 quedan a favor
    const antes = await fichaDe(c);
    expect(antes).toMatchObject({ totales: { facturado: 1089, cobrado: 1200, pendiente: 0 }, aFavor: 111 });
    const { cobro } = await cobrar(abono, hoyEspana(), 111);
    expect(await fichaDe(c)).toMatchObject({ totales: { facturado: 1089, cobrado: 1089, pendiente: 0 }, aFavor: 0 });
    await anularCobroFactura(EMPRESA, 'INGRESO', abono, cobro.id);
    expect(await fichaDe(c)).toMatchObject({ totales: antes.totales, aFavor: 111 });
  });

  it('un abono que rebaja un pendiente traído de la gestoría no es dinero a favor del cliente', async () => {
    const c = await nuevoCliente('B10000032');
    await prisma.ajustesFiscales.upsert({ where: { companyId: EMPRESA }, create: { companyId: EMPRESA, inicioEnApp: '2026-01-01' }, update: {} });
    const p = await partidaDe(c, 100);
    await incomeInvoicesService.crearIngreso({
      companyId: EMPRESA,
      customer: { id: c },
      lineas: [linea(100, -1)],
      rectificativa: { ticket: false, forma: 'I', motivo: 'DEVOLUCION', explicacion: 'Devolución', originales: [{ partidaId: p.id }] },
    } as never); // -121: 100 rebajan la partida
    expect((await fichaDe(c)).aFavor).toBe(21);
  });

  it('una factura que la gestoría trajo como pendiente y se cobra allí sale cobrada', async () => {
    const c = await nuevoCliente('B10000040');
    const f = await emitir(c, 1000, '2026-06-02'); // 1210, y la gestoría ya tenía 210 cobrados
    const p = await partidaDe(c, 1000, f);
    expect((await fichaDe(c)).totales).toEqual({ facturado: 1210, cobrado: 210, pendiente: 1000 });
    await liquidarPartida(EMPRESA, p.id, { caja: true }, 'u');
    const d = await fichaDe(c);
    expect(d.totales).toEqual({ facturado: 1210, cobrado: 1210, pendiente: 0 });
    expect(d.facturas[0].estado).toBe('Cobrada');
    expect((await facturasPorCobrar(EMPRESA)).facturas.some((x) => x.id === f)).toBe(false);
  });
});

describe('facturas de la app que la gestoría trajo como pendientes (partidas)', () => {
  it('un cobro parcial apuntado antes en la app no se cuenta dos veces', async () => {
    const c = await nuevoCliente('B10000073');
    const f = await emitir(c, 1000, '2026-06-02'); // 1210
    await cobrar(f, '2026-06-03', 1000);
    await partidaDe(c, 210, f);
    expect(await fichaDe(c)).toMatchObject({ totales: { facturado: 1210, cobrado: 1000, pendiente: 210 }, aFavor: 0 });
  });

  it('un abono que ya venía descontado en lo pendiente no resta dos veces', async () => {
    const c = await nuevoCliente('B10000081');
    const f = await emitir(c, 1000, '2026-06-02');
    await incomeInvoicesService.crearRectificativa(EMPRESA, f, { motivo: 'Descuento', lineas: [linea(100, -1)] }); // -121
    await partidaDe(c, 1089, f);
    expect(await fichaDe(c)).toMatchObject({ totales: { facturado: 1089, cobrado: 0, pendiente: 1089 }, aFavor: 0 });
  });

  it('cobrada en su partida y rebajada después: el abono queda a favor del cliente, y al devolverlo en la suya, no', async () => {
    const c = await nuevoCliente('B10000099');
    const f = await emitir(c, 1000, '2026-06-02');
    const p = await partidaDe(c, 1210, f);
    await liquidarPartida(EMPRESA, p.id, { caja: true }, 'u');
    const abono = (await incomeInvoicesService.crearRectificativa(EMPRESA, f, { motivo: 'Descuento', lineas: [linea(100, -1)] })).id;
    expect(await fichaDe(c)).toMatchObject({ totales: { facturado: 1089, cobrado: 1210, pendiente: 0 }, aFavor: 121 });
    const pa = await prisma.partidaPendiente.create({
      data: { companyId: EMPRESA, cargaId: p.cargaId, tipo: 'COBRO', subcuenta: '4300000001', customerId: c, numeroDocumento: 'R-devuelto', fechaDocumento: '2025-11-20', importePendiente: -121, incomeInvoiceId: abono },
    });
    await liquidarPartida(EMPRESA, pa.id, { caja: true }, 'u');
    expect(await fichaDe(c)).toMatchObject({ totales: { facturado: 1089, cobrado: 1089, pendiente: 0 }, aFavor: 0 });
  });

  it('una factura en dos partidas (dos subcuentas): cuenta lo que queda en las dos', async () => {
    const c = await nuevoCliente('B10000123');
    const f = await emitir(c, 1000, '2026-06-02'); // 1210 = 610 + 600
    const p = await partidaDe(c, 610, f);
    const q = await prisma.partidaPendiente.create({
      data: { companyId: EMPRESA, cargaId: p.cargaId, tipo: 'COBRO', subcuenta: '4360000001', customerId: c, numeroDocumento: p.numeroDocumento, fechaDocumento: '2025-11-20', importePendiente: 600, incomeInvoiceId: f },
    });
    expect((await fichaDe(c)).totales).toEqual({ facturado: 1210, cobrado: 0, pendiente: 1210 });
    await liquidarPartida(EMPRESA, q.id, { caja: true }, 'u');
    expect((await fichaDe(c)).totales).toEqual({ facturado: 1210, cobrado: 600, pendiente: 610 });
  });

  it('lo pendiente en otra moneda no se resta de un total en euros', async () => {
    const c = await nuevoCliente('B10000107');
    const f = await emitir(c, 1000, '2026-06-02');
    const p = await partidaDe(c, 1000, f);
    await prisma.partidaPendiente.update({ where: { id: p.id }, data: { moneda: 'GBP' } });
    expect((await fichaDe(c)).totales).toEqual({ facturado: 1210, cobrado: 0, pendiente: 1210 });
  });
});

it('con el cobro a fecha futura, el abono rebaja hoy la factura y no queda a favor', async () => {
  const c = await nuevoCliente('B10000115');
  const f = await emitir(c, 1000, '2026-06-02');
  const { cobro } = await cobrar(f, '2026-06-03');
  await prisma.invoicePayment.update({ where: { id: cobro.id }, data: { fecha: '2099-01-01' } });
  await incomeInvoicesService.crearRectificativa(EMPRESA, f, { motivo: 'Descuento', lineas: [linea(100, -1)] });
  expect(await fichaDe(c)).toMatchObject({ totales: { facturado: 1089, cobrado: 0, pendiente: 1089 }, aFavor: 0 });
});

describe('«Según facturas, pendiente de cobro» (mayor de clientes): casa con el saldo contable', () => {
  const segunFacturas = async (id: string, hasta = hoyEspana()) =>
    Math.round((await pendientesSegunFacturas(EMPRESA, 'clientes', hasta)).filter((f) => f.terceroId === id).reduce((t, f) => t + f.importePendiente * 100, 0)) / 100;

  it('una sustituida y su sustituta cuentan una vez, con lo cobrado a la original', async () => {
    const c = await nuevoCliente('B10000057');
    const f = await emitir(c, 1000, '2026-06-02'); // 1210
    await cobrar(f, '2026-06-03', 500);
    expect(await segunFacturas(c)).toBe(710);
    await incomeInvoicesService.crearRectificativa(EMPRESA, f, { motivo: 'Precio mal', tipoRectificativa: 'S', lineas: [linea(800)] }); // 968
    expect(await segunFacturas(c)).toBe(468);
    // Antes de emitir la sustituta, lo que se debía de la original.
    expect(await segunFacturas(c, '2026-06-30')).toBe(710);
  });

  it('a una fecha pasada, lo que se cobró después aún estaba pendiente', async () => {
    const c = await nuevoCliente('B10000131');
    const f = await emitir(c, 1000, '2026-06-02'); // 1210
    await cobrar(f, '2026-06-20');
    expect(await segunFacturas(c, '2026-06-10')).toBe(1210);
    expect(await segunFacturas(c)).toBe(0);
  });

  it('si la original ya estaba cobrada, sale lo que se le debe al cliente', async () => {
    const c = await nuevoCliente('B10000065');
    const f = await emitir(c, 1000, '2026-06-02');
    await cobrar(f, '2026-06-03');
    await incomeInvoicesService.crearRectificativa(EMPRESA, f, { motivo: 'Precio mal', tipoRectificativa: 'S', lineas: [linea(800)] });
    expect(await segunFacturas(c)).toBe(-242);
  });
});

describe('GET /clientes/:id/cobros', () => {
  it('cada factura, con lo cobrado, lo pendiente y su estado', async () => {
    const r = await pedir();
    expect(r.status).toBe(200);
    const de = (k: string) => r.body.data.facturas.find((f: { id: string }) => f.id === ids[k]);
    expect(de('parcial')).toMatchObject({ total: 1210, base: 1000, cobrado: 900, pendiente: 310, estado: 'Cobrada en parte' });
    expect(de('sustituida')).toMatchObject({ total: 1210, cobrado: 0, pendiente: 0, estado: 'Sustituida' });
    expect(de('sustituta')).toMatchObject({ total: 968, cobrado: 500, pendiente: 468, estado: 'Cobrada en parte' });
    expect(de('conAbono')).toMatchObject({ total: 1210, cobrado: 0, pendiente: 1089, estado: 'Pendiente de cobro' });
    expect(de('abono')).toMatchObject({ total: -121, cobrado: 0, pendiente: 0, estado: 'Rectificativa' });
    expect(de('cobrada')).toMatchObject({ total: 242, cobrado: 242, pendiente: 0, estado: 'Cobrada' });
    expect(de('aMano')).toMatchObject({ total: 12.1, cobrado: 12.1, pendiente: 0, estado: 'Cobrada' });
    expect(de('vieja')).toMatchObject({ total: 121, cobrado: 0, pendiente: 121, estado: 'Vencida' });
    // Ni las de otro cliente, ni borradores ni proformas.
    expect(r.body.data.facturas).toHaveLength(8);
  });

  it('los totales cuadran: facturado = cobrado + pendiente, sin contar dos veces la sustituida', async () => {
    const { data } = (await pedir()).body;
    expect(data.totales).toEqual({ facturado: 3642.1, cobrado: 1654.1, pendiente: 1988 });
    expect(data.aFavor).toBe(0);
    expect(data.monedaCuenta).toBe('EUR');
  });

  it('lo pendiente y el estado son los de la cartera y el panel', async () => {
    const { data } = (await pedir()).body;
    const cartera = (await facturasPorCobrar(EMPRESA)).facturas.filter((f) => f.customerId === cliente);
    expect(data.facturas.filter((f: { pendiente: number }) => f.pendiente > 0).map((f: { id: string; pendiente: number }) => [f.id, f.pendiente]).sort()).toEqual(
      cartera.map((f) => [f.id, f.pendiente]).sort(),
    );
    const panel = new Map((await ultimasFacturasPanel(EMPRESA, 50, 2026, { ventas: true, gastos: false })).map((f) => [f.id, f.estado]));
    const de2026 = data.facturas.filter((f: { fechaEmision: string }) => f.fechaEmision.startsWith('2026'));
    expect(de2026.map((f: { id: string; estado: string }) => [f.id, f.estado])).toEqual(de2026.map((f: { id: string }) => [f.id, panel.get(f.id)]));
  });

  it('por periodo: solo sus facturas, con lo que se les debe hoy', async () => {
    const { data } = (await pedir('?desde=2025-01-01&hasta=2025-12-31')).body;
    expect(data.facturas.map((f: { id: string }) => f.id)).toEqual([ids.vieja]);
    expect(data.totales).toEqual({ facturado: 121, cobrado: 0, pendiente: 121 });
    expect((await pedir('?desde=2026-02-30')).status).toBe(400);
    expect((await pedir('?desde=2026-12-31&hasta=2026-01-01')).status).toBe(400);
  });

  it('el abono de una factura ya cobrada queda a favor del cliente hasta que se le devuelve', async () => {
    const abono = (await incomeInvoicesService.crearRectificativa(EMPRESA, ids.cobrada, { motivo: 'Descuento', lineas: [linea(40, -1)] })).id; // -48,40
    const antes = (await pedir()).body.data;
    expect(antes.totales).toEqual({ facturado: 3593.7, cobrado: 1654.1, pendiente: 1988 });
    expect(antes.aFavor).toBe(48.4);
    await cobrar(abono, hoyEspana());
    const despues = (await pedir()).body.data;
    expect(despues.totales).toEqual({ facturado: 3593.7, cobrado: 1605.7, pendiente: 1988 });
    expect(despues.aFavor).toBe(0);
  });

  it('permisos y empresas: sin lectura, 403; el cliente de otra empresa, 404', async () => {
    expect((await pedir('', cliente, ['contable'])).status).toBe(200);
    expect((await pedir('', cliente, [])).status).toBe(403);
    const r = await pedir('', ajeno);
    expect(r.status).toBe(404);
    expect(r.body.message).toBe('Cliente no encontrado.');
  });
});
