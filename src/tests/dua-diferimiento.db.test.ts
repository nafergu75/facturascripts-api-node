/**
 * DUA de importación con diferimiento del IVA (VFIS-N1). La app aún no prepara
 * la casilla [77] del 303 (IVA a la importación liquidado por la Aduana
 * pendiente de ingreso, art. 74.1 RIVA): si la empresa difiere el IVA de
 * importación, el 303 deduciría la cuota sin reflejar el ingreso pendiente.
 * Con «difiereIvaImportacion» a true, el alta y la corrección de un DUA se
 * rechazan (422); con false todo sigue igual. Las facturas normales no cambian.
 *
 * Necesita MySQL (en GitHub Actions lo levanta el workflow de tests).
 */
import { describe, it, expect, beforeAll } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import { prisma } from '../config/database';
import expenseInvoicesRoutes from '../routes/expense-invoices.routes';
import legalConfigRoutes from '../routes/legalConfig.routes';
import { errorMiddleware } from '../middleware/error.middleware';
import { exigirPlanAnteriorAntesDeAlta } from '../services/terceros/planAnteriorAlta';
import { controlCif } from '../utils/nif';

const SUFIJO = `${Date.now()}`;
let n = 0;
const cif = () => {
  const siete = String(4000000 + ((Date.now() + n++ * 104729) % 5999999)).slice(0, 7);
  return `B${siete}${controlCif(siete).cifra}`;
};

const MENSAJE = /difiere el IVA de importación y la app aún no prepara la casilla \[77\] del 303: registra este DUA con tu asesoría/;

async function nuevaEmpresa(nombre: string, difiere: boolean): Promise<string> {
  const id = `duadif-${nombre}-${SUFIJO}`;
  await prisma.company.create({ data: { id, name: `DUA dif ${nombre} SL`, fsBaseUrl: 'http://localhost:8080', fsApiKeyEnc: 'k' } });
  await prisma.legalConfig.create({ data: { companyId: id, denominacion: `DUA dif ${nombre} SL`, nif: 'B10000000', difiereIvaImportacion: difiere } });
  await exigirPlanAnteriorAntesDeAlta(id, true, 'test');
  return id;
}

const transitario = async (E: string) => (await prisma.supplier.create({ data: { companyId: E, nombreFiscal: 'Tránsitos SL', nifCif: cif(), pais: 'ES' } })).id;

function app(companyId: string, rol: 'contable' | 'admin' = 'contable') {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => {
    req.user = { userId: 'u-duadif', email: `${rol}@test.local`, roles: [rol], companies: [companyId], rolesPorEmpresa: { [companyId]: [rol] } } as never;
    req.companyId = companyId;
    next();
  });
  a.use('/expense-invoices', expenseInvoicesRoutes);
  a.use('/legal-config', legalConfigRoutes);
  a.use(errorMiddleware);
  return a;
}

const dua = (supplierId: string, extra: Record<string, unknown> = {}) => ({
  importacionDua: true,
  proveedor: { id: supplierId },
  numeroFacturaProveedor: '27ES00281110054321',
  fechaEmision: '2027-02-10',
  tipoGasto: 'COMPRA',
  lineas: [{ baseImportacion: 1000, tipoIva: 21 }],
  ...extra,
});
const factura = (supplierId: string) => ({
  proveedor: { id: supplierId },
  numeroFacturaProveedor: 'F-1',
  fechaEmision: '2027-02-01',
  tipoGasto: 'COMPRA',
  lineas: [{ descripcion: 'Material', cantidad: 1, precioUnitario: 100, tipoIva: 21 }],
});

describe('DUA con diferimiento del IVA de importación (VFIS-N1)', () => {
  it('sin diferimiento (valor por defecto) el DUA se registra como siempre', async () => {
    const E = await nuevaEmpresa('no', false);
    const cfg = await prisma.legalConfig.findUniqueOrThrow({ where: { companyId: E } });
    expect(cfg.difiereIvaImportacion).toBe(false);
    const r = await request(app(E)).post('/expense-invoices').send(dua(await transitario(E)));
    expect(r.status).toBe(201);
    expect(r.body.data).toMatchObject({ importacionDua: true, ivaTotal: 210 });
  });

  it('con diferimiento, el alta de un DUA da 422 con el mensaje y no guarda nada', async () => {
    const E = await nuevaEmpresa('si', true);
    const tr = await transitario(E);
    const r = await request(app(E)).post('/expense-invoices').send(dua(tr));
    expect(r.status).toBe(422);
    expect(r.body.message).toMatch(MENSAJE);
    expect(await prisma.expenseInvoice.count({ where: { companyId: E } })).toBe(0);
    expect(await prisma.journalEntry.count({ where: { companyId: E } })).toBe(0);
  });

  it('con diferimiento, una factura normal se sigue registrando', async () => {
    const E = await nuevaEmpresa('normal', true);
    const r = await request(app(E)).post('/expense-invoices').send(factura(await transitario(E)));
    expect(r.status).toBe(201);
  });

  it('si se activa después, la corrección de un DUA ya registrado da 422 y no cambia nada', async () => {
    const E = await nuevaEmpresa('editar', false);
    const tr = await transitario(E);
    const alta = await request(app(E)).post('/expense-invoices').send(dua(tr));
    expect(alta.status).toBe(201);
    await prisma.legalConfig.update({ where: { companyId: E }, data: { difiereIvaImportacion: true } });
    const r = await request(app(E)).put(`/expense-invoices/${alta.body.data.id}`).send(dua(tr, { lineas: [{ baseImportacion: 1300, tipoIva: 21 }] }));
    expect(r.status).toBe(422);
    expect(r.body.message).toMatch(MENSAJE);
    const f = await prisma.expenseInvoice.findUniqueOrThrow({ where: { id: alta.body.data.id } });
    expect(Number(f.ivaTotal)).toBe(210);
  });

  it('el campo se lee y se guarda en Datos de la empresa', async () => {
    const E = await nuevaEmpresa('config', false);
    const g = await request(app(E)).get('/legal-config');
    expect(g.status).toBe(200);
    expect(g.body.data.difiereIvaImportacion).toBe(false);
    // Los datos de la empresa solo los edita el Administrador (bloque 5, 3924bb6).
    const c = await request(app(E)).put('/legal-config').send({ difiereIvaImportacion: true });
    expect(c.status).toBe(403);
    const p = await request(app(E, 'admin')).put('/legal-config').send({ difiereIvaImportacion: true });
    expect(p.status).toBe(200);
    expect((await prisma.legalConfig.findUniqueOrThrow({ where: { companyId: E } })).difiereIvaImportacion).toBe(true);
  });
});
