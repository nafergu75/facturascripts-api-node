/**
 * D37a (ventas): el rastro de auditoría de las operaciones de facturas de venta se
 * graba DENTRO de la transacción de la operación. Antes lo escribía el controlador,
 * después y aparte: si esa escritura fallaba, la factura quedaba emitida (con su número
 * gastado) sin rastro de quién lo hizo.
 *
 *  A) si el rastro no se puede grabar, la operación se deshace entera;
 *  B) en el caso normal queda UNA sola fila por operación, con la misma acción y el
 *     mismo detalle que escribía el controlador (calculado aquí desde la respuesta).
 *
 * Solo las operaciones que ya se auditaban. Editar y duplicar un borrador llevan su
 * propio rastro desde D39 (d39-rastro-borrador-venta.db.test.ts). Sin líneas en negativo
 * fuera de una rectificativa (D1).
 *
 * Por la ruta HTTP real. Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, jest } from '@jest/globals';
import { prisma } from '../config/database';
import * as auditoria from '../services/auditoria.service';
import { BD_DE_PRUEBAS, empresaDePrueba, linea, type EmpresaDePrueba, type Respuesta } from './b9-ayuda-ventas';

const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

let e: EmpresaDePrueba;
let userId: string;

const ACCIONES = [
  'CREAR_FACTURA_INGRESO',
  'CREAR_PROFORMA',
  'EMITIR_FACTURA_INGRESO',
  'CREAR_FACTURA_RECTIFICATIVA',
  'BORRAR_BORRADOR_FACTURA',
  'BORRAR_PROFORMA',
  'PASAR_PROFORMA_A_FACTURA',
  'RECHAZAR_PROFORMA',
  'CAMBIAR_ESTADO_FACTURA_INGRESO',
];

const alta = (cuerpo: Record<string, unknown> = {}) => e.pide('post', '/income-invoices', { customer: { id: e.clienteId }, lineas: [linea(100)], ...cuerpo });

async function creada(cuerpo: Record<string, unknown> = {}): Promise<any> {
  const r = await alta(cuerpo);
  expect(r.status).toBe(201);
  return r.body.data.invoice;
}

/** Todo lo que una operación deshecha no puede mover: facturas, contadores de serie y rastro. */
async function foto() {
  const [facturas, series, rastro] = await Promise.all([
    prisma.incomeInvoice.findMany({
      where: { companyId: e.id },
      select: { id: true, estadoDocumento: true, estado: true, numero: true, esRectificativa: true, proformaId: true },
      orderBy: { id: 'asc' },
    }),
    prisma.invoiceSeries.findMany({ where: { companyId: e.id }, select: { codigo: true, ultimoNumero: true }, orderBy: { codigo: 'asc' } }),
    prisma.auditLog.count({ where: { companyId: e.id, action: { in: ACCIONES } } }),
  ]);
  return { facturas, series, rastro };
}

/** PATCH /:id/status. La ayuda de ventas no declara el verbo patch, pero lo pasa tal cual a supertest. */
const cambiarEstado = (id: string, estado: string): Promise<Respuesta> => e.pide('patch' as never, `/income-invoices/${id}/status`, { estado });

const filas = (action: string, resourceId: string) => prisma.auditLog.findMany({ where: { companyId: e.id, action, resourceId } });
const comoJson = (v: unknown) => JSON.parse(JSON.stringify(v));

/** El detalle que escribía el controlador, desde la respuesta de la ruta. */
const metaDivisa = (f: any) => ({ total: f.totalFactura, moneda: f.moneda, totalDoc: f.totalFacturaDoc, tipoCambio: f.tipoCambio, fuente: f.fuenteTipoCambio });
function metaRectificativa(f: any) {
  const r = f.rectificativa;
  if (!f.esRectificativa || !r) return {};
  return {
    rectificativa: {
      tipoFactura: f.tipoFactura,
      forma: r.forma,
      motivo: r.motivo,
      originales: r.originales.map((o: any) => (o.id ? { id: o.id, numero: o.numeroCompleto } : { numero: o.numeroCompleto, fecha: o.fecha, partidaId: o.partidaId })),
      periodo: r.periodo,
    },
  };
}
const metaAlta = (f: any) => ({ numeroCompleto: f.numeroCompleto, ...metaDivisa(f), cliente: f.customerId, tipoOperacion: f.tipoOperacion ?? null, ...metaRectificativa(f) });

