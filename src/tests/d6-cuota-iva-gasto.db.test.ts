/**
 * D6 (B9-3-02): cuota de IVA exacta del proveedor en las facturas de gasto,
 * sobre BD real y por la ruta HTTP.
 *
 * El caso del documento: una línea de 21,50 € al 21 % da 4,51 € de cuota, pero
 * el proveedor pone 4,52 € y cobra 26,02 €. Antes la app guardaba 26,01 € y
 * rechazaba el pago de 26,02 €. Con `cuotaIva` en la línea (2 céntimos de
 * margen sobre la calculada), el total, el asiento, el libro de IVA y la deuda
 * con el proveedor salen de la cuota escrita. Sin el campo, todo como antes.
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
import { controlCif } from '../utils/nif';

const SUFIJO = `${Date.now()}`;
const E = `d6-${SUFIJO}`;
let prov: string;
let banco: string;
let n = 0;

function app() {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => {
    req.user = { userId: 'u-d6', email: 'contable@test.local', roles: ['contable'], companies: [E], rolesPorEmpresa: { [E]: ['contable'] } } as never;
    req.companyId = E;
    next();
  });
  a.use('/expense-invoices', expenseInvoicesRoutes);
  a.use(errorMiddleware);
  return a;
}

const linea = (extra: Record<string, unknown> = {}) => ({ descripcion: 'Género', cantidad: 1, precioUnitario: 21.5, tipoIva: 21, ...extra });
const factura = (lineas: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}) => ({
  proveedor: { id: prov },
  numeroFacturaProveedor: `D6-${++n}`,
  fechaEmision: '2026-11-10',
  tipoGasto: 'COMPRA',
  lineas,
  ...extra,
});

type Alta = { id: string; asiento: { id: string } };
async function alta(cuerpo: Record<string, unknown>): Promise<Alta> {
  const r = await request(app()).post('/expense-invoices').send(cuerpo);
  expect(r.body.error?.message ?? r.body.message ?? '').toBe('');
  expect(r.status).toBe(201);
  return r.body.data as Alta;
}
const fila = (id: string) => prisma.expenseInvoice.findUniqueOrThrow({ where: { id }, include: { lineas: true } });
/** Apuntes del asiento vigente de la factura: cuenta -> [debe, haber]. */
async function asiento(invoiceId: string) {
  const a = await prisma.journalEntry.findFirstOrThrow({
    where: { companyId: E, invoiceId, invoiceType: 'GASTO', origen: { not: 'TESORERIA' }, estado: 'POSTED' },
    orderBy: { createdAt: 'desc' },
    include: { lineas: true },
  });
  const cent = (v: unknown) => Math.round(Number(v) * 100);
  const debe = a.lineas.reduce((s, l) => s + cent(l.debe), 0);
  const haber = a.lineas.reduce((s, l) => s + cent(l.haber), 0);
  const de = (prefijo: string) => a.lineas.filter((l) => l.accountCode.startsWith(prefijo)).reduce((s, l) => s + cent(l.debe) - cent(l.haber), 0) / 100;
  return { id: a.id, debe: debe / 100, haber: haber / 100, de };
}
const libro = (asientoId: string) => prisma.vATBook.findMany({ where: { companyId: E, asientoId } });
const pagar = (id: string, importe: number) => request(app()).post(`/expense-invoices/${id}/pagos`).send({ fecha: '2026-11-20', importe, cuentaBancariaId: banco });

beforeAll(async () => {
  await prisma.company.create({ data: { id: E, name: 'D6 Cuota SL', fsBaseUrl: 'http://localhost:8080', fsApiKeyEnc: 'k' } });
  await prisma.legalConfig.create({ data: { companyId: E, denominacion: 'D6 Cuota SL', nif: 'B10000000' } });
  await exigirPlanAnteriorAntesDeAlta(E, true, 'test');
  const siete = String(4000000 + (Date.now() % 5999999)).slice(0, 7);
  prov = (await prisma.supplier.create({ data: { companyId: E, nombreFiscal: 'Géneros SL', nifCif: `B${siete}${controlCif(siete).cifra}`, pais: 'ES' } })).id;
  banco = (await prisma.bankAccount.create({ data: { companyId: E, iban: `ES00${SUFIJO.padStart(20, '0').slice(-20)}`, bancoNombre: 'Banco D6', subcuentaCodigo: '5720001' } })).id;
});

