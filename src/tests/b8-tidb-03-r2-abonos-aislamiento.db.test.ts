/**
 * B8-TIDB-03-R2: lo que quedó de B8-TIDB-03. Aplicar un abono a una factura, anular
 * esa aplicación y aprobar el borrador de una factura de gasto del lector bloquean las
 * facturas con FOR UPDATE y después calculan con lecturas normales (lo pendiente, los
 * pagos, las compensaciones). En TiDB esas lecturas ven la foto del INICIO de la
 * transacción salvo que se abra en READ COMMITTED: la que espera el bloqueo no vería
 * lo que la otra acaba de confirmar.
 *
 * En MariaDB la carrera no se reproduce, así que aquí se fija, con el mismo espía que
 * b8-tidb-03-compras-aislamiento.db.test.ts, que las tres transacciones se abren con
 * READ COMMITTED y que siguen haciendo lo suyo.
 *
 * Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterAll, jest } from '@jest/globals';
import { prisma } from '../config/database';
import { AccountingEngineController } from '../controllers/accounting-engine.controller';
import { proveedoresService } from '../services/proveedores.service';
import { expenseInvoicesService, registrarGasto } from '../services/expense-invoices.service';
import { anularCompensacion, aplicarAbono } from '../services/compensacionesGasto.service';
import { asegurarPlanContableEmpresa } from '../services/chart-of-accounts.service';
import { controlCif } from '../utils/nif';
import { borrarEmpresas } from './b7-c1-limpieza';

const SUFIJO = Date.now();
const E = `b8-tidb-03-r2-${SUFIJO}`;
const motor = new AccountingEngineController();
let n = 0;
function cif(): string {
  const siete = String(1000000 + ((SUFIJO + n++ * 7919) % 8999999)).slice(0, 7);
  return `B${siete}${controlCif(siete).cifra}`;
}
let prov: string;

const lin = (precio: number, extra: Record<string, unknown> = {}) => ({ descripcion: 'Concepto', cantidad: 1, precioUnitario: precio, tipoIva: 21, ...extra });
const factura = (numero: string, precio: number, extra: Record<string, unknown> = {}) => ({
  proveedor: { id: prov },
  numeroFacturaProveedor: numero,
  fechaEmision: '2027-01-10',
  tipoGasto: 'COMPRA',
  lineas: [lin(precio)],
  ...extra,
});
/** Abono de una factura que no está en la app (no se compensa solo) o de una de la app. */
const abonoDe = (numero: string, precio: number, originales: Array<Record<string, unknown>>) =>
  factura(numero, precio, { fechaEmision: '2027-01-20', lineas: [lin(precio, { cuenta: '608' })], rectificativa: { tipo: 'I', causa: 'DEVOLUCION', originales } });

/** Ejecuta `hacer` y devuelve el aislamiento de las transacciones interactivas que ha abierto. */
async function aislamientosDe(hacer: () => Promise<unknown>): Promise<Array<string | undefined>> {
  const espia = jest.spyOn(prisma, '$transaction');
  try {
    await hacer();
    return espia.mock.calls.filter((c) => typeof c[0] === 'function').map((c) => (c[1] as { isolationLevel?: string } | undefined)?.isolationLevel);
  } finally {
    espia.mockRestore();
  }
}

beforeAll(async () => {
  await prisma.company.create({ data: { id: E, name: 'TiDB 03 R2 SL', fsBaseUrl: 'http://localhost', fsApiKeyEnc: 'k' } });
  await prisma.legalConfig.create({ data: { companyId: E, denominacion: 'TiDB 03 R2 SL', nif: cif() } });
  await asegurarPlanContableEmpresa(E);
  prov = (await proveedoresService.create(E, { nombreFiscal: 'Mayorista Turia SL', nifCif: cif() })).id;
  // La primera factura da de alta lo que falte (subcuenta del proveedor, serie): que no cuente en los espías.
  await registrarGasto(E, factura('F-0', 10), { contabilizar: 'POSTED' });
});
afterAll(async () => {
  await borrarEmpresas([E]);
}, 120_000);

describe('B8-TIDB-03-R2: aplicar un abono y anular la aplicación, en READ COMMITTED', () => {
  it('aplicar un abono a una factura abre su transacción con READ COMMITTED', async () => {
    const abono = await registrarGasto(E, abonoDe('R-1', -50, [{ numero: 'F-2026/1', fecha: '2026-11-10' }]), { contabilizar: 'POSTED' });
    const f = await registrarGasto(E, factura('F-1', 100, { fechaEmision: '2027-01-21' }), { contabilizar: 'POSTED' });

    const vistos = await aislamientosDe(() => aplicarAbono(E, abono.factura.id, { facturaId: f.factura.id, fecha: '2027-02-10' }));

    expect(vistos).toContain('ReadCommitted');
    expect(vistos.every((a) => a === 'ReadCommitted')).toBe(true);
    expect(await expenseInvoicesService.obtenerPorId(E, f.factura.id)).toMatchObject({ importePendiente: 60.5, estadoPago: 'PARCIAL' });
  });

  it('anular la aplicación abre su transacción con READ COMMITTED', async () => {
    const abono = await registrarGasto(E, abonoDe('R-2', -50, [{ numero: 'F-2026/2', fecha: '2026-11-10' }]), { contabilizar: 'POSTED' });
    const f = await registrarGasto(E, factura('F-2', 100, { fechaEmision: '2027-01-21' }), { contabilizar: 'POSTED' });
    const c = await aplicarAbono(E, abono.factura.id, { facturaId: f.factura.id, fecha: '2027-02-10' });

    const vistos = await aislamientosDe(() => anularCompensacion(E, abono.factura.id, c.id, { fecha: '2027-02-11' }));

    expect(vistos).toContain('ReadCommitted');
    expect(vistos.every((a) => a === 'ReadCommitted')).toBe(true);
    expect(await expenseInvoicesService.obtenerPorId(E, f.factura.id)).toMatchObject({ importePendiente: 121 });
    expect(await prisma.compensacionGasto.count({ where: { companyId: E, abonoId: abono.factura.id, estado: 'ACTIVO' } })).toBe(0);
  });
});
describe('B8-TIDB-03-R2: aprobar el borrador de una factura de gasto, en READ COMMITTED', () => {
  it('aprobar el borrador de un abono del lector (que bloquea su original y la compensa) abre su transacción con READ COMMITTED', async () => {
    const o = await registrarGasto(E, factura('F-3', 100), { contabilizar: 'POSTED' });
    const borrador = await registrarGasto(E, abonoDe('R-3', -40, [{ id: o.factura.id }]), { contabilizar: 'DRAFT' });

    const vistos = await aislamientosDe(() => motor.aprobarAsiento(E, borrador.asientoId as string, 'u-tidb'));

    expect(vistos).toContain('ReadCommitted');
    expect(vistos.every((a) => a === 'ReadCommitted')).toBe(true);
    expect((await prisma.expenseInvoice.findUniqueOrThrow({ where: { id: borrador.factura.id } })).estado).toBe('ACCOUNTED');
    expect(await expenseInvoicesService.obtenerPorId(E, o.factura.id)).toMatchObject({ estadoPago: 'PARCIAL' });
  });
});