async function esperaUnaFila(action: string, resourceId: string, meta: unknown): Promise<void> {
  const f = await filas(action, resourceId);
  expect(f).toHaveLength(1);
  expect(f[0]).toMatchObject({ userId, companyId: e.id, resourceType: 'INCOME_INVOICE' });
  expect(f[0].meta ?? undefined).toEqual(meta === undefined ? undefined : comoJson(meta));
}

describeBd('D37a: el rastro de las facturas de venta va en la transacción de la operación', () => {
  beforeAll(async () => {
    e = await empresaDePrueba('d37a-v');
    userId = (await prisma.membership.findFirstOrThrow({ where: { companyId: e.id }, select: { userId: true } })).userId;
  }, 120_000);

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    await e.limpiar();
  }, 120_000);

  describe('A) si el rastro no se puede grabar, la operación se deshace', () => {
    const rastroRoto = () => jest.spyOn(auditoria, 'registrarAuditoriaEnTransaccion').mockRejectedValue(new Error('corte al grabar el rastro'));

    /** Prepara (con el rastro bien), rompe el rastro, hace la operación y exige que no haya cambiado nada. */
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

    it('emitir directamente: no queda la factura ni se gasta el número', async () => {
      await seDeshace(async () => null, () => alta());
    });

    it('guardar un borrador: no queda', async () => {
      await seDeshace(async () => null, () => alta({ borrador: true }));
    });

    it('guardar una proforma: no queda ni avanza su serie', async () => {
      await seDeshace(async () => null, () => alta({ proforma: true }));
    });

    it('emitir un borrador: sigue en borrador, sin número', async () => {
      await seDeshace(
        () => creada({ borrador: true }),
        (b) => e.pide('post', `/income-invoices/${b.id}/finalizar`, {}),
      );
    });

    it('rectificar una emitida: no queda la rectificativa ni se gasta el número', async () => {
      await seDeshace(
        () => creada(),
        (f) => e.pide('post', `/income-invoices/${f.id}/credit-note`, { motivo: 'Se anula la operación' }),
      );
    });

    it('borrar un borrador: sigue ahí', async () => {
      await seDeshace(
        () => creada({ borrador: true }),
        (b) => e.pide('delete', `/income-invoices/${b.id}`),
      );
    });

    it('borrar una proforma: sigue ahí y su serie no retrocede', async () => {
      await seDeshace(
        () => creada({ proforma: true }),
        (p) => e.pide('delete', `/income-invoices/${p.id}`),
      );
    });

    it('pasar una proforma a factura: sigue pendiente y no nace el borrador', async () => {
      await seDeshace(
        () => creada({ proforma: true }),
        (p) => e.pide('post', `/income-invoices/${p.id}/pasar-a-factura`, {}),
      );
    });

    it('rechazar una proforma: sigue pendiente', async () => {
      await seDeshace(
        () => creada({ proforma: true }),
        (p) => e.pide('post', `/income-invoices/${p.id}/rechazar`, {}),
      );
    });

    it('cambiar el estado de cobro de una emitida (a vencida): no cambia', async () => {
      await seDeshace(
        () => creada(),
        (f) => cambiarEstado(f.id, 'OVERDUE'),
      );
    });
  });

  describe('B) con el rastro bien: una sola fila por operación, con el detalle de siempre', () => {
    it('emitir directamente: CREAR_FACTURA_INGRESO', async () => {
      const f = await creada();
      expect(f.estadoDocumento).toBe('FINAL');
      await esperaUnaFila('CREAR_FACTURA_INGRESO', f.id, metaAlta(f));
    });

    it('guardar un borrador (CREAR_FACTURA_INGRESO) y emitirlo (EMITIR_FACTURA_INGRESO)', async () => {
      const b = await creada({ borrador: true });
      await esperaUnaFila('CREAR_FACTURA_INGRESO', b.id, metaAlta(b));

      const r = await e.pide('post', `/income-invoices/${b.id}/finalizar`, {});
      expect(r.status).toBe(200);
      const f = r.body.data.invoice;
      await esperaUnaFila('EMITIR_FACTURA_INGRESO', f.id, { numeroCompleto: f.numeroCompleto, ...metaDivisa(f), tipoOperacion: f.tipoOperacion ?? null, ...metaRectificativa(f) });
      // El alta del borrador no se repite al emitir.
      expect(await filas('CREAR_FACTURA_INGRESO', b.id)).toHaveLength(1);
    });

    it('rectificar una emitida: CREAR_FACTURA_RECTIFICATIVA, con la original y el bloque de la rectificativa', async () => {
      const original = await creada();
      const r = await e.pide('post', `/income-invoices/${original.id}/credit-note`, { motivo: 'Se anula la operación' });
      expect(r.status).toBe(201);
      const rect = r.body.data.invoice;
      expect(rect.rectificativa?.originales?.[0]?.id).toBe(original.id);
      await esperaUnaFila('CREAR_FACTURA_RECTIFICATIVA', rect.id, { original: original.id, numeroCompleto: rect.numeroCompleto, ...metaDivisa(rect), ...metaRectificativa(rect) });
      // La rectificativa no deja además la fila del alta normal.
      expect(await filas('CREAR_FACTURA_INGRESO', rect.id)).toHaveLength(0);
    });

    it('rectificativa emitida con su bloque por el alta: CREAR_FACTURA_INGRESO con el bloque', async () => {
      const original = await creada();
      const rect = await creada({
        lineas: [linea(-10)],
        rectificativa: { ticket: false, forma: 'I', motivo: 'DEVOLUCION', explicacion: 'Devuelve parte', originales: [{ id: original.id }] },
      });
      expect(metaRectificativa(rect)).toHaveProperty('rectificativa.originales.0.id', original.id);
      await esperaUnaFila('CREAR_FACTURA_INGRESO', rect.id, metaAlta(rect));
    });

    it('borrar un borrador: BORRAR_BORRADOR_FACTURA, sin detalle', async () => {
      const b = await creada({ borrador: true });
      expect((await e.pide('delete', `/income-invoices/${b.id}`)).status).toBe(200);
      await esperaUnaFila('BORRAR_BORRADOR_FACTURA', b.id, undefined);
    });

    it('proforma: CREAR_PROFORMA, RECHAZAR_PROFORMA y BORRAR_PROFORMA', async () => {
      const p = await creada({ proforma: true });
      await esperaUnaFila('CREAR_PROFORMA', p.id, metaAlta(p));

      const rechazada = await e.pide('post', `/income-invoices/${p.id}/rechazar`, {});
      expect(rechazada.status).toBe(200);
      await esperaUnaFila('RECHAZAR_PROFORMA', p.id, { numeroCompleto: p.numeroCompleto });

      const otra = await creada({ proforma: true });
      expect((await e.pide('delete', `/income-invoices/${otra.id}`)).status).toBe(200);
      await esperaUnaFila('BORRAR_PROFORMA', otra.id, { numeroCompleto: otra.numeroCompleto });
    });

    it('pasar una proforma a factura: PASAR_PROFORMA_A_FACTURA sobre la proforma, con la factura nueva', async () => {
      const p = await creada({ proforma: true });
      const r = await e.pide('post', `/income-invoices/${p.id}/pasar-a-factura`, {});
      expect(r.status).toBe(201);
      await esperaUnaFila('PASAR_PROFORMA_A_FACTURA', p.id, { facturaId: r.body.data.invoice.id });
      // El borrador que nace no deja fila de alta propia (como antes).
      expect(await filas('CREAR_FACTURA_INGRESO', r.body.data.invoice.id)).toHaveLength(0);
    });

    it('cambiar el estado de cobro (a vencida): CAMBIAR_ESTADO_FACTURA_INGRESO', async () => {
      const f = await creada();
      const r = await cambiarEstado(f.id, 'OVERDUE');
      expect(r.status).toBe(200);
      await esperaUnaFila('CAMBIAR_ESTADO_FACTURA_INGRESO', f.id, { nuevoEstado: 'OVERDUE', numeroCompleto: f.numeroCompleto });
    });

    it('editar y duplicar un borrador no repiten ninguna de estas filas: llevan las suyas (D39)', async () => {
      const b = await creada({ borrador: true });
      const antes = (await foto()).rastro;
      expect((await e.pide('put', `/income-invoices/${b.id}`, { lineas: [linea(50)] })).status).toBe(200);
      const copia = await e.pide('post', `/income-invoices/${b.id}/duplicar`, {});
      expect(copia.status).toBe(201);
      expect((await foto()).rastro).toBe(antes);
      // Desde D39 sí dejan rastro, con su propia acción (d39-rastro-borrador-venta.db.test.ts).
      expect(await filas('MODIFICAR_BORRADOR_FACTURA', b.id)).toHaveLength(1);
      expect(await filas('DUPLICAR_FACTURA_INGRESO', copia.body.data.invoice.id)).toHaveLength(1);
    });
  });
});
