/**
 * B8-TIDB-01: el cobro (y su anulacion) bloquea la factura con FOR UPDATE y despues
 * relee lo cobrado con lecturas normales. En TiDB esas lecturas ven la foto del INICIO
 * de la transaccion salvo que se abra en READ COMMITTED: la que espera el bloqueo no
 * veria el cobro que la otra acaba de confirmar y pasarian los dos.
 *
 * En MariaDB la carrera no se reproduce (la foto nace en la primera lectura, ya con el
 * bloqueo). Aqui se fija lo que si se puede: que las dos transacciones se abren con
 * READ COMMITTED y que dos llamadas a la vez siguen dando un solo cobro / una sola anulacion.
 *
 * Necesita MySQL.
 */
import { describe, it, expect, beforeAll, jest } from '@jest/globals';
import { prisma } from '../config/database';
import { incomeInvoicesService } from '../services/income-invoices.service';
import { AccountingEngineController } from '../controllers/accounting-engine.controller';
import { anularCobroFactura, listarCobros, registrarCobroFactura } from '../services/cobrosPagos.service';

const E = `b8-tidb-01-${Date.now()}`;
const motor = new AccountingEngineController();
let customerId: string;
let bancoId: string;

/** Aislamiento con el que se ha abierto cada transaccion interactiva desde que se creo el espia. */
function aislamientos(espia: { mock: { calls: unknown[][] } }): Array<string | undefined> {
  return espia.mock.calls.filter((c) => typeof c[0] === 'function').map((c) => (c[1] as { isolationLevel?: string } | undefined)?.isolationLevel);
}

async function venta(base: number) {
  const f = await incomeInvoicesService.crearIngreso({
    companyId: E,
    customer: { id: customerId },
    fechaEmision: '2026-03-01',
    fechaVencimiento: '2099-12-31',
    lineas: [{ descripcion: 'Servicio', cantidad: 1, precioUnitario: base, tipoIva: 21 }],
  });
  const r = await motor.contabilizarFacturaIngreso(E, f.id);
  await prisma.journalEntry.update({ where: { id: r.journalEntryId }, data: { estado: 'POSTED' } });
  return f;
}

beforeAll(async () => {
  await prisma.company.create({ data: { id: E, name: 'TiDB 01 SL', fsBaseUrl: 'http://localhost:8080', fsApiKeyEnc: 'k' } });
  await prisma.legalConfig.create({ data: { companyId: E, denominacion: 'TiDB 01 SL', nif: 'B10000008' } });
  customerId = (await prisma.customer.create({ data: { companyId: E, nombreFiscal: 'Cliente SL', nifCif: 'B20000006' } })).id;
  bancoId = (await prisma.bankAccount.create({ data: { companyId: E, iban: 'ES0000000000000000000001', bancoNombre: 'Banco Test', subcuentaCodigo: '5720001' } })).id;
});

describe('B8-TIDB-01: cobros de factura en READ COMMITTED', () => {
  it('registrar un cobro abre su transaccion con READ COMMITTED', async () => {
    const f = await venta(100);
    const espia = jest.spyOn(prisma, '$transaction');
    try {
      await registrarCobroFactura(E, 'INGRESO', f.id, { fecha: '2026-03-10', importe: 21, cuentaBancariaId: bancoId });
      const vistos = aislamientos(espia);
      expect(vistos.length).toBeGreaterThan(0);
      expect(vistos.every((a) => a === 'ReadCommitted')).toBe(true);
    } finally {
      espia.mockRestore();
    }
  });

  it('anular un cobro abre su transaccion con READ COMMITTED', async () => {
    const f = await venta(100);
    const { cobro } = await registrarCobroFactura(E, 'INGRESO', f.id, { fecha: '2026-03-10', importe: 21, cuentaBancariaId: bancoId });
    const espia = jest.spyOn(prisma, '$transaction');
    try {
      await anularCobroFactura(E, 'INGRESO', f.id, cobro.id);
      const vistos = aislamientos(espia);
      expect(vistos.length).toBeGreaterThan(0);
      expect(vistos.every((a) => a === 'ReadCommitted')).toBe(true);
    } finally {
      espia.mockRestore();
    }
  });

  it('dos cobros a la vez por el total de la misma factura: entra uno solo', async () => {
    const f = await venta(1000);
    const dato = { fecha: '2026-03-10', cuentaBancariaId: bancoId };
    const r = await Promise.allSettled([registrarCobroFactura(E, 'INGRESO', f.id, dato), registrarCobroFactura(E, 'INGRESO', f.id, dato)]);
    expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    const mal = r.find((x) => x.status === 'rejected') as PromiseRejectedResult;
    expect((mal.reason as { statusCode?: number }).statusCode).toBe(400);
    expect(await prisma.invoicePayment.count({ where: { companyId: E, invoiceId: f.id, estado: 'ACTIVO' } })).toBe(1);
    expect(await listarCobros(E, 'INGRESO', f.id)).toMatchObject({ importeCobrado: 1210, importePendiente: 0, estado: 'PAID' });
  });

  it('dos anulaciones a la vez del mismo cobro: una sola, y la factura vuelve a pendiente', async () => {
    const f = await venta(500);
    const { cobro } = await registrarCobroFactura(E, 'INGRESO', f.id, { fecha: '2026-03-10', cuentaBancariaId: bancoId });
    const r = await Promise.allSettled([anularCobroFactura(E, 'INGRESO', f.id, cobro.id), anularCobroFactura(E, 'INGRESO', f.id, cobro.id)]);
    expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    expect(await prisma.invoicePayment.count({ where: { companyId: E, invoiceId: f.id, estado: 'ACTIVO' } })).toBe(0);
    expect(await listarCobros(E, 'INGRESO', f.id)).toMatchObject({ importeCobrado: 0, importePendiente: 605, estado: 'PENDING' });
  });
});
