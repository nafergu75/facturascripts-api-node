/**
 * Bloque 7, C1 — S1, producto de otra empresa (PR 19). El rechazo al crear y al editar
 * ya tenia prueba; aqui lo que quedo sin ella:
 *  - las excepciones: una factura guardada ANTES del arreglo puede llevar un producto que
 *    no es del catalogo de la empresa, y se tiene que poder rectificar, corregir en
 *    borrador y duplicar; pero la excepcion solo vale para ESE producto, no abre la puerta
 *    a otros;
 *  - al borrar un producto, las facturas que cuentan son las de SU empresa: que otra
 *    empresa lo tenga en una linea antigua no impide borrarlo.
 *
 * Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { randomBytes } from 'crypto';
import { prisma } from '../config/database';
import { asegurarPlanContableEmpresa } from '../services/chart-of-accounts.service';
import { incomeInvoicesService } from '../services/income-invoices.service';
import { productosService } from '../services/productos.service';
import type { HttpError } from '../utils/http-errors';
import { borrarEmpresas } from './b7-c1-limpieza';

const E = `b7c1-s1-${Date.now()}-${randomBytes(3).toString('hex')}`;
const OTRA = `${E}-otra`;
let customerId: string;
let propio: string;
let ajeno: string;
let ajeno2: string;
let ajeno3: string;

async function error(p: Promise<unknown>): Promise<HttpError> {
  try {
    await p;
  } catch (e) {
    return e as HttpError;
  }
  throw new Error('No ha fallado');
}

const linea = (productoServicioId: string, precioUnitario = 10) => ({ descripcion: 'Azulejo', cantidad: 1, precioUnitario, tipoIva: 21, productoServicioId });
const venta = (productoServicioId: string, borrador = false) =>
  incomeInvoicesService.crearIngreso({ companyId: E, customer: { id: customerId }, fechaEmision: '2026-04-01', fechaVencimiento: '2099-12-31', borrador, lineas: [linea(productoServicioId)] });
const productosDe = async (invoiceId: string) => (await prisma.incomeInvoiceLine.findMany({ where: { invoiceId } })).map((l) => l.productoServicioId);
/** Como quedaban las lineas antes del arreglo: con el producto que llegara, fuera de quien fuera. */
const comoAntesDelArreglo = (invoiceId: string, productoServicioId: string) => prisma.incomeInvoiceLine.updateMany({ where: { invoiceId }, data: { productoServicioId } });
const bloque = (originalId: string) => ({ ticket: false, forma: 'I', motivo: 'DEVOLUCION', explicacion: 'Devolución', originales: [{ id: originalId }] });
const abono = (originalId: string, productoServicioId: string) =>
  incomeInvoicesService.crearIngreso({ companyId: E, customer: {}, borrador: true, lineas: [linea(productoServicioId, -10)], rectificativa: bloque(originalId) } as unknown as Parameters<typeof incomeInvoicesService.crearIngreso>[0]);
const CATALOGO = { statusCode: 400, message: expect.stringMatching(/Línea 1.*catálogo/) };

beforeAll(async () => {
  for (const id of [E, OTRA]) {
    await prisma.company.create({ data: { id, name: `Empresa ${id}`, fsBaseUrl: 'http://localhost', fsApiKeyEnc: 'k' } });
    await prisma.legalConfig.create({ data: { companyId: id, denominacion: `Empresa ${id}`, nif: 'B10000008' } });
  }
  await asegurarPlanContableEmpresa(E);
  customerId = (await prisma.customer.create({ data: { companyId: E, nombreFiscal: 'Azulejos Peña SL', nifCif: 'B20000006' } })).id;
  propio = (await prisma.product.create({ data: { companyId: E, referencia: 'P1' } })).id;
  [ajeno, ajeno2, ajeno3] = await Promise.all(['A1', 'A2', 'A3'].map(async (referencia) => (await prisma.product.create({ data: { companyId: OTRA, referencia } })).id));
}, 90_000);

