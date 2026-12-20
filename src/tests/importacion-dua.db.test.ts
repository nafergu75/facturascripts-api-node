/**
 * DUA de importación (VFIS-N1) sobre BD real: alta con el transitario español
 * o con el proveedor de fuera, asiento 472 contra el acreedor sin gasto, libro
 * de IVA con la base del DUA, [32]/[33] del 303, «importaciones» del 390, fuera
 * del 347, del 349 y de los informes de gastos, corrección, abono rechazado y
 * anulación con contraasiento ([40]/[41]).
 *
 * Necesita MySQL (en GitHub Actions lo levanta el workflow de tests).
 */
import { describe, it, expect, beforeAll } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import { prisma } from '../config/database';
import expenseInvoicesRoutes from '../routes/expense-invoices.routes';
import { errorMiddleware } from '../middleware/error.middleware';
import { exigirPlanAnteriorAntesDeAlta } from '../services/terceros/planAnteriorAlta';
import { cambiarEstadoPeriodo } from '../services/periodos.service';
import { avisoFueraUeSinCuota, calcularModelo303, calcularModelo347, obtenerFacturasFiscales } from '../services/impuestosCalculo.service';
import { entrada390Desde } from '../services/borradoresAeat.service';
import { movimientos349 } from '../services/borradoresAeat/borrador349.service';
import { periodoPanel, resumenPanel } from '../services/panel.service';
import { financialReportsService } from '../services/reports.service';
import { periodoFiscal } from '../services/nominas/fiscal';
import { controlCif } from '../utils/nif';

const SUFIJO = `${Date.now()}`;
let n = 0;
const cif = () => {
  const siete = String(4000000 + ((Date.now() + n++ * 104729) % 5999999)).slice(0, 7);
  return `B${siete}${controlCif(siete).cifra}`;
};

async function nuevaEmpresa(nombre: string): Promise<string> {
  const id = `dua-${nombre}-${SUFIJO}`;
  await prisma.company.create({ data: { id, name: `DUA ${nombre} SL`, fsBaseUrl: 'http://localhost:8080', fsApiKeyEnc: 'k' } });
  await prisma.legalConfig.create({ data: { companyId: id, denominacion: `DUA ${nombre} SL`, nif: 'B10000000' } });
  await exigirPlanAnteriorAntesDeAlta(id, true, 'test');
  return id;
}

const transitario = async (E: string) => (await prisma.supplier.create({ data: { companyId: E, nombreFiscal: 'Tránsitos SL', nifCif: cif(), pais: 'ES' } })).id;
const acme = async (E: string) => (await prisma.supplier.create({ data: { companyId: E, nombreFiscal: 'ACME Inc.', nifCif: `US${SUFIJO.slice(-7)}${n++}`, pais: 'US' } })).id;

function app(companyId: string) {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => {
    req.user = { userId: 'u-dua', email: 'contable@test.local', roles: ['contable'], companies: [companyId], rolesPorEmpresa: { [companyId]: ['contable'] } } as never;
    req.companyId = companyId;
    next();
  });
  a.use('/expense-invoices', expenseInvoicesRoutes);
  a.use(errorMiddleware);
  return a;
}

const dua = (supplierId: string, extra: Record<string, unknown> = {}) => ({
  importacionDua: true,
  proveedor: { id: supplierId },
  numeroFacturaProveedor: '27ES00281110012345',
  fechaEmision: '2027-02-10',
  tipoGasto: 'COMPRA',
  lineas: [{ baseImportacion: 1250, tipoIva: 21 }],
  ...extra,
});
const facturaAcme = (supplierId: string) => ({
  proveedor: { id: supplierId },
  numeroFacturaProveedor: 'INV-77',
  fechaEmision: '2027-02-01',
  tipoGasto: 'COMPRA',
  lineas: [{ descripcion: 'Mercancía', cantidad: 1, precioUnitario: 1000, tipoIva: 0 }],
});

async function alta(E: string, cuerpo: Record<string, unknown>) {
  const r = await request(app(E)).post('/expense-invoices').send(cuerpo);
  expect(r.status).toBe(201);
  return r.body.data as { id: string; numeroCompleto: string; asiento: { id: string } };
}

const T1 = periodoFiscal(2027, '1T');
const T2 = periodoFiscal(2027, '2T');

