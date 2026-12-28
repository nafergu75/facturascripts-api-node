/**
 * D39 (gastos): el rastro dice qué había antes y qué quedó.
 *
 *  - Corregir una factura de gasto (EDITAR_FACTURA_GASTO): además de los asientos,
 *    los importes, las fechas, el número y el estado de antes y de después. Las
 *    observaciones y la descripción de las líneas, solo por nombre (son texto libre).
 *  - Cambiar el estado a mano (PATCH /:id/estado): antes no dejaba ninguna fila. Ahora
 *    deja CAMBIAR_ESTADO_FACTURA_GASTO con el estado de antes y el de después, dentro
 *    de la misma transacción (D37): si no se puede grabar, el estado no cambia.
 *
 * Por la ruta HTTP real. Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, jest } from '@jest/globals';
import { prisma } from '../config/database';
import * as auditoria from '../services/auditoria.service';
import { registrarGasto } from '../services/expense-invoices.service';
import { controlCif } from '../utils/nif';
import { crearGastoSinAsiento } from './ayuda-gasto-sin-asiento';
import { BD_DE_PRUEBAS, empresaDePrueba, type EmpresaDePrueba, type Respuesta } from './b9-ayuda-ventas';

const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

let e: EmpresaDePrueba;
let userId: string;
let prov: string;

const cuerpo = (extra: Record<string, unknown> = {}) => ({
  proveedor: { id: prov },
  numeroFacturaProveedor: 'S-100',
  fechaEmision: '2027-02-10',
  fechaVencimiento: '2027-03-12',
  tipoGasto: 'SUMINISTROS',
  observaciones: 'Luz del local de Juan',
  lineas: [{ descripcion: 'Luz de febrero', cantidad: 1, precioUnitario: 1000, tipoIva: 21 }],
  ...extra,
});

const filasDe = (action: string, resourceId: string) => prisma.auditLog.findMany({ where: { companyId: e.id, action, resourceId }, orderBy: { timestamp: 'asc' } });
const patchEstado = (id: string, nuevoEstado: unknown): Promise<Respuesta> => e.pide('patch' as never, `/expense-invoices/${id}/estado`, { nuevoEstado });

/** Factura «anterior»: sin asiento y PENDING (vence en 2099). */
const anterior = (serie: string) =>
  crearGastoSinAsiento({
    companyId: e.id,
    provider: { id: prov },
    serie,
    fechaEmision: '2027-02-10',
    fechaVencimiento: '2099-12-31',
    tipoGasto: 'SUMINISTROS',
    lineas: [{ descripcion: 'Luz', cantidad: 1, precioUnitario: 100, tipoIva: 21 }],
  });

