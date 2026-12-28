/**
 * D37 (gastos): el rastro de auditoría de las facturas de gasto se graba DENTRO de la
 * transacción de la operación. Antes lo escribía el servicio después y aparte, con una
 * función que se traga el fallo: la factura quedaba registrada, corregida o anulada sin
 * rastro de quién lo hizo.
 *
 *  A) si el rastro no se puede grabar, la operación se deshace entera;
 *  B) en el caso normal queda UNA sola fila por operación, con la misma acción y el
 *     mismo detalle de siempre.
 *
 * Alta, abono, corrección, anulación, aplicar un abono y anular esa aplicación; y la
 * marca RECTIFICAR_303_PENDIENTE de un abono en un 303 ya presentado.
 *
 * Por la ruta HTTP real. Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, jest } from '@jest/globals';
import { prisma } from '../config/database';
import * as auditoria from '../services/auditoria.service';
import { registrarCobroFactura } from '../services/cobrosPagos.service';
import { controlCif } from '../utils/nif';
import { BD_DE_PRUEBAS, empresaDePrueba, type EmpresaDePrueba, type Respuesta } from './b9-ayuda-ventas';

const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

let e: EmpresaDePrueba;
let userId: string;
let prov: string;
let banco: string;
let n = 0;

const ACCIONES = [
  'ALTA_FACTURA_GASTO',
  'ALTA_FACTURA_GASTO_LECTOR',
  'EDITAR_FACTURA_GASTO',
  'ANULAR_FACTURA_GASTO',
  'APLICAR_ABONO_GASTO',
  'ANULAR_APLICACION_ABONO_GASTO',
  'RECTIFICAR_303_PENDIENTE',
];

const lin = (precio: number, extra: Record<string, unknown> = {}) => ({ descripcion: 'Concepto', cantidad: 1, precioUnitario: precio, tipoIva: 21, ...extra });
const numero = () => `D37-${++n}`;
const factura = (fecha: string, precio: number, extra: Record<string, unknown> = {}) => ({
  proveedor: { id: prov },
  numeroFacturaProveedor: numero(),
  fechaEmision: fecha,
  tipoGasto: 'COMPRA',
  lineas: [lin(precio)],
  ...extra,
});
const abonoDe = (fecha: string, precio: number, originalId: string, extra: Record<string, unknown> = {}) =>
  factura(fecha, precio, { lineas: [lin(precio, { cuenta: '608' })], rectificativa: { tipo: 'I', causa: 'DEVOLUCION', originales: [{ id: originalId }], ...extra } });

const alta = (cuerpo: Record<string, unknown>) => e.pide('post', '/expense-invoices', cuerpo);
async function creada(cuerpo: Record<string, unknown>): Promise<any> {
  const r = await alta(cuerpo);
  expect(r.status).toBe(201);
  return r.body.data;
}
/** Un abono con 60,50 € a favor (su original ya está pagada) y otra factura a la que aplicarlo. */
async function abonoConSaldo(): Promise<{ abono: any; otra: any }> {
  const o = await creada(factura('2027-01-10', 100));
  await registrarCobroFactura(e.id, 'GASTO', o.id, { cuentaBancariaId: banco, fecha: '2027-01-12' });
  const abono = await creada(abonoDe('2027-01-20', -50, o.id));
  const otra = await creada(factura('2027-01-15', 200));
  return { abono, otra };
}

/** Todo lo que una operación deshecha no puede mover. */
async function foto() {
  const [facturas, lineas, asientos, iva, compensaciones, rastro] = await Promise.all([
    prisma.expenseInvoice.findMany({
      where: { companyId: e.id },
      select: { id: true, estado: true, estadoPago: true, totalFactura: true, numeroFacturaProveedor: true, updatedAt: true },
      orderBy: { id: 'asc' },
    }),
    prisma.expenseInvoiceLine.count({ where: { invoice: { companyId: e.id } } }),
    prisma.journalEntry.findMany({ where: { companyId: e.id }, select: { id: true, estado: true }, orderBy: { id: 'asc' } }),
    prisma.vATBook.count({ where: { companyId: e.id } }),
    prisma.compensacionGasto.findMany({ where: { companyId: e.id }, select: { id: true, estado: true }, orderBy: { id: 'asc' } }),
    prisma.auditLog.count({ where: { companyId: e.id, action: { in: ACCIONES } } }),
  ]);
  // En JSON: las filas llevan marcas internas del cliente que toEqual no sabe comparar.
  return JSON.parse(JSON.stringify({ facturas, lineas, asientos, iva, compensaciones, rastro }));
}