describe('DUA de importación (VFIS-N1): alta, modelos e informes', () => {
  let E: string;
  let tr: string;
  let us: string;
  let d: Awaited<ReturnType<typeof alta>>;

  beforeAll(async () => {
    E = await nuevaEmpresa('alta');
    tr = await transitario(E);
    us = await acme(E);
    await alta(E, facturaAcme(us));
    d = await alta(E, dua(tr));
  });

  it('se guarda con base 0, la cuota y la base del DUA en la línea', async () => {
    const f = await prisma.expenseInvoice.findUniqueOrThrow({ where: { id: d.id }, include: { lineas: true } });
    expect(f).toMatchObject({ importacionDua: true, baseTotal: 0, ivaTotal: 262.5, totalFactura: 262.5, tipoIva: 21, tipoIvaIsp: null });
    expect(f.lineas).toHaveLength(1);
    expect(f.lineas[0]).toMatchObject({ baseLine: 0, ivaImporte: 262.5, baseImportacion: 1250, accountCode: null });
  });

  it('asiento con dos apuntes: 472 al debe y la 400 del transitario al haber, sin gasto', async () => {
    const a = await prisma.journalEntry.findUniqueOrThrow({ where: { id: d.asiento.id }, include: { lineas: true } });
    expect(a.estado).toBe('POSTED');
    expect(a.lineas).toHaveLength(2);
    const l472 = a.lineas.find((l) => l.accountCode === '472');
    const l400 = a.lineas.find((l) => l.accountCode.startsWith('400'));
    expect(l472).toMatchObject({ debe: 262.5, haber: 0 });
    expect(l400).toMatchObject({ debe: 0, haber: 262.5 });
    expect(a.lineas.some((l) => l.accountCode.startsWith('6'))).toBe(false);
  });

  it('libro de IVA de recibidas con la base del DUA y su cuota', async () => {
    const libro = await prisma.vATBook.findMany({ where: { companyId: E, asientoId: d.asiento.id } });
    expect(libro).toHaveLength(1);
    expect(libro[0]).toMatchObject({ tipoLibro: 'RECIBIDAS', baseImponible: 1250, tipoIva: 21, cuotaIva: 262.5, observaciones: 'Importación (DUA)' });
  });

  it('la ficha y el listado lo marcan como DUA', async () => {
    const r = await request(app(E)).get(`/expense-invoices/${d.id}`);
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({ importacionDua: true, tipoGastoTexto: 'Importación (DUA)' });
    expect(r.body.data.lineas[0]).toMatchObject({ baseImportacion: 1250 });
    const l = await request(app(E)).get('/expense-invoices');
    expect(l.body.data.items.find((x: { id: string }) => x.id === d.id)).toMatchObject({ importacionDua: true, tipoGastoTexto: 'Importación (DUA)' });
  });

  it('303 del 1T: [32]/[33] con el DUA, [28]/[29] sin él y el aviso nuevo por la compra de ACME', async () => {
    const m = await calcularModelo303(E, T1);
    const c = m.casillasOficiales ?? {};
    expect(c['32']).toBe(1250);
    expect(c['33']).toBe(262.5);
    expect(c['28'] ?? 0).toBe(0);
    expect(c['29'] ?? 0).toBe(0);
    expect(m.advertencias ?? []).toContain(avisoFueraUeSinCuota(100000));
  });

  it('390: importaciones al 21 %', async () => {
    const facturas = await obtenerFacturasFiscales(E, '2027-01-01', '2027-12-31');
    const { entrada } = entrada390Desde(facturas, 2027, { nif: 'B10000000', razonSocial: 'X' } as never);
    expect(entrada.importaciones).toEqual([{ tipo: 21, base: 1250, cuota: 262.5 }]);
  });

  it('347: el transitario no aparece por el DUA', async () => {
    const m = await calcularModelo347(E, 2027, 0);
    expect(m.operaciones.some((o) => o.nombre === 'Tránsitos SL')).toBe(false);
  });

  it('el panel y los informes de gastos y de resultado no cuentan la base del DUA', async () => {
    const p = await resumenPanel(E, periodoPanel({ anio: 2027, trimestre: 1 }), { incluirNominas: false });
    expect(p.gastoFacturas).toBe(1000);
    const desde = new Date('2027-01-01T00:00:00Z');
    const hasta = new Date('2027-03-31T23:59:59Z');
    expect((await financialReportsService.getExpensesReport(E, desde, hasta)).summary.totalExpenses).toBe(1000);
    expect((await financialReportsService.getResultReport(E, desde, hasta)).summary.totalExpenses).toBe(1000);
  });

  it('con el proveedor de EE. UU. como acreedor también se registra', async () => {
    const r = await request(app(E)).post('/expense-invoices').send(dua(us, { numeroFacturaProveedor: '27ES00281110099999', fechaEmision: '2027-03-01' }));
    expect(r.status).toBe(201);
    expect(r.body.data).toMatchObject({ importacionDua: true, ivaTotal: 262.5, baseTotal: 0 });
  });

  it('un abono de un DUA da 400', async () => {
    const r = await request(app(E))
      .post('/expense-invoices')
      .send({
        proveedor: { id: tr },
        numeroFacturaProveedor: 'AB-1',
        fechaEmision: '2027-03-15',
        tipoGasto: 'COMPRA',
        lineas: [{ descripcion: 'Descuento', cantidad: 1, precioUnitario: -10, tipoIva: 21 }],
        rectificativa: { tipo: 'I', causa: 'DESCUENTO', originales: [{ id: d.id }] },
      });
    expect(r.status).toBe(400);
    expect(r.body.message).toMatch(/Un DUA no admite abonos/);
  });
});

