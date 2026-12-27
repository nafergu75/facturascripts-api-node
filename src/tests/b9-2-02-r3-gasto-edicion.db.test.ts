/**
 * B9-2-02-R3, al corregir una factura de gasto contabilizada. editarGasto comprobaba FUERA de
 * su transacción el mes de la fecha que tenía la factura y el de la nueva; dentro dejaba el
 * asiento anterior en REVERSED y grababa el nuevo sin volver a mirarlos. Si entre medias otro
 * usuario bloqueaba uno de los dos meses, la corrección quitaba un asiento de un mes bloqueado
 * o metía otro en él.
 *
 * El orden se fuerza sin depender del reloj: el bloqueo del mes, entero, se cuela cuando la
 * corrección ya ha comprobado las fechas y todavía no ha abierto su transacción (al asegurar el
 * plan contable, que es lo último que hace antes). Vale igual con una sola conexión. El
 * ejercicio es siempre el año pasado.
 *
 * Necesita MySQL.
 */
import { describe, it, expect, afterAll, afterEach, jest } from '@jest/globals';
import { prisma } from '../config/database';
import * as planContable from '../services/chart-of-accounts.service';
import { editarGasto, registrarGasto } from '../services/expense-invoices.service';
import { cambiarBloqueoMes } from '../services/periodos.service';
import { asientosDeGasto, borrarEmpresasDePrueba, colarAlLlamar, empresaConProveedor, error, facturaGasto, USUARIO, Y } from './b9-2-02-r3-compras-ayuda';

/** Factura de marzo del año pasado, contabilizada. */
async function facturaDeMarzo() {
  const { E, supplierId } = await empresaConProveedor('b9-2-02-r3-edicion');
  const r = await registrarGasto(E, facturaGasto(supplierId, '03-10'), { contabilizar: 'POSTED', userId: USUARIO });
  // La misma factura, que el proveedor fechó en realidad el 10 de abril.
  const aAbril = () => editarGasto(E, r.factura.id, facturaGasto(supplierId, '04-10', { numeroFacturaProveedor: 'S-03-10' }), { userId: USUARIO });
  return { E, id: r.factura.id, asientoId: r.asientoId, aAbril };
}

const fechaDe = async (id: string) => (await prisma.expenseInvoice.findUniqueOrThrow({ where: { id } })).fechaEmision;
const estadoAsiento = async (id: string) => (await prisma.journalEntry.findUniqueOrThrow({ where: { id } })).estado;

describe('B9-2-02-R3: corregir una factura de gasto mientras se bloquea el mes', () => {
  afterAll(borrarEmpresasDePrueba, 60_000);

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('sin carrera, la factura pasa a abril: el asiento de marzo se anula y hay uno nuevo en abril', async () => {
    const { E, id, asientoId, aAbril } = await facturaDeMarzo();
    await aAbril();
    expect(await fechaDe(id)).toBe(`${Y}-04-10`);
    expect(await estadoAsiento(asientoId)).toBe('REVERSED');
    expect(await asientosDeGasto(E, ['POSTED'])).toBe(1);
  });

  it('si bloquean el mes de la fecha nueva entre la comprobación y la transacción, no entra nada en él', async () => {
    const { E, id, asientoId, aAbril } = await facturaDeMarzo();
    const colada = colarAlLlamar(planContable, 'asegurarPlanContableEmpresa', () => cambiarBloqueoMes(E, Y, 4, 'bloqueado'));

    const e = await error(aAbril());

    expect(colada.colado).toBe(true);
    expect(await fechaDe(id)).toBe(`${Y}-03-10`);
    expect(await estadoAsiento(asientoId)).toBe('POSTED');
    expect(await asientosDeGasto(E, ['POSTED'])).toBe(1);
    expect(e?.statusCode).toBe(400);
  });

  it('si bloquean el mes que tenía la factura entre la comprobación y la transacción, su asiento no cambia', async () => {
    const { E, id, asientoId, aAbril } = await facturaDeMarzo();
    const colada = colarAlLlamar(planContable, 'asegurarPlanContableEmpresa', () => cambiarBloqueoMes(E, Y, 3, 'bloqueado'));

    const e = await error(aAbril());

    expect(colada.colado).toBe(true);
    expect(await fechaDe(id)).toBe(`${Y}-03-10`);
    expect(await estadoAsiento(asientoId)).toBe('POSTED');
    expect(await asientosDeGasto(E, ['POSTED'])).toBe(1);
    expect(e?.statusCode).toBe(400);
  });
});
