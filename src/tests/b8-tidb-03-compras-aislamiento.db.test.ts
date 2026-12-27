/**
 * B8-TIDB-03: el alta, la corrección y la anulación de una factura de gasto bloquean
 * la factura (y las originales de un abono) con FOR UPDATE y después calculan con
 * lecturas normales (pagos, compensaciones, asiento vigente). En TiDB esas lecturas
 * ven la foto del INICIO de la transacción salvo que se abra en READ COMMITTED: la que
 * espera el bloqueo no vería el pago o la compensación que la otra acaba de confirmar.
 *
 * En MariaDB la carrera no se reproduce (la foto nace en la primera lectura, ya con el
 * bloqueo). Aquí se fija lo que sí se puede: que las tres transacciones se abren con
 * READ COMMITTED y que dos operaciones a la vez sobre la misma factura siguen dando un
 * resultado coherente. Las pruebas de simultaneidad no retienen ninguna conexión: valen
 * igual con una sola (connection_limit=1), donde van una detrás de otra.
 *
 * Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterAll, jest } from '@jest/globals';
import { prisma } from '../config/database';
import { proveedoresService } from '../services/proveedores.service';
import { anularGasto, editarGasto, expenseInvoicesService, registrarGasto } from '../services/expense-invoices.service';
import { registrarCobroFactura } from '../services/cobrosPagos.service';
import { asegurarPlanContableEmpresa } from '../services/chart-of-accounts.service';
import { aCentimos } from '../utils/money';
import { controlCif } from '../utils/nif';
import { borrarEmpresas } from './b7-c1-limpieza';

const SUFIJO = Date.now();
const E = `b8-tidb-03-${SUFIJO}`;
let n = 0;
function cif(): string {
  const siete = String(1000000 + ((SUFIJO + n++ * 7919) % 8999999)).slice(0, 7);
  return `B${siete}${controlCif(siete).cifra}`;
}
let prov: string;
let banco: string;

const lin = (precio: number, extra: Record<string, unknown> = {}) => ({ descripcion: 'Concepto', cantidad: 1, precioUnitario: precio, tipoIva: 21, ...extra });
const factura = (numero: string, precio: number, extra: Record<string, unknown> = {}) => ({
  proveedor: { id: prov },
  numeroFacturaProveedor: numero,
  fechaEmision: '2027-01-10',
  tipoGasto: 'COMPRA',
  lineas: [lin(precio)],
  ...extra,
});
const abonoDe = (numero: string, precio: number, originalId: string) =>
  factura(numero, precio, { fechaEmision: '2027-01-20', lineas: [lin(precio, { cuenta: '608' })], rectificativa: { tipo: 'I', causa: 'DEVOLUCION', originales: [{ id: originalId }] } });

/** Aislamiento con el que se ha abierto cada transacción interactiva desde que se creó el espía. */
function aislamientos(espia: { mock: { calls: unknown[][] } }): Array<string | undefined> {
  return espia.mock.calls.filter((c) => typeof c[0] === 'function').map((c) => (c[1] as { isolationLevel?: string } | undefined)?.isolationLevel);
}
/** Ejecuta `hacer` y devuelve el aislamiento de las transacciones interactivas que ha abierto. */
async function aislamientosDe(hacer: () => Promise<unknown>): Promise<Array<string | undefined>> {
  const espia = jest.spyOn(prisma, '$transaction');
  try {
    await hacer();
    return aislamientos(espia);
  } finally {
    espia.mockRestore();
  }
}

beforeAll(async () => {
  await prisma.company.create({ data: { id: E, name: 'TiDB 03 SL', fsBaseUrl: 'http://localhost', fsApiKeyEnc: 'k' } });
  await prisma.legalConfig.create({ data: { companyId: E, denominacion: 'TiDB 03 SL', nif: cif() } });
  await asegurarPlanContableEmpresa(E);
  banco = (await prisma.bankAccount.create({ data: { companyId: E, iban: `ES00${SUFIJO}1`, bancoNombre: 'Banco', subcuentaCodigo: '5720001' } })).id;
  prov = (await proveedoresService.create(E, { nombreFiscal: 'Mayorista Turia SL', nifCif: cif() })).id;
  // La primera factura da de alta lo que falte (subcuenta del proveedor, serie): que no cuente en los espías.
  await registrarGasto(E, factura('F-0', 10), { contabilizar: 'POSTED' });
});
afterAll(async () => {
  await borrarEmpresas([E]);
}, 120_000);