const filas = (action: string, resourceId: string) => prisma.auditLog.findMany({ where: { companyId: e.id, action, resourceId } });

async function esperaUnaFila(action: string, resourceType: string, resourceId: string, meta: unknown): Promise<void> {
  const f = await filas(action, resourceId);
  expect(f).toHaveLength(1);
  expect(f[0]).toMatchObject({ userId, companyId: e.id, resourceType });
  expect(f[0].meta).toEqual(JSON.parse(JSON.stringify(meta)));
}

const asientoDe = async (facturaId: string, estado = 'POSTED') =>
  (await prisma.journalEntry.findFirstOrThrow({ where: { companyId: e.id, invoiceId: facturaId, origen: 'FACTURA_GASTO', estado }, orderBy: { createdAt: 'desc' } })).id;

describeBd('D37: el rastro de las facturas de gasto va en la transacción de la operación', () => {
  beforeAll(async () => {
    e = await empresaDePrueba('d37-g', { planContable: true });
    userId = (await prisma.membership.findFirstOrThrow({ where: { companyId: e.id }, select: { userId: true } })).userId;
    const siete = String(3000000 + (Date.now() % 6999999)).slice(0, 7);
    prov = (await prisma.supplier.create({ data: { companyId: e.id, nombreFiscal: 'Mayorista Turia SL', nifCif: `B${siete}${controlCif(siete).cifra}` } })).id;
    banco = (await prisma.bankAccount.create({ data: { companyId: e.id, iban: `ES00${Date.now()}`, bancoNombre: 'Banco', subcuentaCodigo: '5720001' } })).id;
  }, 120_000);

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    await e.limpiar();
  }, 120_000);

  describe('A) si el rastro no se puede grabar, la operación se deshace', () => {
    const rastroRoto = () => jest.spyOn(auditoria, 'registrarAuditoriaEnTransaccion').mockRejectedValue(new Error('corte al grabar el rastro'));

    async function seDeshace(preparar: () => Promise<any>, operacion: (dato: any) => Promise<Respuesta>): Promise<void> {
      const dato = await preparar();
      const antes = await foto();
      const espia = rastroRoto();
      const r = await operacion(dato);
      expect(espia).toHaveBeenCalled();
      expect(r.status).toBeGreaterThanOrEqual(500);
      espia.mockRestore();
      expect(await foto()).toEqual(antes);
    }

    it('alta: no queda la factura ni su asiento', async () => {
      await seDeshace(async () => null, () => alta(factura('2027-01-10', 100)));
    });

    it('abono: no queda el abono ni su compensación', async () => {
      await seDeshace(() => creada(factura('2027-01-10', 100)), (o) => alta(abonoDe('2027-01-20', -20, o.id)));
    });

    it('corregir: la factura y su asiento siguen como estaban', async () => {
      await seDeshace(
        () => creada(factura('2027-01-10', 100)),
        (f) => e.pide('put', `/expense-invoices/${f.id}`, { ...factura('2027-01-10', 80), numeroFacturaProveedor: f.numeroFacturaProveedor }),
      );
    });

    it('anular: la factura sigue contabilizada', async () => {
      await seDeshace(() => creada(factura('2027-01-10', 100)), (f) => e.pide('post', `/expense-invoices/${f.id}/anular`, { motivo: 'Factura repetida' }));
    });

    it('aplicar un abono a otra factura: no queda la aplicación ni su traspaso', async () => {
      await seDeshace(abonoConSaldo, ({ abono, otra }) => e.pide('post', `/expense-invoices/${abono.id}/compensaciones`, { facturaId: otra.id, fecha: '2027-01-25' }));
    });

    it('anular una aplicación: sigue activa', async () => {
      await seDeshace(
        async () => {
          const { abono, otra } = await abonoConSaldo();
          const c = await e.pide('post', `/expense-invoices/${abono.id}/compensaciones`, { facturaId: otra.id, fecha: '2027-01-25' });
          expect(c.status).toBe(201);
          return { abono, cid: c.body.data.id };
        },
        ({ abono, cid }) => e.pide('post', `/expense-invoices/${abono.id}/compensaciones/${cid}/anular`, {}),
      );
    });

    it('abono en un 303 ya presentado: si no se puede grabar la marca de la rectificativa del 303, el abono no queda', async () => {
      const o = await creada(factura('2027-04-10', 1000));
      await prisma.modeloImpuesto.create({ data: { companyId: e.id, codigo: '303', ejercicio: 2027, periodo: '2T', estado: 'presentado' } });
      const antes = await foto();
      const real = auditoria.registrarAuditoriaEnTransaccion;
      const espia = jest.spyOn(auditoria, 'registrarAuditoriaEnTransaccion').mockImplementation(async (tx, log) => {
        if (log.action === 'RECTIFICAR_303_PENDIENTE') throw new Error('corte al grabar la marca');
        return real(tx, log);
      });
      const r = await alta(abonoDe('2027-05-15', -100, o.id, { confirmaRectificar303: true }));
      expect(espia.mock.calls.map((c) => c[1].action)).toContain('RECTIFICAR_303_PENDIENTE');
      expect(r.status).toBeGreaterThanOrEqual(500);
      espia.mockRestore();
      expect(await foto()).toEqual(antes);
      await prisma.modeloImpuesto.deleteMany({ where: { companyId: e.id } });
    });
  });

  describe('B) en el caso normal, una sola fila por operación con el detalle de siempre', () => {
    it('alta', async () => {
      const f = await creada(factura('2027-02-10', 100));
      await esperaUnaFila('ALTA_FACTURA_GASTO', 'ExpenseInvoice', f.id, { asientoId: await asientoDe(f.id), proveedorCreado: false });
    });

    it('abono', async () => {
      const o = await creada(factura('2027-02-10', 100));
      const a = await creada(abonoDe('2027-02-20', -20, o.id));
      const filaAlta = await filas('ALTA_FACTURA_GASTO', a.id);
      expect(filaAlta).toHaveLength(1);
      expect(filaAlta[0]).toMatchObject({ userId, resourceType: 'ExpenseInvoice' });
      expect(filaAlta[0].meta).toMatchObject({ asientoId: await asientoDe(a.id), proveedorCreado: false, rectificativa: { tipo: 'I', causa: 'DEVOLUCION' } });
    });

    it('corregir', async () => {
      const f = await creada(factura('2027-02-10', 100));
      const anterior = await asientoDe(f.id);
      const r = await e.pide('put', `/expense-invoices/${f.id}`, { ...factura('2027-02-10', 80), numeroFacturaProveedor: f.numeroFacturaProveedor });
      expect(r.status).toBe(200);
      const fila = await filas('EDITAR_FACTURA_GASTO', f.id);
      expect(fila).toHaveLength(1);
      expect(fila[0]).toMatchObject({ userId, resourceType: 'ExpenseInvoice' });
      expect(fila[0].meta).toMatchObject({ asientoAnterior: anterior, asientoNuevo: await asientoDe(f.id) });
    });

    it('anular', async () => {
      const f = await creada(factura('2027-02-10', 100));
      const asiento = await asientoDe(f.id);
      const r = await e.pide('post', `/expense-invoices/${f.id}/anular`, { motivo: 'Factura repetida' });
      expect(r.status).toBe(200);
      await esperaUnaFila('ANULAR_FACTURA_GASTO', 'ExpenseInvoice', f.id, { motivo: 'Factura repetida', asientoAnulado: asiento, contraasiento: null });
    });

    it('aplicar un abono y anular la aplicación', async () => {
      const { abono, otra } = await abonoConSaldo();
      const c = await e.pide('post', `/expense-invoices/${abono.id}/compensaciones`, { facturaId: otra.id, fecha: '2027-01-25' });
      expect(c.status).toBe(201);
      await esperaUnaFila('APLICAR_ABONO_GASTO', 'CompensacionGasto', c.body.data.id, { abonoId: abono.id, facturaId: otra.id, numeroFuera: null });
      const x = await e.pide('post', `/expense-invoices/${abono.id}/compensaciones/${c.body.data.id}/anular`, {});
      expect(x.status).toBe(200);
      await esperaUnaFila('ANULAR_APLICACION_ABONO_GASTO', 'CompensacionGasto', c.body.data.id, { abonoId: abono.id });
    });

    it('abono en un 303 ya presentado: la marca de la rectificativa del 303, una vez', async () => {
      const o = await creada(factura('2027-07-10', 1000));
      await prisma.modeloImpuesto.create({ data: { companyId: e.id, codigo: '303', ejercicio: 2027, periodo: '3T', estado: 'presentado' } });
      const a = await creada(abonoDe('2027-08-15', -100, o.id, { confirmaRectificar303: true }));
      const marca = await filas('RECTIFICAR_303_PENDIENTE', a.id);
      expect(marca).toHaveLength(1);
      expect(marca[0]).toMatchObject({ userId, resourceType: 'ExpenseInvoice' });
      expect(marca[0].meta).toMatchObject({ modelo: '303', ejercicio: 2027, periodo: '3T', cuota: -21 });
    });
  });
});
