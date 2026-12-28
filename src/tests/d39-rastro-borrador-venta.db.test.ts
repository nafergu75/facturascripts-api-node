/**
 * D39 (ventas): al modificar o duplicar un borrador de venta queda anotado qué había
 * antes y qué quedó, y la anotación va DENTRO de la transacción de la operación
 * (patrón D37): si el rastro no se puede grabar, el borrador no cambia ni nace la copia.
 *
 *  - PUT /income-invoices/:id de un borrador: MODIFICAR_BORRADOR_FACTURA, con `antes` y
 *    `despues` (cabecera fiscal, totales y líneas). De una proforma: MODIFICAR_PROFORMA.
 *    También el borrador de una rectificativa con su bloque.
 *  - POST /income-invoices/:id/duplicar: DUPLICAR_FACTURA_INGRESO sobre la copia, con la
 *    original (id, número y total) y los datos de la copia.
 *
 * Por la ruta HTTP real. Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, jest } from '@jest/globals';
import { prisma } from '../config/database';
import * as auditoria from '../services/auditoria.service';
import { BD_DE_PRUEBAS, empresaDePrueba, linea, type EmpresaDePrueba } from './b9-ayuda-ventas';

const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

let e: EmpresaDePrueba;
let userId: string;

async function creada(cuerpo: Record<string, unknown> = {}): Promise<any> {
  const r = await e.pide('post', '/income-invoices', { customer: { id: e.clienteId }, lineas: [linea(100)], ...cuerpo });
  expect(r.status).toBe(201);
  return r.body.data.invoice;
}

const filas = (action: string, resourceId: string) => prisma.auditLog.findMany({ where: { companyId: e.id, action, resourceId } });
const rastroRoto = () => jest.spyOn(auditoria, 'registrarAuditoriaEnTransaccion').mockRejectedValue(new Error('corte al grabar el rastro'));

/** Lo que una operación deshecha no puede mover. */
async function foto() {
  const [facturas, series, rastro] = await Promise.all([
    prisma.incomeInvoice.findMany({
      where: { companyId: e.id },
      select: { id: true, estadoDocumento: true, numero: true, totalFactura: true, updatedAt: true, lineas: { select: { descripcion: true, precioUnitario: true }, orderBy: { id: 'asc' } } },
      orderBy: { id: 'asc' },
    }),
    prisma.invoiceSeries.findMany({ where: { companyId: e.id }, select: { codigo: true, ultimoNumero: true }, orderBy: { codigo: 'asc' } }),
    prisma.auditLog.count({ where: { companyId: e.id, resourceType: 'INCOME_INVOICE' } }),
  ]);
  return JSON.parse(JSON.stringify({ facturas, series, rastro }));
}

async function unaFila(action: string, resourceId: string): Promise<Record<string, any>> {
  const f = await filas(action, resourceId);
  expect(f).toHaveLength(1);
  expect(f[0]).toMatchObject({ userId, companyId: e.id, resourceType: 'INCOME_INVOICE' });
  return f[0].meta as Record<string, any>;
}

