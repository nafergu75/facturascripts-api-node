/**
 * B9-2-02-R3, al anular una factura de gasto contabilizada. anularGasto decidía FUERA de su
 * transacción si el mes de la factura seguía abierto (y entonces dejaba su asiento en REVERSED)
 * o si había que hacer un contraasiento en la fecha de anulación, y comprobaba esa fecha también
 * fuera. Si entre medias otro usuario bloqueaba el mes, el asiento de un mes bloqueado dejaba de
 * contar, o el contraasiento entraba en un mes bloqueado.
 *
 * El orden se fuerza sin depender del reloj: el bloqueo del mes, entero, se cuela justo antes de
 * que la anulación abra su transacción. Vale igual con una sola conexión. El ejercicio es
 * siempre el año pasado.
 *
 * Necesita MySQL.
 */
import { describe, it, expect, afterAll, afterEach, jest } from '@jest/globals';
import { prisma } from '../config/database';
import { anularGasto, registrarGasto } from '../services/expense-invoices.service';
import { cambiarBloqueoMes } from '../services/periodos.service';
import { asientosDeGasto, borrarEmpresasDePrueba, colarAntesDeLaTransaccion, empresaConProveedor, error, facturaGasto, USUARIO, Y } from './b9-2-02-r3-compras-ayuda';

/** Factura de marzo del año pasado, contabilizada. */
async function facturaDeMarzo() {
  const { E, supplierId } = await empresaConProveedor('b9-2-02-r3-anulacion');
  const r = await registrarGasto(E, facturaGasto(supplierId, '03-10'), { contabilizar: 'POSTED', userId: USUARIO });
  const anular = (fecha?: string) => anularGasto(E, r.factura.id, { motivo: 'Registrada por error', fecha }, { userId: USUARIO });
  return { E, id: r.factura.id, asientoId: r.asientoId, anular };
}

const estadoFactura = async (id: string) => (await prisma.expenseInvoice.findUniqueOrThrow({ where: { id } })).estado;
const estadoAsiento = async (id: string) => (await prisma.journalEntry.findUniqueOrThrow({ where: { id } })).estado;

describe('B9-2-02-R3: anular una factura de gasto mientras se bloquea el mes', () => {
  afterAll(borrarEmpresasDePrueba, 60_000);

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('sin carrera y con el mes abierto, el asiento se anula sin contraasiento', async () => {
    const { E, id, asientoId, anular } = await facturaDeMarzo();
    const r = await anular();
    expect(r.contraasiento).toBe(false);
    expect(await estadoFactura(id)).toBe('ANULADA');
    expect(await estadoAsiento(asientoId)).toBe('REVERSED');
    expect(await asientosDeGasto(E, ['POSTED'])).toBe(0);
  });

  it('si bloquean el mes de la factura entre la comprobación y la transacción, su asiento sigue contando; al repetir, contraasiento', async () => {
    const { E, id, asientoId, anular } = await facturaDeMarzo();
    const colada = colarAntesDeLaTransaccion(() => cambiarBloqueoMes(E, Y, 3, 'bloqueado'));

    const e = await error(anular());

    expect(colada.colado).toBe(true);
    expect(await estadoAsiento(asientoId)).toBe('POSTED');
    expect(await estadoFactura(id)).toBe('ACCOUNTED');
    expect(e?.statusCode).toBe(400);

    // Con el mes ya bloqueado, la anulación se hace como siempre en ese caso: con contraasiento en un mes abierto.
    const r = await anular(`${Y}-06-15`);
    expect(r.contraasiento).toBe(true);
    expect(await estadoAsiento(asientoId)).toBe('POSTED');
    expect(await asientosDeGasto(E, ['POSTED'])).toBe(2);
  });

  it('si bloquean el mes del contraasiento entre la comprobación y la transacción, no entra en él', async () => {
    const { E, id, asientoId, anular } = await facturaDeMarzo();
    await cambiarBloqueoMes(E, Y, 3, 'bloqueado');
    const colada = colarAntesDeLaTransaccion(() => cambiarBloqueoMes(E, Y, 6, 'bloqueado'));

    const e = await error(anular(`${Y}-06-15`));

    expect(colada.colado).toBe(true);
    expect(await asientosDeGasto(E, ['POSTED'])).toBe(1);
    expect(await estadoAsiento(asientoId)).toBe('POSTED');
    expect(await estadoFactura(id)).toBe('ACCOUNTED');
    expect(e?.statusCode).toBe(400);
  });
});
