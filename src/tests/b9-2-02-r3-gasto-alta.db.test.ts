/**
 * B9-2-02-R3, en el alta de una factura de gasto con su asiento. registrarGasto comprobaba la
 * fecha FUERA de su transacción y dentro grababa la factura y el asiento sin volver a mirarla.
 * Si entre medias otro usuario bloqueaba el mes o cerraba el ejercicio, la compra quedaba
 * contabilizada en un periodo que ya no admite apuntes (y el año cerrado dejaba de estar a cero).
 *
 * El orden se fuerza sin depender del reloj: el bloqueo del mes o el cierre, enteros, se cuelan
 * cuando el alta ya ha comprobado la fecha y todavía no ha abierto su transacción (al asegurar
 * el plan contable, que es lo último que hace antes). Vale igual con una sola conexión. El
 * ejercicio es siempre el año pasado.
 *
 * Necesita MySQL.
 */
import { describe, it, expect, afterAll, afterEach, jest } from '@jest/globals';
import { prisma } from '../config/database';
import * as planContable from '../services/chart-of-accounts.service';
import { ejecutarCierreEjercicio } from '../services/cierreEjercicio.service';
import { registrarGasto } from '../services/expense-invoices.service';
import { cambiarBloqueoMes } from '../services/periodos.service';
import { saldosPorCuenta } from './b7-e1-ayuda';
import { asientosDeGasto, borrarEmpresasDePrueba, colarAlLlamar, conSaldo, empresaConProveedor, enY, error, facturaGasto, USUARIO, Y } from './b9-2-02-r3-compras-ayuda';

const facturas = (E: string) => prisma.expenseInvoice.count({ where: { companyId: E } });
const alta = (E: string, supplierId: string, contabilizar: 'POSTED' | 'DRAFT' = 'POSTED') =>
  registrarGasto(E, facturaGasto(supplierId, '03-10'), { contabilizar, userId: USUARIO });

describe('B9-2-02-R3: registrar una factura de gasto mientras se bloquea el mes o se cierra el ejercicio', () => {
  afterAll(borrarEmpresasDePrueba, 60_000);

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('sin carrera, la factura se registra con su asiento como siempre', async () => {
    const { E, supplierId } = await empresaConProveedor('b9-2-02-r3-alta');
    const r = await alta(E, supplierId);
    expect(r.factura.estado).toBe('ACCOUNTED');
    expect(await asientosDeGasto(E, ['POSTED'])).toBe(1);
  });

  it('si bloquean el mes entre la comprobación y la transacción, la factura no entra en el mes bloqueado', async () => {
    const { E, supplierId } = await empresaConProveedor('b9-2-02-r3-alta');
    const colada = colarAlLlamar(planContable, 'asegurarPlanContableEmpresa', () => cambiarBloqueoMes(E, Y, 3, 'bloqueado'));

    const e = await error(alta(E, supplierId));

    expect(colada.colado).toBe(true);
    expect(await facturas(E)).toBe(0);
    expect(await asientosDeGasto(E, ['POSTED', 'DRAFT'])).toBe(0);
    expect(e?.statusCode).toBe(400);
  });

  it('el borrador del lector tampoco entra en un mes que bloquean entre la comprobación y la transacción', async () => {
    const { E, supplierId } = await empresaConProveedor('b9-2-02-r3-alta');
    const colada = colarAlLlamar(planContable, 'asegurarPlanContableEmpresa', () => cambiarBloqueoMes(E, Y, 3, 'bloqueado'));

    const e = await error(alta(E, supplierId, 'DRAFT'));

    expect(colada.colado).toBe(true);
    expect(await facturas(E)).toBe(0);
    expect(e?.statusCode).toBe(400);
  });

  it('si cierran el ejercicio entre la comprobación y la transacción, el año cerrado sigue a cero', async () => {
    const { E, supplierId } = await empresaConProveedor('b9-2-02-r3-alta');
    // Algo que cerrar: 500 de ventas cobradas por banco en enero.
    await prisma.journalEntry.create({
      data: {
        companyId: E,
        fecha: new Date(`${Y}-01-20T00:00:00Z`),
        numeroAsiento: `B9202R3-ALTA-${E.slice(-8)}`,
        descripcion: 'Ventas de enero',
        origen: 'FACTURA_INGRESO',
        estado: 'POSTED',
        lineas: { create: [{ accountCode: '572', accountName: '572', debe: 500, haber: 0, companyId: E }, { accountCode: '700', accountName: '700', debe: 0, haber: 500, companyId: E }] },
      },
    });
    const colada = colarAlLlamar(planContable, 'asegurarPlanContableEmpresa', () => ejecutarCierreEjercicio(E, Y));

    const e = await error(alta(E, supplierId));

    expect(colada.resultado).toBeTruthy();
    expect((await prisma.fiscalYear.findFirst({ where: { companyId: E, label: String(Y) } }))?.estado).toBe('CLOSED');
    expect(await facturas(E)).toBe(0);
    expect(conSaldo(await saldosPorCuenta(E, enY))).toEqual({});
    expect(e?.statusCode).toBe(400);
  });
});