describe('D6: la cuota que pone el proveedor (21,50 al 21 %: 4,52 y no 4,51)', () => {
  let f: Alta;

  it('alta con cuotaIva 4,52: la factura queda en 26,02 y la línea guarda 4,52', async () => {
    f = await alta(factura([linea({ cuotaIva: 4.52 })], { totalDocumento: 26.02 }));
    const g = await fila(f.id);
    expect(g).toMatchObject({ baseTotal: 21.5, ivaTotal: 4.52, totalFactura: 26.02 });
    expect(g.lineas).toHaveLength(1);
    expect(g.lineas[0]).toMatchObject({ baseLine: 21.5, tipoIva: 21, ivaImporte: 4.52 });
  });

  it('asiento cuadrado: 472 al debe por 4,52 y la 400 del proveedor al haber por 26,02', async () => {
    const a = await asiento(f.id);
    expect(a.debe).toBe(26.02);
    expect(a.haber).toBe(26.02);
    expect(a.de('472')).toBe(4.52);
    expect(a.de('400')).toBe(-26.02);
    expect(a.de('6')).toBe(21.5);
  });

  it('libro de IVA de recibidas: base 21,50 y cuota 4,52', async () => {
    const l = await libro((await asiento(f.id)).id);
    expect(l).toHaveLength(1);
    expect(l[0]).toMatchObject({ tipoLibro: 'RECIBIDAS', baseImponible: 21.5, tipoIva: 21, cuotaIva: 4.52 });
  });

  it('el pago por el importe del papel (26,02) se acepta y la factura queda pagada', async () => {
    const r = await pagar(f.id, 26.02);
    expect(r.body.error?.message ?? '').toBe('');
    expect(r.status).toBe(201);
    expect(r.body.data.resumen).toMatchObject({ totalFactura: 26.02, importePendiente: 0, estado: 'PAGADA' });
    expect((await fila(f.id)).estadoPago).toBe('PAGADA');
  });

  it('sin el campo, todo como antes: 4,51 y 26,01, y el pago de 26,02 se rechaza', async () => {
    const s = await alta(factura([linea()]));
    expect(await fila(s.id)).toMatchObject({ ivaTotal: 4.51, totalFactura: 26.01 });
    const a = await asiento(s.id);
    expect([a.debe, a.haber, a.de('472'), a.de('400')]).toEqual([26.01, 26.01, 4.51, -26.01]);
    const r = await pagar(s.id, 26.02);
    expect(r.status).toBe(400);
    expect(r.body.error?.message ?? r.body.message).toMatch(/supera lo pendiente/);
  });

  it('fuera del margen de 2 céntimos: 400 con el campo, y no se guarda nada', async () => {
    const cuerpo = factura([linea({ cuotaIva: 4.54 })]);
    const r = await request(app()).post('/expense-invoices').send(cuerpo);
    expect(r.status).toBe(400);
    const texto = JSON.stringify(r.body);
    expect(texto).toContain('lineas.0.cuotaIva');
    expect(texto).toContain('4,51 €');
    expect(texto).toContain('2 céntimos');
    expect(await prisma.expenseInvoice.count({ where: { companyId: E, numeroFacturaProveedor: cuerpo.numeroFacturaProveedor } })).toBe(0);
  });

  it('una línea al 0 % (aquí, con inversión del sujeto pasivo) no admite cuota escrita', async () => {
    const r = await request(app()).post('/expense-invoices').send(factura([linea({ tipoIva: 0, cuotaIva: 0.01 })], { tipoIvaIsp: 21 }));
    expect(r.status).toBe(400);
    expect(JSON.stringify(r.body)).toContain('lineas.0.cuotaIva');
  });
});

