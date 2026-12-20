/**
 * F5-04: con VERI*FACTU desactivado (o excluido) nadie comprobaba el NIF del
 * cliente al emitir: una F1 a «12345678A» se emitia. Ahora una factura completa
 * a un cliente de España exige un NIF valido, tambien al pasar un borrador a
 * factura. F2 sin destinatario, y extranjeros con sus propias reglas.
 *
 * Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { prisma } from '../config/database';
import { incomeInvoicesService, type CrearFacturaIngresoDTO } from '../services/income-invoices.service';
import { listarSeries } from '../services/series.service';
import type { HttpError } from '../utils/http-errors';
import { hoyEspana } from '../utils/fechas';

const E = `nif-destinatario-${Date.now()}`;
const HOY = hoyEspana();
const CODIGO = 'VERIFACTU_CLIENTE_SIN_NIF';
const c: Record<string, string> = {};

const linea = (precio: number) => ({ descripcion: 'Servicio', cantidad: 1, precioUnitario: precio, tipoIva: 21 });

function emitir(customer: Record<string, unknown>, extra: Partial<CrearFacturaIngresoDTO> = {}) {
  return incomeInvoicesService.crearIngreso({ companyId: E, customer, fechaEmision: '2026-09-01', lineas: [linea(100)], ...extra } as CrearFacturaIngresoDTO);
}
const a = (clave: string, extra: Partial<CrearFacturaIngresoDTO> = {}) => emitir({ id: c[clave] }, extra);

async function error(p: Promise<unknown>): Promise<HttpError> {
  try {
    await p;
  } catch (e) {
    return e as HttpError;
  }
  throw new Error('No ha fallado');
}

const estado = async () => ({
  facturas: await prisma.incomeInvoice.count({ where: { companyId: E } }),
  clientes: await prisma.customer.count({ where: { companyId: E } }),
  numeroA: (await prisma.invoiceSeries.findFirst({ where: { companyId: E, codigo: 'A' } }))?.ultimoNumero ?? null,
});

async function rechazada(p: Promise<unknown>, mensaje?: RegExp) {
  const antes = await estado();
  const e = await error(p);
  expect(e.statusCode).toBe(422);
  expect(e.details).toMatchObject({ codigo: CODIGO, campo: 'customer' });
  if (mensaje) expect(e.message).toMatch(mensaje);
  expect(await estado()).toEqual(antes);
}

beforeAll(async () => {
  await prisma.company.create({ data: { id: E, name: 'NIF destinatario SL', fsBaseUrl: 'http://localhost:8080', fsApiKeyEnc: 'k' } });
  await prisma.legalConfig.create({ data: { companyId: E, denominacion: 'NIF Destinatario SL', nif: 'B40000002' } });
  await prisma.ajustesFiscales.create({ data: { companyId: E, inicioEnApp: '2026-01-01' } });
  // Sin verifactuConfig: VERI*FACTU sin configurar, como en una empresa excluida.
  const clientes: Array<[string, string, string?]> = [
    ['bueno', 'B12345674'],
    ['letraMala', '12345678A'],
    ['cifMalo', 'B12345678'],
    ['conEs', 'ESB12345674'],
    ['nie', 'X1234567L'],
    ['particular', ''],
    ['frances', 'FR40303265045', 'FR'],
    ['usa', '12-3456789', 'US'],
    ['rectificable', '00000000T'],
  ];
  for (const [clave, nifCif, pais] of clientes) {
    c[clave] = (await prisma.customer.create({ data: { companyId: E, nombreFiscal: `Cliente ${clave}`, nifCif, ...(pais ? { pais } : {}) } })).id;
  }
  await listarSeries(E);
});

afterAll(async () => {
  await prisma.incomeInvoiceRectificada.deleteMany({ where: { companyId: E } });
  await prisma.incomeInvoiceLine.deleteMany({ where: { invoice: { companyId: E } } });
  await prisma.incomeInvoice.deleteMany({ where: { companyId: E } });
});

describe('NIF del destinatario sin VERI*FACTU (F5-04)', () => {
  it('F1 a un NIF con la letra mal: 422 y no se gasta numero', async () => {
    await rechazada(a('letraMala'), /simplificada/);
  });

  it('F1 a un CIF con el control mal, o sin NIF: 422', async () => {
    await rechazada(a('cifMalo'));
    await rechazada(a('particular'));
  });

  it('F1 a NIF validos (CIF, con prefijo ES, NIE): se emite', async () => {
    for (const clave of ['bueno', 'conEs', 'nie']) {
      const r = await a(clave);
      expect(r).toMatchObject({ estadoDocumento: 'FINAL' });
    }
  });

  it('cliente nuevo en la misma peticion: con NIF malo no se crea; con uno bueno, si', async () => {
    await rechazada(emitir({ nuevo: { nombreFiscal: 'Nuevo', nifCif: '11111111A' } }));
    const antes = await prisma.customer.count({ where: { companyId: E } });
    const r = await emitir({ nuevo: { nombreFiscal: 'Nuevo bueno', nifCif: '11111111H' } });
    expect(r).toMatchObject({ estadoDocumento: 'FINAL' });
    expect(await prisma.customer.count({ where: { companyId: E } })).toBe(antes + 1);
  });

  it('F2 (simplificada) no lleva destinatario: se emite aunque el NIF sea malo o no haya', async () => {
    for (const clave of ['letraMala', 'particular']) {
      const r = await emitir({ id: c[clave] }, { tipoFactura: 'F2', lineas: [linea(20)] } as Partial<CrearFacturaIngresoDTO>);
      expect(r).toMatchObject({ estadoDocumento: 'FINAL', tipoFactura: 'F2' });
    }
  });

  it('clientes de otro pais: no se les aplica el NIF español', async () => {
    for (const clave of ['frances', 'usa']) {
      const e = await a(clave).then(
        () => null,
        (x: HttpError) => x,
      );
      expect((e?.details as { codigo?: string } | undefined)?.codigo).not.toBe(CODIGO);
    }
  });

  it('rectificativa a un NIF mal escrito: 422', async () => {
    const original = await a('rectificable');
    await prisma.customer.update({ where: { id: c.rectificable }, data: { nifCif: '12345678B' } });
    const e = await error(
      incomeInvoicesService.crearIngreso({
        companyId: E,
        customer: {},
        lineas: [linea(-10)],
        rectificativa: { ticket: false, forma: 'I', motivo: 'DEVOLUCION', explicacion: 'Devuelve parte', originales: [{ id: original.id }] },
      } as unknown as CrearFacturaIngresoDTO),
    );
    expect(e.statusCode).toBe(422);
    expect(e.details).toMatchObject({ codigo: CODIGO });
    expect(e.message).toMatch(/rectificativa/);
    await prisma.customer.update({ where: { id: c.rectificable }, data: { nifCif: '00000000T' } });
  });

  it('pasar un borrador a factura tambien lo comprueba; el borrador no se pierde', async () => {
    const b = await a('letraMala', { borrador: true } as Partial<CrearFacturaIngresoDTO>);
    expect(b).toMatchObject({ estadoDocumento: 'BORRADOR' });
    const e = await error(incomeInvoicesService.finalizar(E, b.id, { fechaEmision: HOY }));
    expect(e.statusCode).toBe(422);
    expect(e.details).toMatchObject({ codigo: CODIGO });
    expect(await prisma.incomeInvoice.findUniqueOrThrow({ where: { id: b.id } })).toMatchObject({ estadoDocumento: 'BORRADOR', numero: null });

    await prisma.customer.update({ where: { id: c.letraMala }, data: { nifCif: '12345678Z' } });
    expect(await incomeInvoicesService.finalizar(E, b.id, { fechaEmision: HOY })).toMatchObject({ estadoDocumento: 'FINAL' });
  });
});
