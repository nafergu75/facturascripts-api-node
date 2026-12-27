/**
 * B9-2-02-R3, al anular la amortización apuntada de un mes. anularDotacionMes comprobaba
 * FUERA de su transacción que el mes del asiento aprobado seguía abierto y después lo dejaba
 * en REVERSED sin volver a mirar. Si entre medias otro usuario bloqueaba el mes o cerraba el
 * ejercicio, el gasto de amortización desaparecía de un periodo que ya no admite cambios.
 *
 * El orden se fuerza sin reloj: el bloqueo del mes o el cierre, enteros, se cuelan justo antes
 * de que la anulación abra su transacción. El ejercicio es siempre el año pasado.
 *
 * Necesita MySQL.
 */
import { describe, it, expect, afterAll, afterEach, jest } from '@jest/globals';
import { prisma } from '../config/database';
import { anularDotacionMes, calcularDotaciones, crearActivo } from '../services/arranque/inmovilizado.service';
import { ejecutarCierreEjercicio } from '../services/cierreEjercicio.service';
import { cambiarBloqueoMes } from '../services/periodos.service';
import { saldosPorCuenta } from './b7-e1-ayuda';
import { asientos, borrarEmpresasDePrueba, colarAntesDeLaTransaccion, conSaldo, empresaNueva, enY, error, USUARIO as U, Y } from './b9-2-02-r3-ayuda';

const MES = `${Y}-03`;

/** Empresa con un portátil comprado en marzo del año pasado y su amortización de marzo ya aprobada. */
async function empresaConDotacionAprobada() {
  const E = await empresaNueva('b9-2-02-r3-dot');
  await crearActivo(E, { descripcion: 'Portátil de mentira', subcuentaBien: '217', fechaAlta: `${Y}-03-01`, coste: 3650, coeficiente: 10 }, U);
  const { meses } = await calcularDotaciones(E, MES, U);
  expect(meses.map((m) => m.periodo)).toEqual([MES]);
  // Aprobada (lo que aquí importa es que el asiento ya cuenta en marzo).
  await prisma.journalEntry.update({ where: { id: meses[0].asiento!.id }, data: { estado: 'POSTED' } });
  return E;
}

const dotacionesVivas = (E: string) => prisma.dotacionAmortizacion.count({ where: { companyId: E, periodo: MES, anulada: false } });

describe('B9-2-02-R3: anular la amortización de un mes mientras lo bloquean o cierran el ejercicio', () => {
  afterAll(borrarEmpresasDePrueba, 60_000);
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('sin carrera, la amortización aprobada del mes se anula como siempre', async () => {
    const E = await empresaConDotacionAprobada();
    await anularDotacionMes(E, MES, U);
    expect(await asientos(E, ['POSTED'], 'AMORTIZACION')).toBe(0);
    expect(await asientos(E, ['REVERSED'], 'AMORTIZACION')).toBe(1);
    expect(await dotacionesVivas(E)).toBe(0);
  });

  it('si bloquean el mes entre la comprobación y la transacción, el asiento del mes bloqueado no cambia', async () => {
    const E = await empresaConDotacionAprobada();
    const colada = colarAntesDeLaTransaccion(() => cambiarBloqueoMes(E, Y, 3, 'bloqueado'));

    const e = await error(anularDotacionMes(E, MES, U));

    expect(colada.colado).toBe(true);
    expect(await asientos(E, ['POSTED'], 'AMORTIZACION')).toBe(1);
    expect(await asientos(E, ['REVERSED'], 'AMORTIZACION')).toBe(0);
    expect(await dotacionesVivas(E)).toBe(1);
    expect(e?.statusCode).toBe(400);
  });

  it('si cierran el ejercicio entre la comprobación y la transacción, el año cerrado sigue a cero', async () => {
    const E = await empresaConDotacionAprobada();
    const colada = colarAntesDeLaTransaccion(() => ejecutarCierreEjercicio(E, Y));

    const e = await error(anularDotacionMes(E, MES, U));

    expect(colada.resultado).toBeTruthy();
    expect((await prisma.fiscalYear.findFirst({ where: { companyId: E, label: String(Y) } }))?.estado).toBe('CLOSED');
    expect(await asientos(E, ['REVERSED'], 'AMORTIZACION')).toBe(0);
    expect(conSaldo(await saldosPorCuenta(E, enY))).toEqual({});
    expect(e?.statusCode).toBe(400);
  });
});
