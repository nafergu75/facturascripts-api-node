/**
 * B8-ABD-06 (IBAN-09): una cuenta bancaria sin nombre de banco usaba su IBAN completo
 * como nombre de la cuenta en los apuntes (cobros y pagos de facturas, de partidas de
 * 2026 y de nominas). El diario lo ve cualquiera con contabilidad:read: el nombre es
 * «Banco …1234» (las cuatro ultimas cifras), como la subcuenta en el plan.
 * Con nombre de banco no cambia nada.
 *
 * Necesita MySQL.
 */
import { describe, it, expect, beforeAll } from '@jest/globals';
import { prisma } from '../config/database';
import { incomeInvoicesService } from '../services/income-invoices.service';
import { AccountingEngineController } from '../controllers/accounting-engine.controller';
import { registrarCobroFactura } from '../services/cobrosPagos.service';
import { liquidarPartida } from '../services/arranque/partidas.service';
import { resolverMedioPago } from '../services/nominas/tesoreria';
import { AJUSTES_A, ficherosEmpresaA } from './fixtures/arranque/generar';
import { empresaDePrueba, traerCarga, USUARIO_PRUEBA } from './fixtures/arranque/importar';

const E = `b8-abd-06-${Date.now()}`;
/** Empresa sin carga de arranque, para los cobros de facturas (fechas de 2026). */
const F = `${E}-f`;
const IBAN = 'ES7620770024003102575766';
const IBAN_CON_NOMBRE = 'ES9121000418450200051332';
const motor = new AccountingEngineController();
let sinNombre: string;
let conNombre: string;
let sinNombreF: string;
let conNombreF: string;
let customerId: string;

/** accountName de la linea de la subcuenta del banco en el asiento de un cobro o pago. */
async function nombreEnApunte(journalEntryId: string | null, subcuenta: string): Promise<string> {
  const lineas = await prisma.journalEntryLine.findMany({ where: { entryId: journalEntryId!, accountCode: subcuenta } });
  expect(lineas).toHaveLength(1);
  return lineas[0].accountName;
}

async function venta(base: number) {
  const f = await incomeInvoicesService.crearIngreso({
    companyId: F,
    customer: { id: customerId },
    fechaEmision: '2026-03-01',
    fechaVencimiento: '2099-12-31',
    lineas: [{ descripcion: 'Servicio', cantidad: 1, precioUnitario: base, tipoIva: 21 }],
  });
  const r = await motor.contabilizarFacturaIngreso(F, f.id);
  await prisma.journalEntry.update({ where: { id: r.journalEntryId }, data: { estado: 'POSTED' } });
  return f;
}

beforeAll(async () => {
  await empresaDePrueba(E);
  await traerCarga(E, Object.values(ficherosEmpresaA()), AJUSTES_A);
  sinNombre = (await prisma.bankAccount.create({ data: { companyId: E, iban: IBAN, bancoNombre: null, subcuentaCodigo: '5720000008' } })).id;
  conNombre = (await prisma.bankAccount.create({ data: { companyId: E, iban: IBAN_CON_NOMBRE, bancoNombre: 'Banco Test', subcuentaCodigo: '5720000009' } })).id;

  await prisma.company.create({ data: { id: F, name: 'ABD 06 SL', fsBaseUrl: 'http://localhost:8080', fsApiKeyEnc: 'k' } });
  await prisma.legalConfig.create({ data: { companyId: F, denominacion: 'ABD 06 SL', nif: 'B10000008' } });
  customerId = (await prisma.customer.create({ data: { companyId: F, nombreFiscal: 'Cliente SL', nifCif: 'B20000006' } })).id;
  sinNombreF = (await prisma.bankAccount.create({ data: { companyId: F, iban: IBAN, bancoNombre: null, subcuentaCodigo: '5720008' } })).id;
  conNombreF = (await prisma.bankAccount.create({ data: { companyId: F, iban: IBAN_CON_NOMBRE, bancoNombre: 'Banco Test', subcuentaCodigo: '5720009' } })).id;
}, 120_000);

describe('B8-ABD-06: el IBAN completo no es el nombre de la cuenta en los apuntes', () => {
  it('cobro de una factura por una cuenta sin nombre de banco: «Banco …5766»', async () => {
    const f = await venta(100);
    const { cobro } = await registrarCobroFactura(F, 'INGRESO', f.id, { fecha: '2026-03-10', cuentaBancariaId: sinNombreF });
    const pago = await prisma.invoicePayment.findUniqueOrThrow({ where: { id: cobro.id } });
    const nombre = await nombreEnApunte(pago.journalEntryId, '5720008');
    expect(nombre).toBe('Banco …5766');
    expect(nombre).not.toContain(IBAN);
  });

  it('con nombre de banco el apunte sigue llevando el nombre del banco', async () => {
    const f = await venta(100);
    const { cobro } = await registrarCobroFactura(F, 'INGRESO', f.id, { fecha: '2026-03-10', cuentaBancariaId: conNombreF });
    const pago = await prisma.invoicePayment.findUniqueOrThrow({ where: { id: cobro.id } });
    expect(await nombreEnApunte(pago.journalEntryId, '5720009')).toBe('Banco Test');
  });

  it('cobro de una factura pendiente de 2026 (partida) por una cuenta sin nombre de banco', async () => {
    const p = await prisma.partidaPendiente.findFirstOrThrow({ where: { companyId: E, numeroDocumento: 'A-2026-001' } });
    await liquidarPartida(E, p.id, { fecha: '2027-01-20', importe: 100, cuentaBancariaId: sinNombre }, USUARIO_PRUEBA);
    const pago = await prisma.invoicePayment.findFirstOrThrow({ where: { companyId: E, invoiceType: 'PARTIDA', invoiceId: p.id } });
    const nombre = await nombreEnApunte(pago.journalEntryId, '5720000008');
    expect(nombre).toBe('Banco …5766');
    expect(nombre).not.toContain(IBAN);
  });

  it('pago de nominas: por la cuenta indicada, por la cuenta por defecto y por un movimiento del banco', async () => {
    const cuentas = { caja: '570' } as never;
    expect((await resolverMedioPago(E, { fecha: '2027-01-31', cuentaBancariaId: sinNombre }, cuentas)).nombre).toBe('Banco …5766');
    expect((await resolverMedioPago(E, { fecha: '2027-01-31', cuentaBancariaId: conNombre }, cuentas)).nombre).toBe('Banco Test');

    const mov = await prisma.bankMovement.create({ data: { companyId: E, cuentaBancariaId: sinNombre, fecha: '2027-01-31', concepto: 'NOMINAS', importe: -1000, origen: 'CSV' } });
    expect((await resolverMedioPago(E, { movimientoId: mov.id }, cuentas)).nombre).toBe('Banco …5766');

    // La cuenta por defecto es la activa mas antigua: se deja solo la que no tiene nombre.
    await prisma.bankAccount.updateMany({ where: { companyId: E, id: { not: sinNombre } }, data: { activa: false } });
    expect((await resolverMedioPago(E, { fecha: '2027-01-31' }, cuentas)).nombre).toBe('Banco …5766');
  });
});
