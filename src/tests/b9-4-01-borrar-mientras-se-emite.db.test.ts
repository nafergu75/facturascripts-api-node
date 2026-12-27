/**
 * B9-4-01: DELETE de un borrador de venta a la vez que se emite (o de una proforma a la
 * vez que se pasa a factura). eliminarBorrador leía el documento, comprobaba que era
 * borrador y lo borraba con `delete({ where: { id } })`, sin condición de estado: si
 * entre la lectura y el borrado otra petición lo emitía, se borraba una factura ya
 * emitida y numerada (hueco en la serie y, si ya estaba contabilizada, asiento sin factura).
 *
 * La carrera se fuerza sin depender del reloj: cuando el DELETE ya ha leído el borrador y
 * va a abrir su transacción, se cuela ENTERA la otra petición (por su ruta HTTP) y después
 * sigue el borrado. En ese momento el DELETE no tiene ninguna conexión cogida, así que
 * vale igual con una sola conexión (connection_limit=1, como en producción).
 *
 * Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, jest } from '@jest/globals';
import { prisma } from '../config/database';
import { incomeInvoicesService } from '../services/income-invoices.service';
import { BD_DE_PRUEBAS, empresaDePrueba, linea, type EmpresaDePrueba, type Respuesta } from './b9-ayuda-ventas';

const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

let e: EmpresaDePrueba;

/**
 * Lanza DELETE /income-invoices/:id y, justo cuando eliminarBorrador ya ha leído el
 * documento y va a abrir su transacción, ejecuta `enMedio` hasta el final.
 */
async function borrarConOtraEnMedio(id: string, enMedio: () => Promise<Respuesta>): Promise<{ borrar: Respuesta; otra: Respuesta | null }> {
  let otra: Respuesta | null = null;
  let armado = false;
  const borrarReal = incomeInvoicesService.eliminarBorrador.bind(incomeInvoicesService);
  jest.spyOn(incomeInvoicesService, 'eliminarBorrador').mockImplementation((companyId, facturaId) => {
    armado = true;
    return borrarReal(companyId, facturaId);
  });
  const cliente = prisma as unknown as { $transaction: (...a: unknown[]) => Promise<unknown> };
  const transaccionReal = cliente.$transaction;
  jest.spyOn(cliente, '$transaction').mockImplementation(async (...args: unknown[]) => {
    if (armado) {
      armado = false;
      otra = await enMedio();
    }
    return transaccionReal(...args);
  });
  const borrar = await e.pide('delete', `/income-invoices/${id}`);
  return { borrar, otra };
}

describeBd('B9-4-01: borrar un borrador de venta mientras se emite', () => {
  beforeAll(async () => {
    e = await empresaDePrueba('b9-4-01');
  }, 120_000);

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    await e.limpiar();
  }, 120_000);

  it('control: un borrador se borra (200) y una factura emitida no (400)', async () => {
    const b = await incomeInvoicesService.crearIngreso({ companyId: e.id, customer: { id: e.clienteId }, borrador: true, lineas: [linea(100)] });
    expect((await e.pide('delete', `/income-invoices/${b.id}`)).status).toBe(200);
    const f = await incomeInvoicesService.crearIngreso({ companyId: e.id, customer: { id: e.clienteId }, lineas: [linea(100)] });
    expect((await e.pide('delete', `/income-invoices/${f.id}`)).status).toBe(400);
  });

  it('si el borrador se emite entre la lectura y el borrado, la factura emitida NO se borra', async () => {
    const b = await incomeInvoicesService.crearIngreso({ companyId: e.id, customer: { id: e.clienteId }, borrador: true, lineas: [linea(100)] });

    const { borrar, otra } = await borrarConOtraEnMedio(b.id, () => e.pide('post', `/income-invoices/${b.id}/finalizar`, {}));

    // La emisión entró en medio y salió bien: la factura tiene número.
    expect(otra?.status).toBe(200);
    const numero = otra?.body?.data?.invoice?.numeroCompleto;
    expect(numero).toBeTruthy();

    // La factura emitida sigue ahí, con su número y sus líneas.
    const queda = await prisma.incomeInvoice.findUnique({ where: { id: b.id }, include: { lineas: true } });
    expect(queda).not.toBeNull();
    expect(queda).toMatchObject({ estadoDocumento: 'FINAL', numeroCompleto: numero });
    expect(queda?.lineas).toHaveLength(1);
    // Y al que borraba se le dice que no se ha borrado.
    expect(borrar.status).toBe(409);
    expect(await prisma.auditLog.count({ where: { companyId: e.id, action: 'BORRAR_BORRADOR_FACTURA', resourceId: b.id } })).toBe(0);
  });

  it('si la proforma se pasa a factura entre la lectura y el borrado, la proforma aceptada NO se borra', async () => {
    const p = await incomeInvoicesService.crearIngreso({ companyId: e.id, customer: { id: e.clienteId }, proforma: true, lineas: [linea(100)] });

    const { borrar, otra } = await borrarConOtraEnMedio(p.id, () => e.pide('post', `/income-invoices/${p.id}/pasar-a-factura`, {}));

    expect([200, 201]).toContain(otra?.status);
    const queda = await prisma.incomeInvoice.findUnique({ where: { id: p.id } });
    expect(queda).toMatchObject({ estadoDocumento: 'PROFORMA', estado: 'ACEPTADA' });
    // El borrador que nació de ella sigue enlazado a su proforma.
    expect(await prisma.incomeInvoice.count({ where: { companyId: e.id, proformaId: p.id } })).toBe(1);
    expect(borrar.status).toBe(409);
  });
});