describe('D6: corregir una factura con cuota escrita', () => {
  it('la cuota se conserva si la corrección la reenvía y se quita si no', async () => {
    const cuerpo = factura([linea({ cuotaIva: 4.52 })]);
    const f = await alta(cuerpo);
    // La corrección la reenvía (lo que hace la pantalla): sigue en 4,52.
    const r1 = await request(app()).put(`/expense-invoices/${f.id}`).send({ ...cuerpo, notas: 'Corregida' });
    expect(r1.body.error?.message ?? '').toBe('');
    expect(r1.status).toBe(200);
    expect(await fila(f.id)).toMatchObject({ ivaTotal: 4.52, totalFactura: 26.02 });
    expect((await fila(f.id)).lineas[0]).toMatchObject({ ivaImporte: 4.52 });
    const a1 = await asiento(f.id);
    expect([a1.debe, a1.haber, a1.de('472'), a1.de('400')]).toEqual([26.02, 26.02, 4.52, -26.02]);
    // Sin el campo, vuelve la calculada: 4,51 y 26,01, con su asiento y su libro.
    const r2 = await request(app()).put(`/expense-invoices/${f.id}`).send({ ...cuerpo, lineas: [linea()] });
    expect(r2.status).toBe(200);
    expect(await fila(f.id)).toMatchObject({ ivaTotal: 4.51, totalFactura: 26.01 });
    const a2 = await asiento(f.id);
    expect([a2.debe, a2.haber, a2.de('472'), a2.de('400')]).toEqual([26.01, 26.01, 4.51, -26.01]);
    expect((await libro(a2.id))[0]).toMatchObject({ cuotaIva: 4.51 });
    // Y al revés: se puede escribir al corregir.
    const r3 = await request(app()).put(`/expense-invoices/${f.id}`).send({ ...cuerpo, lineas: [linea({ cuotaIva: 4.53 })] });
    expect(r3.status).toBe(200);
    expect(await fila(f.id)).toMatchObject({ ivaTotal: 4.53, totalFactura: 26.03 });
    expect((await libro((await asiento(f.id)).id))[0]).toMatchObject({ cuotaIva: 4.53 });
    // Fuera de margen al corregir: 400 y la factura queda como estaba.
    const r4 = await request(app()).put(`/expense-invoices/${f.id}`).send({ ...cuerpo, lineas: [linea({ cuotaIva: 4.6 })] });
    expect(r4.status).toBe(400);
    expect(await fila(f.id)).toMatchObject({ ivaTotal: 4.53, totalFactura: 26.03 });
  });
});

describe('D6: deducción parcial, retención y varias líneas', () => {
  it('IVA deducible al 50 %: la parte deducible y la que va a gasto salen de la cuota escrita', async () => {
    const f = await alta(factura([linea({ cuotaIva: 4.52, porcentajeDeducible: 50 })]));
    expect(await fila(f.id)).toMatchObject({ ivaTotal: 4.52, totalFactura: 26.02 });
    const a = await asiento(f.id);
    expect([a.debe, a.haber]).toEqual([26.02, 26.02]);
    expect(a.de('472')).toBe(2.26);
    expect(a.de('6')).toBe(23.76);
    expect(a.de('400')).toBe(-26.02);
  });

  it('profesional con retención del 15 %: la retención sale de la base y el total de la cuota escrita', async () => {
    const f = await alta(factura([linea({ descripcion: 'Minuta', tipoRetencion: 15, cuotaIva: 4.52 })], { tipoGasto: 'SERVICIO_PROFESIONAL' }));
    expect(await fila(f.id)).toMatchObject({ ivaTotal: 4.52, retencionTotal: 3.23, totalFactura: 22.79 });
    const a = await asiento(f.id);
    expect(a.debe).toBe(a.haber);
    expect(a.de('472')).toBe(4.52);
    expect(a.de('4751')).toBe(-3.23);
    expect(a.de('41')).toBe(-22.79);
  });

  it('dos líneas, cada una con su cuota: el total suma las dos', async () => {
    const f = await alta(factura([linea({ cuotaIva: 4.52 }), linea({ descripcion: 'Portes', precioUnitario: 10, cuotaIva: 2.11 })], { totalDocumento: 38.13 }));
    const g = await fila(f.id);
    expect(g).toMatchObject({ baseTotal: 31.5, ivaTotal: 6.63, totalFactura: 38.13 });
    expect(g.lineas.map((l) => Number(l.ivaImporte)).sort()).toEqual([2.11, 4.52]);
    const a = await asiento(f.id);
    expect([a.debe, a.haber, a.de('472')]).toEqual([38.13, 38.13, 6.63]);
    expect((await libro(a.id)).reduce((s, l) => s + Math.round(Number(l.cuotaIva) * 100), 0)).toBe(663);
  });
});

