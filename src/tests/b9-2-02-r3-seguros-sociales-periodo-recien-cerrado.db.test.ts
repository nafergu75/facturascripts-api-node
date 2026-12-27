/**
 * B9-2-02-R3, al pagar los seguros sociales de un mes y al anular ese pago.
 * pagarSegurosSociales comprobaba la fecha del pago FUERA de su transacción y grababa el
 * asiento en firme sin volver a mirarla; anularPagoSegurosSociales decidía fuera si el mes
 * del pago seguía abierto y dentro dejaba el asiento en REVERSED. Si entre medias otro usuario
 * bloqueaba el mes, el pago (o su anulación) cambiaba un mes que ya no admite apuntes.
 *
 * El orden se fuerza sin reloj: el bloqueo del mes, entero, se cuela justo antes de que la
 * operación abra su transacción. El ejercicio es siempre el año pasado.
 *
 * Necesita MySQL.
 */
import { describe, it, expect, afterAll, afterEach, jest } from '@jest/globals';
import { prisma } from '../config/database';
import { anularPagoSegurosSociales, pagarSegurosSociales } from '../services/nominas/segurosSociales';
import { cambiarBloqueoMes } from '../services/periodos.service';
import { asientos, borrarEmpresasDePrueba, colarAntesDeLaTransaccion, empresaConNomina, error, Y } from './b9-2-02-r3-ayuda';

/** Los seguros sociales de marzo (50,80 + 240), pagados en efectivo en abril. */
const PAGO = { fecha: `${Y}-04-28`, caja: true };
const liquidacionesEn = (E: string, estado: string) => prisma.liquidacionSS.count({ where: { companyId: E, estado } });

describe('B9-2-02-R3: pagar los seguros sociales o anular su pago mientras se bloquea el mes', () => {
  afterAll(borrarEmpresasDePrueba, 60_000);
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('sin carrera, los seguros sociales se pagan y el pago se anula como siempre', async () => {
    const E = await empresaConNomina('b9-2-02-r3-ss', true);
    expect((await pagarSegurosSociales(E, Y, 3, PAGO)).importe).toBe(290.8);
    expect(await asientos(E, ['POSTED'], 'SEG_SOCIAL')).toBe(1);
    await anularPagoSegurosSociales(E, Y, 3);
    expect(await asientos(E, ['POSTED'], 'SEG_SOCIAL')).toBe(0);
    expect(await asientos(E, ['REVERSED'], 'SEG_SOCIAL')).toBe(1);
    expect(await liquidacionesEn(E, 'PENDIENTE')).toBe(1);
  });

  it('pago: si bloquean el mes entre la comprobación y la transacción, no entra en el mes bloqueado', async () => {
    const E = await empresaConNomina('b9-2-02-r3-ss', true);
    const colada = colarAntesDeLaTransaccion(() => cambiarBloqueoMes(E, Y, 4, 'bloqueado'));

    const e = await error(pagarSegurosSociales(E, Y, 3, PAGO));

    expect(colada.colado).toBe(true);
    expect(await asientos(E, ['POSTED'], 'SEG_SOCIAL')).toBe(0);
    expect(await liquidacionesEn(E, 'PAGADA')).toBe(0);
    expect(e?.statusCode).toBe(400);
  });

  it('anulación: si bloquean el mes entre la comprobación y la transacción, el asiento del mes bloqueado no cambia', async () => {
    const E = await empresaConNomina('b9-2-02-r3-ss', true);
    await pagarSegurosSociales(E, Y, 3, PAGO);
    const colada = colarAntesDeLaTransaccion(() => cambiarBloqueoMes(E, Y, 4, 'bloqueado'));

    const e = await error(anularPagoSegurosSociales(E, Y, 3));

    expect(colada.colado).toBe(true);
    expect(await asientos(E, ['POSTED'], 'SEG_SOCIAL')).toBe(1);
    expect(await asientos(E, ['REVERSED'], 'SEG_SOCIAL')).toBe(0);
    expect(await liquidacionesEn(E, 'PAGADA')).toBe(1);
    expect(e?.statusCode).toBe(400);
  });
});
