/**
 * B9-2-02-R3, al pagar las nóminas de un mes y al anular ese pago. pagarNominas comprobaba la
 * fecha del pago FUERA de su transacción y grababa el asiento en firme sin volver a mirarla;
 * anularPagoNominas decidía fuera si el mes del pago seguía abierto y dentro dejaba el asiento
 * en REVERSED. Si entre medias otro usuario bloqueaba el mes o cerraba el ejercicio, el pago
 * (o su anulación) cambiaba un periodo que ya no admite apuntes.
 *
 * El orden se fuerza sin reloj: el bloqueo del mes o el cierre, enteros, se cuelan justo antes
 * de que la operación abra su transacción. El ejercicio es siempre el año pasado.
 *
 * Necesita MySQL.
 */
import { describe, it, expect, afterAll, afterEach, jest } from '@jest/globals';
import { prisma } from '../config/database';
import { ejecutarCierreEjercicio } from '../services/cierreEjercicio.service';
import { anularPagoNominas, pagarNominas } from '../services/nominas/tesoreria';
import { cambiarBloqueoMes } from '../services/periodos.service';
import { saldosPorCuenta } from './b7-e1-ayuda';
import { asientos, borrarEmpresasDePrueba, colarAntesDeLaTransaccion, conSaldo, empresaConNomina, enY, error, Y } from './b9-2-02-r3-ayuda';

/** El pago, en efectivo y en abril: el mes que se bloquea es el del pago, no el de la nómina. */
const PAGO = { fecha: `${Y}-04-05`, caja: true };
const nominasEn = (E: string, estado: string) => prisma.nomina.count({ where: { companyId: E, estado } });

describe('B9-2-02-R3: pagar las nóminas o anular su pago mientras se bloquea el mes o se cierra el ejercicio', () => {
  afterAll(borrarEmpresasDePrueba, 60_000);
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('sin carrera, las nóminas se pagan y el pago se anula como siempre', async () => {
    const E = await empresaConNomina('b9-2-02-r3-pnom', true);
    expect((await pagarNominas(E, Y, 3, PAGO)).pagadas).toBe(1);
    expect(await asientos(E, ['POSTED'], 'NOMINA_PAGO')).toBe(1);
    const a = await anularPagoNominas(E, Y, 3);
    expect(a.contraasientos).toEqual([]);
    expect(await asientos(E, ['POSTED'], 'NOMINA_PAGO')).toBe(0);
    expect(await asientos(E, ['REVERSED'], 'NOMINA_PAGO')).toBe(1);
  });

  it('pago: si bloquean el mes entre la comprobación y la transacción, no entra en el mes bloqueado', async () => {
    const E = await empresaConNomina('b9-2-02-r3-pnom', true);
    const colada = colarAntesDeLaTransaccion(() => cambiarBloqueoMes(E, Y, 4, 'bloqueado'));

    const e = await error(pagarNominas(E, Y, 3, PAGO));

    expect(colada.colado).toBe(true);
    expect(await asientos(E, ['POSTED'], 'NOMINA_PAGO')).toBe(0);
    expect(await nominasEn(E, 'CONTABILIZADA')).toBe(1);
    expect(e?.statusCode).toBe(400);
  });

  it('pago: si cierran el ejercicio entre la comprobación y la transacción, el año cerrado sigue a cero', async () => {
    const E = await empresaConNomina('b9-2-02-r3-pnom', true);
    const colada = colarAntesDeLaTransaccion(() => ejecutarCierreEjercicio(E, Y));

    const e = await error(pagarNominas(E, Y, 3, PAGO));

    expect(colada.resultado).toBeTruthy();
    expect((await prisma.fiscalYear.findFirst({ where: { companyId: E, label: String(Y) } }))?.estado).toBe('CLOSED');
    expect(await nominasEn(E, 'CONTABILIZADA')).toBe(1);
    expect(conSaldo(await saldosPorCuenta(E, enY))).toEqual({});
    expect(e?.statusCode).toBe(400);
  });

  it('anulación: si bloquean el mes entre la comprobación y la transacción, el asiento del mes bloqueado no cambia', async () => {
    const E = await empresaConNomina('b9-2-02-r3-pnom', true);
    await pagarNominas(E, Y, 3, PAGO);
    const colada = colarAntesDeLaTransaccion(() => cambiarBloqueoMes(E, Y, 4, 'bloqueado'));

    const e = await error(anularPagoNominas(E, Y, 3));

    expect(colada.colado).toBe(true);
    expect(await asientos(E, ['POSTED'], 'NOMINA_PAGO')).toBe(1);
    expect(await asientos(E, ['REVERSED'], 'NOMINA_PAGO')).toBe(0);
    expect(await nominasEn(E, 'PAGADA')).toBe(1);
    expect(e?.statusCode).toBe(400);
  });
});
