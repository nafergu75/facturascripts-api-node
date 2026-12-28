/**
 * D37 (asientos): el rastro de aprobar un asiento, de ajustar una línea de un borrador
 * y de contabilizar una factura desde el Motor contable se graba DENTRO de la
 * transacción de la operación. Antes se escribía después y aparte: si esa escritura
 * fallaba, el asiento quedaba aprobado (o la línea cambiada, o la factura
 * contabilizada) sin rastro de quién lo hizo.
 *
 *  A) si el rastro no se puede grabar, la operación se deshace entera;
 *  B) en el caso normal queda UNA sola fila por operación, con la misma acción de siempre.
 *
 * D13: un borrador de amortización que ya no pertenece a ningún cálculo en vigor no se
 * puede aprobar (al final del fichero).
 *
 * Por la ruta HTTP real. Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, jest } from '@jest/globals';
import { prisma } from '../config/database';
import * as auditoria from '../services/auditoria.service';
import { controlCif } from '../utils/nif';
import { BD_DE_PRUEBAS, empresaDePrueba, linea, type EmpresaDePrueba, type Respuesta } from './b9-ayuda-ventas';

const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

let e: EmpresaDePrueba;
let userId: string;
let proveedorId: string;
let n = 0;

const patch = (asientoId: string, lineaId: string, cuerpo: object): Promise<Respuesta> =>
  e.pide('patch' as never, `/accounting/journal-entries/${asientoId}/lines/${lineaId}`, cuerpo);
const aprobar = (asientoId: string): Promise<Respuesta> => e.pide('post', `/accounting/journal-entries/${asientoId}/approve`, { observaciones: 'Revisado' });
const contabilizar = (id: string, tipo: 'INGRESO' | 'GASTO'): Promise<Respuesta> => e.pide('post', `/accounting/contabilizar/${id}?tipo=${tipo}`, {});

/** Borrador que no es manual: 629 al debe y 572 al haber, 100 €. */
async function borrador(origen = 'TESORERIA') {
  const a = await prisma.journalEntry.create({
    data: {
      companyId: e.id,
      fecha: new Date('2026-06-15T00:00:00Z'),
      numeroAsiento: `D37AS-${++n}`,
      descripcion: 'Borrador de prueba',
      origen,
      estado: 'DRAFT',
      lineas: {
        create: [
          { companyId: e.id, accountCode: '629', accountName: 'Otros servicios', debe: 100, haber: 0 },
          { companyId: e.id, accountCode: '572', accountName: 'Bancos', debe: 0, haber: 100 },
        ],
      },
    },
    include: { lineas: true },
  });
  return { id: a.id, numero: a.numeroAsiento, gasto: a.lineas.find((l) => l.accountCode === '629')!.id };
}

/** Factura de venta emitida y SIN asiento: el que hizo la emisión se da por anulado y se vacía su libro. */
async function ventaSinAsiento(): Promise<string> {
  const r = await e.pide('post', '/income-invoices', { customer: { id: e.clienteId }, lineas: [linea(100)] });
  expect(r.status).toBe(201);
  const id: string = r.body.data.invoice.id;
  for (const a of await prisma.journalEntry.findMany({ where: { companyId: e.id, invoiceId: id }, select: { id: true } })) {
    // Con otro número: el asiento nuevo de la misma factura vuelve a pedir el suyo.
    await prisma.journalEntry.update({ where: { id: a.id }, data: { estado: 'REVERSED', numeroAsiento: `ANULADO-${++n}` } });
  }
  await prisma.vATBook.deleteMany({ where: { companyId: e.id } });
  await prisma.auditLog.deleteMany({ where: { companyId: e.id, action: 'CONTABILIZAR_FACTURA_INGRESO_AUTO' } });
  return id;
}

/** Factura de gasto pendiente y sin asiento (como las anteriores al alta con asiento), escrita tal cual en la base. */
async function gastoSinAsiento(): Promise<string> {
  const numero = ++n;
  const f = await prisma.expenseInvoice.create({
    data: {
      companyId: e.id,
      supplierId: proveedorId,
      serie: 'G',
      numero,
      numeroCompleto: `G-${numero}`,
      fechaEmision: '2026-03-10',
      fechaVencimiento: '2099-12-31',
      estado: 'PENDING',
      tipoGasto: 'SUMINISTROS',
      baseTotal: 1000,
      ivaTotal: 210,
      tipoIva: 21,
      retencionTotal: 0,
      tipoRetencion: 0,
      totalFactura: 1210,
      lineas: { create: [{ descripcion: 'Luz', cantidad: 1, precioUnitario: 1000, baseLine: 1000, tipoIva: 21, ivaImporte: 210 }] },
    },
  });
  return f.id;
}

const estadoAsiento = async (id: string) => (await prisma.journalEntry.findUniqueOrThrow({ where: { id } })).estado;
const cuentaDe = async (lineaId: string) => (await prisma.journalEntryLine.findUniqueOrThrow({ where: { id: lineaId } })).accountCode;
const asientosVivos = (invoiceId: string) =>
  prisma.journalEntry.count({ where: { companyId: e.id, invoiceId, estado: { in: ['DRAFT', 'PENDING_REVIEW', 'POSTED'] } } });
const filas = (action: string, resourceId: string) => prisma.auditLog.findMany({ where: { companyId: e.id, action, resourceId } });

