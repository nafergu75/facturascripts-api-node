/**
 * B9-2-02-R3, al aprobar el borrador de una factura de gasto (el del lector). aprobarAsiento
 * miraba el mes FUERA de la transacción que pasa el asiento a definitivo y la factura a
 * contabilizada, y dentro no volvía a mirarlo (los demás borradores sí, desde B9-2-02). Si
 * entre medias otro usuario bloqueaba el mes, la compra quedaba en firme en un mes bloqueado.
 *
 * El orden se fuerza sin depender del reloj: el bloqueo del mes, entero, se cuela justo antes
 * de que la aprobación abra su transacción. Vale igual con una sola conexión. El ejercicio es
 * siempre el año pasado.
 *
 * Necesita MySQL.
 */
import { describe, it, expect, afterAll, afterEach, jest } from '@jest/globals';
import { prisma } from '../config/database';
import { AccountingEngineController } from '../controllers/accounting-engine.controller';
import { registrarGasto } from '../services/expense-invoices.service';
import { cambiarBloqueoMes } from '../services/periodos.service';
import { borrarEmpresasDePrueba, colarAntesDeLaTransaccion, empresaConProveedor, error, facturaGasto, USUARIO, Y } from './b9-2-02-r3-compras-ayuda';

const motor = new AccountingEngineController();

/** Factura de marzo del año pasado leída por el lector: factura y asiento en borrador. */
async function borradorDeMarzo() {
  const { E, supplierId } = await empresaConProveedor('b9-2-02-r3-aprobar');
  const r = await registrarGasto(E, facturaGasto(supplierId, '03-10'), { contabilizar: 'DRAFT', userId: USUARIO });
  return { E, id: r.factura.id, asientoId: r.asientoId };
}

const estadoFactura = async (id: string) => (await prisma.expenseInvoice.findUniqueOrThrow({ where: { id } })).estado;
const estadoAsiento = async (id: string) => (await prisma.journalEntry.findUniqueOrThrow({ where: { id } })).estado;

describe('B9-2-02-R3: aprobar el borrador de una factura de gasto mientras se bloquea el mes', () => {
  afterAll(borrarEmpresasDePrueba, 60_000);

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('sin carrera, el borrador pasa a definitivo y la factura a contabilizada', async () => {
    const { E, id, asientoId } = await borradorDeMarzo();
    expect(await motor.aprobarAsiento(E, asientoId, USUARIO)).toMatchObject({ estado: 'POSTED' });
    expect(await estadoAsiento(asientoId)).toBe('POSTED');
    expect(await estadoFactura(id)).toBe('ACCOUNTED');
  });

  it('si bloquean el mes entre la comprobación y la transacción, sigue en borrador y responde como con el mes ya bloqueado', async () => {
    const { E, id, asientoId } = await borradorDeMarzo();
    const colada = colarAntesDeLaTransaccion(() => cambiarBloqueoMes(E, Y, 3, 'bloqueado'));

    const e = await error(motor.aprobarAsiento(E, asientoId, USUARIO));

    expect(colada.colado).toBe(true);
    expect(await estadoAsiento(asientoId)).toBe('DRAFT');
    expect(await estadoFactura(id)).toBe('DRAFT');
    // El mismo 409 que da aprobar con el mes ya bloqueado (compras-periodo-cerrado): la pantalla abre la factura.
    expect(e?.statusCode).toBe(409);
    expect(e?.details).toMatchObject({ campo: 'fechaRegistro', facturaId: id });
    expect(e?.message).toMatch(/bloqueado/);
    jest.restoreAllMocks();
    const yaBloqueado = await error(motor.aprobarAsiento(E, asientoId, USUARIO));
    expect(e?.message).toBe(yaBloqueado?.message);
  });
});