describeBd('D39: modificar y duplicar un borrador de venta dejan rastro con el antes y el después', () => {
  beforeAll(async () => {
    e = await empresaDePrueba('d39-v');
    userId = (await prisma.membership.findFirstOrThrow({ where: { companyId: e.id }, select: { userId: true } })).userId;
  }, 120_000);

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    await e.limpiar();
  }, 120_000);

  it('modificar un borrador: una fila MODIFICAR_BORRADOR_FACTURA con lo que había y lo que quedó', async () => {
    const b = await creada({ borrador: true });

    const r = await e.pide('put', `/income-invoices/${b.id}`, { lineas: [{ ...linea(50), descripcion: 'Servicio rebajado' }] });

    expect(r.status).toBe(200);
    const meta = await unaFila('MODIFICAR_BORRADOR_FACTURA', b.id);
    expect(meta.antes).toMatchObject({ cliente: e.clienteId, base: 100, iva: 21, total: 121, lineas: [{ cantidad: 1, precioUnitario: 100, tipoIva: 21 }] });
    expect(meta.despues).toMatchObject({ cliente: e.clienteId, base: 50, iva: 10.5, total: 60.5, lineas: [{ cantidad: 1, precioUnitario: 50, tipoIva: 21 }] });
    expect(meta.antes.lineas).toHaveLength(1);
    expect(meta.despues.lineas).toHaveLength(1);
    expect(meta.camposSinDetalle).toEqual(['lineas.descripcion']);
  });

  it('modificar solo la cabecera (la fecha): el antes y el después la recogen', async () => {
    const b = await creada({ borrador: true, fechaEmision: '2026-03-01' });

    expect((await e.pide('put', `/income-invoices/${b.id}`, { fechaEmision: '2026-03-15' })).status).toBe(200);

    const meta = await unaFila('MODIFICAR_BORRADOR_FACTURA', b.id);
    expect(meta.antes).toMatchObject({ fechaEmision: '2026-03-01', total: 121 });
    expect(meta.despues).toMatchObject({ fechaEmision: '2026-03-15', total: 121 });
  });

  it('modificar una proforma: MODIFICAR_PROFORMA, con su número', async () => {
    const p = await creada({ proforma: true });

    expect((await e.pide('put', `/income-invoices/${p.id}`, { lineas: [linea(200)] })).status).toBe(200);

    const meta = await unaFila('MODIFICAR_PROFORMA', p.id);
    expect(meta).toMatchObject({ numeroCompleto: p.numeroCompleto, antes: { total: 121 }, despues: { total: 242 } });
    expect(await filas('MODIFICAR_BORRADOR_FACTURA', p.id)).toHaveLength(0);
  });

  it('modificar el borrador de una rectificativa con su bloque: también queda el antes y el después', async () => {
    const original = await creada();
    const bloque = { ticket: false, forma: 'I', motivo: 'DEVOLUCION', explicacion: 'Devuelve parte', originales: [{ id: original.id }] };
    const rect = await creada({ borrador: true, lineas: [linea(-10)], rectificativa: bloque });

    const r = await e.pide('put', `/income-invoices/${rect.id}`, { lineas: [linea(-20)], rectificativa: bloque });

    expect(r.status).toBe(200);
    const meta = await unaFila('MODIFICAR_BORRADOR_FACTURA', rect.id);
    expect(meta.antes).toMatchObject({ total: -12.1, lineas: [{ precioUnitario: -10 }] });
    expect(meta.despues).toMatchObject({ total: -24.2, lineas: [{ precioUnitario: -20 }] });
  });

  it('cambiar la factura que rectifica, la forma y el motivo: el antes lleva los de antes y el después los nuevos', async () => {
    const o1 = await creada();
    const o2 = await creada();
    const bloque = (id: string, motivo: string, explicacion: string) => ({ ticket: false, forma: 'I', motivo, explicacion, originales: [{ id }] });
    const rect = await creada({ borrador: true, lineas: [linea(-10)], rectificativa: bloque(o1.id, 'DEVOLUCION', 'Devuelve parte') });

    const r = await e.pide('put', `/income-invoices/${rect.id}`, { rectificativa: bloque(o2.id, 'DESCUENTO', 'Descuento de Persona Inventada') });

    expect(r.status).toBe(200);
    const meta = await unaFila('MODIFICAR_BORRADOR_FACTURA', rect.id);
    expect(meta.antes.rectificativa).toMatchObject({ forma: 'I', motivo: 'DEVOLUCION', originales: [{ id: o1.id }], periodo: null });
    expect(meta.despues.rectificativa).toMatchObject({ forma: 'I', motivo: 'DESCUENTO', originales: [{ id: o2.id }], periodo: null });
    // La explicación es texto libre: solo consta que cambió.
    expect(meta.camposSinDetalle).toEqual(['motivoRectificacion']);
    expect(JSON.stringify(meta)).not.toContain('Persona Inventada');
  });

  it('cambiar la causa de exención, la referencia legal, la forma de pago y la descripción de la operación: constan', async () => {
    const b = await creada({
      borrador: true,
      lineas: [linea(100, 0)],
      tipoOperacion: 'EXENTA',
      causaExencion: 'E1',
      referenciaLegal: 'Art. 20 LIVA',
      formaPago: 'TRANSFERENCIA',
      descripcionOperacion: 'Clases',
    });

    const r = await e.pide('put', `/income-invoices/${b.id}`, { causaExencion: 'E6', referenciaLegal: 'Art. 26 LIVA', formaPago: 'CONTADO', descripcionOperacion: 'Clases a Persona Inventada' });

    expect(r.status).toBe(200);
    const meta = await unaFila('MODIFICAR_BORRADOR_FACTURA', b.id);
    expect(meta.antes).toMatchObject({ causaExencion: 'E1', referenciaLegal: 'Art. 20 LIVA', formaPago: 'TRANSFERENCIA' });
    expect(meta.despues).toMatchObject({ causaExencion: 'E6', referenciaLegal: 'Art. 26 LIVA', formaPago: 'CONTADO' });
    // Texto libre: solo consta que cambió.
    expect(meta.camposSinDetalle).toEqual(['descripcionOperacion']);
    expect(JSON.stringify(meta)).not.toContain('Persona Inventada');
  });

  it('la descripción de las líneas y las observaciones (texto libre) no se copian al rastro: si cambian, consta solo su nombre', async () => {
    const texto = 'Tratamiento de Persona Inventada, DNI 00000000T';
    const b = await creada({ borrador: true, lineas: [{ ...linea(100), descripcion: texto }] });

    // Solo el precio: los números de la línea, sin su descripción.
    expect((await e.pide('put', `/income-invoices/${b.id}`, { lineas: [{ ...linea(90), descripcion: texto }] })).status).toBe(200);
    const meta = await unaFila('MODIFICAR_BORRADOR_FACTURA', b.id);
    expect(meta).toMatchObject({ antes: { lineas: [{ precioUnitario: 100 }] }, despues: { lineas: [{ precioUnitario: 90 }] } });
    expect(JSON.stringify(meta)).not.toMatch(/00000000T|Persona Inventada/);
    expect(meta).not.toHaveProperty('camposSinDetalle');

    // Los textos: constan por su nombre.
    const r = await e.pide('put', `/income-invoices/${b.id}`, { lineas: [{ ...linea(90), descripcion: `${texto}, segunda sesión` }], observaciones: 'Paga Persona Inventada' });
    expect(r.status).toBe(200);
    const todas = await filas('MODIFICAR_BORRADOR_FACTURA', b.id);
    expect(todas).toHaveLength(2);
    expect(JSON.stringify(todas.map((f) => f.meta))).not.toMatch(/00000000T|Persona Inventada/);
    expect(todas.map((f) => (f.meta as Record<string, unknown>).camposSinDetalle)).toContainEqual(['observaciones', 'lineas.descripcion']);
  });

  it('con más de 200 líneas el rastro guarda solo cuántas hay', async () => {
    const muchas = (precio: number) => Array.from({ length: 201 }, () => linea(precio));
    const b = await creada({ borrador: true, lineas: muchas(1) });

    expect((await e.pide('put', `/income-invoices/${b.id}`, { lineas: muchas(2) })).status).toBe(200);

    const meta = await unaFila('MODIFICAR_BORRADOR_FACTURA', b.id);
    expect(meta).toMatchObject({ antes: { base: 201, lineas: { numeroDeLineas: 201 } }, despues: { base: 402, lineas: { numeroDeLineas: 201 } } });
  });

  it('duplicar: una fila DUPLICAR_FACTURA_INGRESO sobre la copia, con la original', async () => {
    const original = await creada();

    const r = await e.pide('post', `/income-invoices/${original.id}/duplicar`, {});

    expect(r.status).toBe(201);
    const copia = r.body.data.invoice;
    const meta = await unaFila('DUPLICAR_FACTURA_INGRESO', copia.id);
    expect(meta).toMatchObject({ origen: { id: original.id, numeroCompleto: original.numeroCompleto, total: 121 }, total: 121, cliente: e.clienteId });
    // La copia no deja además la fila del alta normal.
    expect(await filas('CREAR_FACTURA_INGRESO', copia.id)).toHaveLength(0);
  });

  describe('si el rastro no se puede grabar, la operación se deshace', () => {
    it('modificar un borrador: conserva sus líneas y su fecha de cambio', async () => {
      const b = await creada({ borrador: true });
      const antes = await foto();
      const espia = rastroRoto();

      const r = await e.pide('put', `/income-invoices/${b.id}`, { lineas: [linea(50)] });

      expect(espia).toHaveBeenCalled();
      expect(r.status).toBeGreaterThanOrEqual(500);
      espia.mockRestore();
      expect(await foto()).toEqual(antes);
    });

    it('modificar el borrador de una rectificativa: no cambia', async () => {
      const original = await creada();
      const bloque = { ticket: false, forma: 'I', motivo: 'DEVOLUCION', explicacion: 'Devuelve parte', originales: [{ id: original.id }] };
      const rect = await creada({ borrador: true, lineas: [linea(-10)], rectificativa: bloque });
      const antes = await foto();
      const espia = rastroRoto();

      const r = await e.pide('put', `/income-invoices/${rect.id}`, { lineas: [linea(-20)], rectificativa: bloque });

      expect(espia).toHaveBeenCalled();
      expect(r.status).toBeGreaterThanOrEqual(500);
      espia.mockRestore();
      expect(await foto()).toEqual(antes);
    });

    it('duplicar una factura y una proforma: no nace la copia ni avanza la serie de proformas', async () => {
      const f = await creada();
      const p = await creada({ proforma: true });
      const antes = await foto();
      const espia = rastroRoto();

      const r1 = await e.pide('post', `/income-invoices/${f.id}/duplicar`, {});
      const r2 = await e.pide('post', `/income-invoices/${p.id}/duplicar`, {});

      expect(espia).toHaveBeenCalledTimes(2);
      expect(r1.status).toBeGreaterThanOrEqual(500);
      expect(r2.status).toBeGreaterThanOrEqual(500);
      espia.mockRestore();
      expect(await foto()).toEqual(antes);
    });
  });
});