describe('DUA de importación (VFIS-N1): corrección', () => {
  let E: string;
  let tr: string;
  let us: string;
  let d: Awaited<ReturnType<typeof alta>>;
  let normal: Awaited<ReturnType<typeof alta>>;

  beforeAll(async () => {
    E = await nuevaEmpresa('corregir');
    tr = await transitario(E);
    us = await acme(E);
    d = await alta(E, dua(tr));
    normal = await alta(E, facturaAcme(us));
  });

  it('cambiar la base a 1.300 rehace la cuota y el asiento 472/400', async () => {
    const r = await request(app(E)).put(`/expense-invoices/${d.id}`).send(dua(tr, { lineas: [{ baseImportacion: 1300, tipoIva: 21 }] }));
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({ ivaTotal: 273, totalFactura: 273, baseTotal: 0, importacionDua: true });
    const a = await prisma.journalEntry.findUniqueOrThrow({ where: { id: r.body.data.asiento.id }, include: { lineas: true } });
    expect(a.lineas).toHaveLength(2);
    expect(a.lineas.find((l) => l.accountCode === '472')).toMatchObject({ debe: 273 });
    expect(a.lineas.find((l) => l.accountCode.startsWith('400'))).toMatchObject({ haber: 273 });
  });

  it('corregir el DUA sin la marca da 400 en importacionDua', async () => {
    const { importacionDua: _x, ...sinMarca } = dua(tr);
    const r = await request(app(E))
      .put(`/expense-invoices/${d.id}`)
      .send({ ...sinMarca, lineas: [{ descripcion: 'IVA', cantidad: 1, precioUnitario: 1250, tipoIva: 21 }] });
    expect(r.status).toBe(400);
    expect(r.body.details?.campo ?? r.body.campo).toBe('importacionDua');
  });

  it('una factura normal se corrige sin mandar importacionDua (200)', async () => {
    const r = await request(app(E)).put(`/expense-invoices/${normal.id}`).send({ ...facturaAcme(us), observaciones: 'Corregida' });
    expect(r.status).toBe(200);
    expect(r.body.data.importacionDua).toBe(false);
  });

  it('una factura normal no se convierte en DUA', async () => {
    const r = await request(app(E)).put(`/expense-invoices/${normal.id}`).send(dua(us, { numeroFacturaProveedor: 'INV-77' }));
    expect(r.status).toBe(400);
    expect(r.body.details?.campo ?? r.body.campo).toBe('importacionDua');
  });
});

describe('DUA de importación (VFIS-N1): anulación con contraasiento en otro trimestre', () => {
  let E: string;
  let d: Awaited<ReturnType<typeof alta>>;
  let r: request.Response;

  beforeAll(async () => {
    E = await nuevaEmpresa('anular');
    const tr = await transitario(E);
    d = await alta(E, dua(tr));
    for (const mes of [1, 2, 3]) await cambiarEstadoPeriodo(E, 2027, mes, 'cerrado');
    r = await request(app(E)).post(`/expense-invoices/${d.id}/anular`).send({ motivo: 'DUA anulado por la aduana', fecha: '2027-04-05' });
  });

  it('el contraasiento invierte 472/400', async () => {
    expect(r.status).toBe(200);
    const c = await prisma.journalEntry.findUniqueOrThrow({ where: { id: r.body.data.asientoAnulacionId }, include: { lineas: true } });
    expect(c.lineas.find((l) => l.accountCode === '472')).toMatchObject({ debe: 0, haber: 262.5 });
    expect(c.lineas.find((l) => l.accountCode.startsWith('400'))).toMatchObject({ debe: 262.5, haber: 0 });
  });

  it('303 del 2T: [40] = -1.250 y [41] = -262,50', async () => {
    const c = (await calcularModelo303(E, T2)).casillasOficiales ?? {};
    expect(c['40']).toBe(-1250);
    expect(c['41']).toBe(-262.5);
  });
});

describe('DUA de importación (VFIS-N1): 349', () => {
  it('un DUA con acreedor alemán no sale como adquisición intracomunitaria', async () => {
    const E = await nuevaEmpresa('349');
    const de = (await prisma.supplier.create({ data: { companyId: E, nombreFiscal: 'Spedition GmbH', nifCif: 'DE123456789', pais: 'DE' } })).id;
    await alta(E, dua(de));
    const movs = await movimientos349(E, T1);
    expect(movs.some((m) => m.nombre === 'Spedition GmbH')).toBe(false);
    // Y sigue en [32]/[33] del 303, no en [10]/[11].
    const c = (await calcularModelo303(E, T1)).casillasOficiales ?? {};
    expect(c['32']).toBe(1250);
    expect(c['10'] ?? 0).toBe(0);
  });
});