describeBd('D37: el rastro de aprobar, ajustar y contabilizar va en la transacción de la operación', () => {
  beforeAll(async () => {
    e = await empresaDePrueba('d37-as', { planContable: true });
    userId = (await prisma.membership.findFirstOrThrow({ where: { companyId: e.id }, select: { userId: true } })).userId;
    const siete = String(3000000 + (Date.now() % 6999999)).slice(0, 7);
    proveedorId = (await prisma.supplier.create({ data: { companyId: e.id, nombreFiscal: 'Suministros Levante SL', nifCif: `B${siete}${controlCif(siete).cifra}` } })).id;
  }, 120_000);

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    await e.limpiar();
  }, 120_000);

  describe('A) si el rastro no se puede grabar, la operación se deshace', () => {
    const rastroRoto = () => jest.spyOn(auditoria, 'registrarAuditoriaEnTransaccion').mockRejectedValue(new Error('corte al grabar el rastro'));

    it('aprobar: el asiento sigue en borrador', async () => {
      const a = await borrador();
      const espia = rastroRoto();
      const r = await aprobar(a.id);
      expect(espia).toHaveBeenCalled();
      expect(r.status).toBeGreaterThanOrEqual(500);
      espia.mockRestore();
      expect(await estadoAsiento(a.id)).toBe('DRAFT');
      expect(await filas('APROBAR_ASIENTO', a.id)).toHaveLength(0);
    });

    it('ajustar una línea: la línea no cambia', async () => {
      const a = await borrador();
      const espia = rastroRoto();
      const r = await patch(a.id, a.gasto, { accountCode: '628' });
      expect(espia).toHaveBeenCalled();
      expect(r.status).toBeGreaterThanOrEqual(500);
      espia.mockRestore();
      expect(await cuentaDe(a.gasto)).toBe('629');
      expect(await filas('AJUSTAR_LINEA_ASIENTO', a.gasto)).toHaveLength(0);
    });

    it('contabilizar una venta desde el motor: no queda asiento', async () => {
      const id = await ventaSinAsiento();
      const espia = rastroRoto();
      const r = await contabilizar(id, 'INGRESO');
      expect(espia).toHaveBeenCalled();
      expect(r.status).toBeGreaterThanOrEqual(500);
      espia.mockRestore();
      expect(await asientosVivos(id)).toBe(0);
      expect(await prisma.vATBook.count({ where: { companyId: e.id } })).toBe(0);
      expect(await filas('CONTABILIZAR_FACTURA_INGRESO_AUTO', id)).toHaveLength(0);
    });

    it('contabilizar un gasto desde el motor: la factura sigue pendiente y sin asiento', async () => {
      const id = await gastoSinAsiento();
      const espia = rastroRoto();
      const r = await contabilizar(id, 'GASTO');
      expect(espia).toHaveBeenCalled();
      expect(r.status).toBeGreaterThanOrEqual(500);
      espia.mockRestore();
      expect((await prisma.expenseInvoice.findUniqueOrThrow({ where: { id } })).estado).toBe('PENDING');
      expect(await asientosVivos(id)).toBe(0);
      expect(await filas('CONTABILIZAR_FACTURA_GASTO_AUTO', id)).toHaveLength(0);
    });
  });

  describe('B) en el caso normal, una sola fila con la acción de siempre', () => {
    it('aprobar', async () => {
      const a = await borrador();
      expect((await aprobar(a.id)).status).toBe(200);
      expect(await estadoAsiento(a.id)).toBe('POSTED');
      const f = await filas('APROBAR_ASIENTO', a.id);
      expect(f).toHaveLength(1);
      expect(f[0]).toMatchObject({ userId, resourceType: 'JournalEntry', meta: { observaciones: 'Revisado' } });
    });

    it('ajustar una línea', async () => {
      const a = await borrador();
      expect((await patch(a.id, a.gasto, { accountCode: '628' })).status).toBe(200);
      const f = await filas('AJUSTAR_LINEA_ASIENTO', a.gasto);
      expect(f).toHaveLength(1);
      expect(f[0]).toMatchObject({ userId, resourceType: 'JournalEntryLine', meta: { cambios: { accountCode: '628' } } });
    });

    it('contabilizar una venta y un gasto desde el motor', async () => {
      const venta = await ventaSinAsiento();
      const rv = await contabilizar(venta, 'INGRESO');
      expect(rv.status).toBe(200);
      const fv = await filas('CONTABILIZAR_FACTURA_INGRESO_AUTO', venta);
      expect(fv).toHaveLength(1);
      expect(fv[0]).toMatchObject({ userId: 'SYSTEM', resourceType: 'IncomeInvoice', meta: { journalEntryId: rv.body.journalEntryId, modo: 'AUTO' } });

      const gasto = await gastoSinAsiento();
      const rg = await contabilizar(gasto, 'GASTO');
      expect(rg.status).toBe(200);
      const fg = await filas('CONTABILIZAR_FACTURA_GASTO_AUTO', gasto);
      expect(fg).toHaveLength(1);
      expect(fg[0]).toMatchObject({ userId: 'SYSTEM', resourceType: 'ExpenseInvoice', meta: { journalEntryId: rg.body.journalEntryId, modo: 'AUTO' } });
    });
  });
});