afterAll(async () => {
  await borrarEmpresas([E, OTRA]);
}, 60_000);

describe('facturas de antes del arreglo con un producto que no es del catálogo', () => {
  let vieja: string;
  let rectificativa: string;

  beforeAll(async () => {
    vieja = (await venta(propio)).id;
    await comoAntesDelArreglo(vieja, ajeno);
  });

  it('se puede rectificar con ese mismo producto, pero no con otro de la otra empresa', async () => {
    expect(await error(abono(vieja, ajeno2))).toMatchObject(CATALOGO);
    const r = await abono(vieja, ajeno);
    rectificativa = r.id;
    expect(await productosDe(r.id)).toEqual([ajeno]);
  });

  it('el borrador de la rectificativa se puede corregir con lo que ya llevaba, pero no con otro', async () => {
    // El borrador se guardo antes del arreglo con un producto que no es ni de la empresa ni de la original.
    await comoAntesDelArreglo(rectificativa, ajeno2);
    const cambio = (productoServicioId: string) =>
      incomeInvoicesService.actualizarBorrador(E, rectificativa, { lineas: [linea(productoServicioId, -5)], rectificativa: bloque(vieja) } as never);
    expect(await error(cambio(ajeno3))).toMatchObject(CATALOGO);
    await cambio(ajeno2);
    expect(await productosDe(rectificativa)).toEqual([ajeno2]);
    const guardada = await prisma.incomeInvoiceLine.findFirstOrThrow({ where: { invoiceId: rectificativa } });
    expect(Number(guardada.precioUnitario)).toBe(-5);
  });

  // B7-C3-01: la copia es un documento NUEVO: conserva la linea, sin el enlace al producto de otra empresa.
  it('se puede duplicar: la copia sale con sus líneas, sin el enlace al producto ajeno', async () => {
    const copia = await incomeInvoicesService.duplicar(E, vieja);
    expect(copia.id).not.toBe(vieja);
    expect(await productosDe(copia.id)).toEqual([null]);
    expect(await prisma.incomeInvoiceLine.count({ where: { invoiceId: copia.id } })).toBe(1);
  });

  it('un borrador de factura de antes se puede guardar con lo que ya llevaba, pero no con otro', async () => {
    const b = (await venta(propio, true)).id;
    await comoAntesDelArreglo(b, ajeno);
    const cambio = (productoServicioId: string) => incomeInvoicesService.actualizarBorrador(E, b, { lineas: [linea(productoServicioId, 12)] } as never);
    expect(await error(cambio(ajeno2))).toMatchObject(CATALOGO);
    await cambio(ajeno);
    expect(await productosDe(b)).toEqual([ajeno]);
    const guardada = await prisma.incomeInvoiceLine.findFirstOrThrow({ where: { invoiceId: b } });
    expect(Number(guardada.precioUnitario)).toBe(12);
  });
});

describe('borrar un producto: solo cuentan las facturas de su empresa', () => {
  it('usado solo en una línea antigua de OTRA empresa: se borra; usado en una factura propia: se da de baja', async () => {
    const deOtra = (await prisma.product.create({ data: { companyId: OTRA, referencia: 'BORRAR-1' } })).id;
    const usado = (await prisma.product.create({ data: { companyId: E, referencia: 'USADO-1' } })).id;
    // Una factura de E con el producto de OTRA (de antes del arreglo) y otra con uno suyo.
    const antigua = (await venta(propio)).id;
    await comoAntesDelArreglo(antigua, deOtra);
    await venta(usado);
    expect(await prisma.incomeInvoiceLine.count({ where: { productoServicioId: deOtra } })).toBe(1);

    await productosService.remove(OTRA, deOtra);
    expect(await prisma.product.count({ where: { id: deOtra } })).toBe(0);

    await productosService.remove(E, usado);
    expect(await prisma.product.findUniqueOrThrow({ where: { id: usado } })).toMatchObject({ bloqueado: true });
  });
});