describe('B8-TIDB-03: facturas de gasto en READ COMMITTED', () => {
  it('el alta (también la de un abono, que bloquea su original) abre su transacción con READ COMMITTED', async () => {
    let originalId = '';
    const alta = await aislamientosDe(async () => {
      originalId = (await registrarGasto(E, factura('F-1', 100), { contabilizar: 'POSTED' })).factura.id;
    });
    expect(alta).toContain('ReadCommitted');
    expect(alta.every((a) => a === 'ReadCommitted')).toBe(true);

    const abono = await aislamientosDe(() => registrarGasto(E, abonoDe('R-1', -40, originalId), { contabilizar: 'POSTED' }));
    expect(abono).toContain('ReadCommitted');
    expect(abono.every((a) => a === 'ReadCommitted')).toBe(true);
    // Y sigue compensando contra la original.
    expect(await expenseInvoicesService.obtenerPorId(E, originalId)).toMatchObject({ estadoPago: 'PARCIAL' });
  });

  it('la corrección abre su transacción con READ COMMITTED', async () => {
    const f = await registrarGasto(E, factura('F-2', 100), { contabilizar: 'POSTED' });
    const vistos = await aislamientosDe(() => editarGasto(E, f.factura.id, factura('F-2', 150), {}));
    expect(vistos).toContain('ReadCommitted');
    expect(vistos.every((a) => a === 'ReadCommitted')).toBe(true);
    expect(aCentimos(Number((await prisma.expenseInvoice.findUniqueOrThrow({ where: { id: f.factura.id } })).totalFactura))).toBe(18150);
  });

  it('la anulación abre su transacción con READ COMMITTED', async () => {
    const f = await registrarGasto(E, factura('F-3', 100), { contabilizar: 'POSTED' });
    const vistos = await aislamientosDe(() => anularGasto(E, f.factura.id, { motivo: 'Factura equivocada' }, {}));
    expect(vistos).toContain('ReadCommitted');
    expect(vistos.every((a) => a === 'ReadCommitted')).toBe(true);
    expect((await prisma.expenseInvoice.findUniqueOrThrow({ where: { id: f.factura.id } })).estado).toBe('ANULADA');
  });

  it('dos anulaciones a la vez de la misma factura: una sola', async () => {
    const f = await registrarGasto(E, factura('F-4', 100), { contabilizar: 'POSTED' });
    const r = await Promise.allSettled([
      anularGasto(E, f.factura.id, { motivo: 'Factura equivocada' }, {}),
      anularGasto(E, f.factura.id, { motivo: 'Factura equivocada' }, {}),
    ]);
    expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    const mal = r.find((x) => x.status === 'rejected') as PromiseRejectedResult;
    const estado = (mal.reason as { statusCode?: number }).statusCode ?? 500;
    expect(estado).toBeGreaterThanOrEqual(400);
    expect(estado).toBeLessThan(500);
    expect((await prisma.expenseInvoice.findUniqueOrThrow({ where: { id: f.factura.id } })).estado).toBe('ANULADA');
  });

  it('anular una factura mientras se paga: o se anula sin pagos, o se paga y no se anula', async () => {
    const f = await registrarGasto(E, factura('F-5', 100), { contabilizar: 'POSTED' });
    const r = await Promise.allSettled([
      anularGasto(E, f.factura.id, { motivo: 'Factura equivocada' }, {}),
      registrarCobroFactura(E, 'GASTO', f.factura.id, { importe: 121, cuentaBancariaId: banco, fecha: '2027-01-25' }),
    ]);
    const [anulacion, pago] = r;
    const ahora = await prisma.expenseInvoice.findUniqueOrThrow({ where: { id: f.factura.id } });
    const pagosActivos = await prisma.invoicePayment.count({ where: { companyId: E, invoiceId: f.factura.id, estado: 'ACTIVO' } });
    // Nunca las dos cosas: una factura anulada con un pago vivo.
    expect(ahora.estado === 'ANULADA' && pagosActivos > 0).toBe(false);
    expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    if (anulacion.status === 'fulfilled') expect([ahora.estado, pagosActivos]).toEqual(['ANULADA', 0]);
    if (pago.status === 'fulfilled') expect([ahora.estado !== 'ANULADA', pagosActivos]).toEqual([true, 1]);
    for (const x of r) {
      if (x.status === 'rejected') expect((x.reason as { statusCode?: number }).statusCode ?? 500).toBeLessThan(500);
    }
  });

  it('dos abonos a la vez contra la misma original no la compensan por encima de su total', async () => {
    const o = await registrarGasto(E, factura('F-6', 100), { contabilizar: 'POSTED' });
    const r = await Promise.allSettled([
      registrarGasto(E, abonoDe('R-6A', -100, o.factura.id), { contabilizar: 'POSTED' }),
      registrarGasto(E, abonoDe('R-6B', -100, o.factura.id), { contabilizar: 'POSTED' }),
    ]);
    for (const x of r) {
      if (x.status === 'rejected') expect((x.reason as { statusCode?: number }).statusCode ?? 500).toBeLessThan(500);
    }
    const activas = await prisma.compensacionGasto.findMany({ where: { companyId: E, facturaId: o.factura.id, estado: 'ACTIVO' } });
    expect(activas.reduce((s, c) => s + aCentimos(Number(c.importe)), 0)).toBeLessThanOrEqual(12100);
  });
});
