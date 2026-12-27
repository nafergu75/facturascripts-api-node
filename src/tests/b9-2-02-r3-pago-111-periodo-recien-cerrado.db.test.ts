/**
 * B9-2-02-R3, al pagar el modelo 111 y al anular ese pago. pagarModelo111 comprobaba la fecha
 * del pago FUERA de su transacción y grababa el asiento en firme sin volver a mirarla;
 * anularPagoModelo111 decidía fuera si el mes del pago seguía abierto y dentro dejaba el
 * asiento en REVERSED. Si entre medias otro usuario bloqueaba el mes, el pago (o su anulación)
 * cambiaba un mes que ya no admite apuntes.
 *
 * El orden se fuerza sin reloj: el bloqueo del mes, entero, se cuela justo antes de que la
 * operación abra su transacción. El ejercicio es siempre el año pasado.
 *
 * Necesita MySQL.
 */
import { describe, it, expect, afterAll, afterEach, jest } from '@jest/globals';
import { prisma } from '../config/database';
import { anularPagoModelo111, pagarModelo111 } from '../services/nominas/tesoreria';
import { cambiarBloqueoMes } from '../services/periodos.service';
import { borrarEmpresasDePrueba, colarAntesDeLaTransaccion, empresaConNomina, error, Y } from './b9-2-02-r3-ayuda';

/** El 111 del primer trimestre (16 de IRPF de la nómina de marzo), pagado en efectivo en abril. */
const PAGO = { fecha: `${Y}-04-20`, caja: true };
const pagos111 = (E: string, estados: string[]) => prisma.journalEntry.count({ where: { companyId: E, invoiceType: { startsWith: 'MODELO_111' }, estado: { in: estados } } });

describe('B9-2-02-R3: pagar el 111 o anular su pago mientras se bloquea el mes', () => {
  afterAll(borrarEmpresasDePrueba, 60_000);
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('sin carrera, el 111 se paga y el pago se anula como siempre', async () => {
    const E = await empresaConNomina('b9-2-02-r3-111', true);
    expect((await pagarModelo111(E, Y, '1T', PAGO)).importe).toBe(16);
    expect(await pagos111(E, ['POSTED'])).toBe(1);
    const a = await anularPagoModelo111(E, Y, '1T');
    expect(a.contraasiento).toBeNull();
    expect(await pagos111(E, ['POSTED'])).toBe(0);
    expect(await pagos111(E, ['REVERSED'])).toBe(1);
  });

  it('pago: si bloquean el mes entre la comprobación y la transacción, no entra en el mes bloqueado', async () => {
    const E = await empresaConNomina('b9-2-02-r3-111', true);
    const colada = colarAntesDeLaTransaccion(() => cambiarBloqueoMes(E, Y, 4, 'bloqueado'));

    const e = await error(pagarModelo111(E, Y, '1T', PAGO));

    expect(colada.colado).toBe(true);
    expect(await pagos111(E, ['POSTED'])).toBe(0);
    expect(e?.statusCode).toBe(400);
  });

  it('anulación: si bloquean el mes entre la comprobación y la transacción, el asiento del mes bloqueado no cambia', async () => {
    const E = await empresaConNomina('b9-2-02-r3-111', true);
    await pagarModelo111(E, Y, '1T', PAGO);
    const colada = colarAntesDeLaTransaccion(() => cambiarBloqueoMes(E, Y, 4, 'bloqueado'));

    const e = await error(anularPagoModelo111(E, Y, '1T'));

    expect(colada.colado).toBe(true);
    expect(await pagos111(E, ['POSTED'])).toBe(1);
    expect(await pagos111(E, ['REVERSED'])).toBe(0);
    expect(e?.statusCode).toBe(400);
  });
});