describeBd('D39: el rastro de gastos dice qué había antes y qué quedó', () => {
  beforeAll(async () => {
    e = await empresaDePrueba('d39-g', { planContable: true });
    userId = (await prisma.membership.findFirstOrThrow({ where: { companyId: e.id }, select: { userId: true } })).userId;
    const siete = String(3000000 + (Date.now() % 6999999)).slice(0, 7);
    prov = (await prisma.supplier.create({ data: { companyId: e.id, nombreFiscal: 'Suministros Levante SL', nifCif: `B${siete}${controlCif(siete).cifra}` } })).id;
  }, 120_000);

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    await e.limpiar();
  }, 120_000);

  describe('corregir una factura', () => {
    it('anota importes, número y vencimiento de antes y de después; lo que no cambia no sale; el texto libre, solo por nombre', async () => {
      const a = await e.pide('post', '/expense-invoices', cuerpo());
      expect(a.status).toBe(201);
      const id = a.body.data.id as string;
      const r = await e.pide('put', `/expense-invoices/${id}`, cuerpo({
        numeroFacturaProveedor: 'S-101',
        fechaVencimiento: '2027-04-15',
        observaciones: 'Luz del local de Ana',
        lineas: [{ descripcion: 'Luz de febrero (corregida)', cantidad: 1, precioUnitario: 800, tipoIva: 21 }],
      }));
      expect(r.status).toBe(200);

      const filas = await filasDe('EDITAR_FACTURA_GASTO', id);
      expect(filas).toHaveLength(1);
      expect(filas[0]).toMatchObject({ userId, resourceType: 'ExpenseInvoice' });
      const meta = filas[0].meta as Record<string, any>;
      // Lo de siempre sigue estando.
      expect(meta.asientoAnterior).toEqual(expect.any(String));
      expect(meta.asientoNuevo).toEqual(expect.any(String));
      expect(meta.asientoNuevo).not.toBe(meta.asientoAnterior);
      const linea = (precio: number, iva: number) => ({
        cantidad: 1,
        precioUnitario: precio,
        baseLine: precio,
        tipoIva: 21,
        ivaImporte: iva,
        tipoRetencion: 0,
        retencionImporte: 0,
        accountCode: null,
        porcentajeDeducible: 100,
        baseImportacion: null,
      });
      expect(meta.cambios).toEqual({
        numeroFacturaProveedor: { antes: 'S-100', despues: 'S-101' },
        fechaVencimiento: { antes: '2027-03-12', despues: '2027-04-15' },
        baseTotal: { antes: 1000, despues: 800 },
        ivaTotal: { antes: 210, despues: 168 },
        totalFactura: { antes: 1210, despues: 968 },
        lineas: { antes: [linea(1000, 210)], despues: [linea(800, 168)] },
      });
      expect(meta.camposSinDetalle).toEqual(['lineas.descripcion', 'observaciones']);
      // Ni las observaciones ni la descripción de las líneas quedan escritas en el rastro.
      const texto = JSON.stringify(meta);
      expect(texto).not.toContain('Juan');
      expect(texto).not.toContain('Ana');
      expect(texto).not.toContain('Luz de febrero');
    });

    it('un borrador del lector corregido deja también el antes y el después', async () => {
      const alta = await registrarGasto(e.id, cuerpo({ numeroFacturaProveedor: 'L-1', observaciones: undefined }), { contabilizar: 'DRAFT', userId });
      const r = await e.pide('put', `/expense-invoices/${alta.factura.id}`, cuerpo({ numeroFacturaProveedor: 'L-1', observaciones: undefined, fechaEmision: '2027-02-11' }));
      expect(r.status).toBe(200);
      const filas = await filasDe('EDITAR_FACTURA_GASTO', alta.factura.id);
      expect(filas).toHaveLength(1);
      const meta = filas[0].meta as Record<string, any>;
      expect(meta.cambios).toEqual({ fechaEmision: { antes: '2027-02-10', despues: '2027-02-11' } });
      expect(meta.camposSinDetalle).toBeUndefined();
    });
  });

  describe('cambiar el estado a mano', () => {
    it('deja una fila con el estado de antes y el de después', async () => {
      const f = await anterior('DA');
      const r = await patchEstado(f.id, 'CONFIRMED');
      expect(r.status).toBe(200);
      const filas = await filasDe('CAMBIAR_ESTADO_FACTURA_GASTO', f.id);
      expect(filas).toHaveLength(1);
      expect(filas[0]).toMatchObject({ userId, companyId: e.id, resourceType: 'ExpenseInvoice' });
      expect(filas[0].meta).toEqual({ antes: 'PENDING', despues: 'CONFIRMED' });
      // Pedir el mismo estado que ya tiene no añade otra fila.
      expect((await patchEstado(f.id, 'CONFIRMED')).status).toBe(200);
      expect(await filasDe('CAMBIAR_ESTADO_FACTURA_GASTO', f.id)).toHaveLength(1);
    });

    it('si el rastro no se puede grabar, el estado no cambia', async () => {
      const f = await anterior('DB');
      const espia = jest.spyOn(auditoria, 'registrarAuditoriaEnTransaccion').mockRejectedValue(new Error('corte al grabar el rastro'));
      const r = await patchEstado(f.id, 'CONFIRMED');
      expect(espia).toHaveBeenCalled();
      expect(r.status).toBeGreaterThanOrEqual(500);
      espia.mockRestore();
      expect((await prisma.expenseInvoice.findUniqueOrThrow({ where: { id: f.id } })).estado).toBe('PENDING');
      expect(await filasDe('CAMBIAR_ESTADO_FACTURA_GASTO', f.id)).toHaveLength(0);
    });

    it('G1-03: si otra operación la contabiliza mientras tanto, espera a que acabe y no pisa su estado', async () => {
      const f = await anterior('DD');
      let avisar = (): void => undefined;
      const cambiada = new Promise<void>((ok) => { avisar = ok; });
      // La otra operación tiene la factura cambiada a contabilizada y aún sin confirmar cuando llega el cambio a mano.
      const otra = prisma.$transaction(async (tx) => {
        await tx.expenseInvoice.update({ where: { id: f.id }, data: { estado: 'ACCOUNTED' } });
        avisar();
        await new Promise((ok) => setTimeout(ok, 1500));
      }, { timeout: 20_000 });
      await Promise.race([cambiada, otra]);
      const [r] = await Promise.all([patchEstado(f.id, 'CONFIRMED'), otra]);
      expect(r.status).toBe(409);
      expect((await prisma.expenseInvoice.findUniqueOrThrow({ where: { id: f.id } })).estado).toBe('ACCOUNTED');
      expect(await filasDe('CAMBIAR_ESTADO_FACTURA_GASTO', f.id)).toHaveLength(0);
    });

    it('los rechazos de siempre no dejan fila', async () => {
      const f = await anterior('DC');
      expect((await patchEstado(f.id, 'ACCOUNTED')).status).toBe(400);
      const contabilizada = await e.pide('post', '/expense-invoices', cuerpo({ numeroFacturaProveedor: 'S-200' }));
      expect((await patchEstado(contabilizada.body.data.id, 'CONFIRMED')).status).toBe(409);
      expect((await patchEstado('no-existe', 'CONFIRMED')).status).toBe(404);
      expect(await prisma.auditLog.count({ where: { companyId: e.id, action: 'CAMBIAR_ESTADO_FACTURA_GASTO', resourceId: { in: [f.id, contabilizada.body.data.id, 'no-existe'] } } })).toBe(0);
    });
  });
});