describe('D6: abonos y rectificativas de una factura con cuota escrita', () => {
  it('abono espejo por diferencias con cuotaIva -4,52: -26,02 y la original queda a cero', async () => {
    const o = await alta(factura([linea({ cuotaIva: 4.52 })]));
    const r = await alta(
      factura([linea({ precioUnitario: -21.5, cuotaIva: -4.52 })], {
        fechaEmision: '2026-11-15',
        totalDocumento: -26.02,
        rectificativa: { tipo: 'I', causa: 'DEVOLUCION', originales: [{ id: o.id }] },
      }),
    );
    expect(await fila(r.id)).toMatchObject({ baseTotal: -21.5, ivaTotal: -4.52, totalFactura: -26.02 });
    const a = await asiento(r.id);
    expect(a.debe).toBe(a.haber);
    expect(a.de('472')).toBe(-4.52);
    expect(a.de('400')).toBe(26.02);
    // De la original no queda nada por pagar.
    const p = await request(app()).get(`/expense-invoices/${o.id}/pagos`);
    expect(p.status).toBe(200);
    expect(p.body.data.importePendiente).toBe(0);
  });

  it('el abono no puede pasar de lo facturado: -4,53 sobre una original de 4,51 sigue dando 400', async () => {
    const o = await alta(factura([linea()]));
    const r = await request(app())
      .post('/expense-invoices')
      .send(factura([linea({ precioUnitario: -21.5, cuotaIva: -4.53 })], { fechaEmision: '2026-11-15', rectificativa: { tipo: 'I', causa: 'DEVOLUCION', originales: [{ id: o.id }] } }));
    expect(r.status).toBe(400);
    expect(JSON.stringify(r.body)).toMatch(/no puede pasar de lo que se facturó/);
  });

  it('por sustitución con la original en la app: la diferencia resta la cuota guardada (6,30 - 4,52 = 1,78)', async () => {
    const o = await alta(factura([linea({ cuotaIva: 4.52 })]));
    const r = await alta({
      ...factura([], { fechaEmision: '2026-11-15', totalDocumento: 36.3 }),
      lineas: undefined,
      rectificativa: { tipo: 'S', causa: 'ERROR_DERECHO', originales: [{ id: o.id }], corregida: { lineas: [linea({ precioUnitario: 30 })] } },
    });
    const g = await fila(r.id);
    expect(g).toMatchObject({ baseTotal: 8.5, ivaTotal: 1.78, totalFactura: 10.28 });
    const d = g.datosSustitucion as { original: { totales: { iva: number; total: number } }; corregida: { totales: { total: number } } };
    expect(d.original.totales).toMatchObject({ iva: 4.52, total: 26.02 });
    expect(d.corregida.totales.total).toBe(36.3);
  });

  it('por sustitución, la corregida también admite su cuota escrita (6,31): diferencia 1,79 y total del papel 36,31', async () => {
    const o = await alta(factura([linea({ cuotaIva: 4.52 })]));
    const r = await alta({
      ...factura([], { fechaEmision: '2026-11-15', totalDocumento: 36.31 }),
      lineas: undefined,
      rectificativa: { tipo: 'S', causa: 'ERROR_DERECHO', originales: [{ id: o.id }], corregida: { lineas: [linea({ precioUnitario: 30, cuotaIva: 6.31 })] } },
    });
    const g = await fila(r.id);
    expect(g).toMatchObject({ baseTotal: 8.5, ivaTotal: 1.79, totalFactura: 10.29 });
    expect((g.datosSustitucion as { corregida: { totales: { total: number } } }).corregida.totales.total).toBe(36.31);
  });
});

describe('C-D6-2: los dos caminos que solo estaban probados en el esquema', () => {
  it('sustitución con la original de fuera de la app y su cuota escrita (4,52) frente a la corregida calculada (4,51): -0,01 de IVA, asiento cuadrado y libro coherente', async () => {
    const r = await alta({
      ...factura([], { fechaEmision: '2026-11-15', totalDocumento: 26.01 }),
      lineas: undefined,
      rectificativa: {
        tipo: 'S',
        causa: 'ERROR_DERECHO',
        originales: [{ numero: 'FUERA-1', fecha: '2026-10-01' }],
        importesOriginales: { lineas: [linea({ cuotaIva: 4.52 })] },
        corregida: { lineas: [linea()] },
      },
    });
    const g = await fila(r.id);
    expect(g).toMatchObject({ baseTotal: 0, ivaTotal: -0.01, totalFactura: -0.01 });
    expect(g.lineas.reduce((s, l) => s + Math.round(Number(l.ivaImporte) * 100), 0)).toBe(-1);
    const d = g.datosSustitucion as { original: { totales: { iva: number; total: number } }; corregida: { totales: { iva: number; total: number } } };
    expect(d.original.totales).toMatchObject({ iva: 4.52, total: 26.02 });
    expect(d.corregida.totales).toMatchObject({ iva: 4.51, total: 26.01 });
    // Asiento cuadrado: el céntimo sale de la 472 y baja la deuda con el proveedor.
    const a = await asiento(r.id);
    expect(a.debe).toBe(a.haber);
    expect(a.de('472')).toBe(-0.01);
    expect(a.de('400')).toBe(0.01);
    expect(a.de('6')).toBe(0);
    // Libro de IVA: la misma cuota que la factura y que la 472.
    const l = await libro(a.id);
    expect(l.length).toBeGreaterThan(0);
    expect(l.every((x) => x.tipoLibro === 'RECIBIDAS')).toBe(true);
    expect(l.reduce((s, x) => s + Math.round(Number(x.baseImponible) * 100), 0)).toBe(0);
    expect(l.reduce((s, x) => s + Math.round(Number(x.cuotaIva) * 100), 0)).toBe(-1);
  });

  it('corregir (PUT) un abono por diferencias reenviando su cuota escrita en negativo: sigue en -26,02 y la original con 0 pendiente', async () => {
    const o = await alta(factura([linea({ cuotaIva: 4.52 })]));
    const cuerpo = factura([linea({ precioUnitario: -21.5, cuotaIva: -4.52 })], {
      fechaEmision: '2026-11-15',
      totalDocumento: -26.02,
      rectificativa: { tipo: 'I', causa: 'DEVOLUCION', originales: [{ id: o.id }] },
    });
    const ab = await alta(cuerpo);
    const r = await request(app()).put(`/expense-invoices/${ab.id}`).send({ ...cuerpo, observaciones: 'Abono corregido' });
    expect(r.body.error?.message ?? r.body.message ?? '').toBe('');
    expect(r.status).toBe(200);
    const g = await fila(ab.id);
    expect(g).toMatchObject({ baseTotal: -21.5, ivaTotal: -4.52, totalFactura: -26.02, observaciones: 'Abono corregido' });
    expect(g.lineas).toHaveLength(1);
    expect(g.lineas[0]).toMatchObject({ baseLine: -21.5, ivaImporte: -4.52 });
    const a = await asiento(ab.id);
    expect(a.debe).toBe(a.haber);
    expect(a.de('472')).toBe(-4.52);
    expect(a.de('400')).toBe(26.02);
    const l = await libro(a.id);
    expect(l).toHaveLength(1);
    expect(l[0]).toMatchObject({ tipoLibro: 'RECIBIDAS', baseImponible: -21.5, cuotaIva: -4.52 });
    const p = await request(app()).get(`/expense-invoices/${o.id}/pagos`);
    expect(p.status).toBe(200);
    expect(p.body.data.importePendiente).toBe(0);
  });
});
