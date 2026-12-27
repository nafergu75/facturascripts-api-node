/**
 * B9-2-02-R3, en los cobros y pagos de las facturas pendientes del año anterior (partidas).
 * Cobrar una partida comprobaba la fecha FUERA de su transacción y grababa el asiento en
 * firme sin volver a mirarla; anular el cobro decidía fuera si el mes seguía abierto y dentro
 * dejaba el asiento en REVERSED. Si entre medias otro usuario bloqueaba el mes o cerraba el
 * ejercicio, el cobro (o su anulación) cambiaba un periodo que ya no admite apuntes.
 *
 * El orden se fuerza sin reloj: el bloqueo del mes o el cierre, enteros, se cuelan justo antes
 * de que la operación abra su transacción. El ejercicio es siempre el año pasado.
 *
 * Necesita MySQL.
 */
import { describe, it, expect, afterAll, afterEach, jest } from '@jest/globals';
import { prisma } from '../config/database';
import { anularLiquidacion, liquidarPartida } from '../services/arranque/partidas.service';
import { ejecutarCierreEjercicio } from '../services/cierreEjercicio.service';
import { cambiarBloqueoMes } from '../services/periodos.service';
import { saldosPorCuenta } from './b7-e1-ayuda';
import { asientos, borrarEmpresasDePrueba, colarAntesDeConReintento, conSaldo, empresaNueva, enY, error, USUARIO as U, Y } from './b9-2-02-r3-ayuda';

const FECHA = `${Y}-03-10`;

/** Empresa con una factura de un cliente pendiente a 31-12 del año anterior (500), ya en la apertura. */
async function empresaConPartida() {
  const E = await empresaNueva('b9-2-02-r3-part');
  const carga = await prisma.cargaArranque.create({ data: { companyId: E, ejercicio: Y, version: 1, tipo: 'PROVISIONAL', estado: 'CONFIRMADA', ficheros: [], createdBy: U } });
  await prisma.journalEntry.create({
    data: {
      companyId: E,
      fecha: new Date(Date.UTC(Y, 0, 1)),
      numeroAsiento: 'APE-00001',
      descripcion: 'Apertura de mentira',
      origen: 'MANUAL',
      estado: 'POSTED',
      lineas: {
        create: [
          { companyId: E, accountCode: '4300000001', accountName: 'Cliente de Mentira SL', debe: 500, haber: 0 },
          { companyId: E, accountCode: '100', accountName: 'Capital social', debe: 0, haber: 500 },
        ],
      },
    },
  });
  const p = await prisma.partidaPendiente.create({
    data: { companyId: E, cargaId: carga.id, tipo: 'COBRO', subcuenta: '4300000001', numeroDocumento: 'F-0001', importeOriginal: 500, importePendiente: 500 },
  });
  return { E, partidaId: p.id, cobrar: () => liquidarPartida(E, p.id, { fecha: FECHA, caja: true }, U) };
}

const cobrosActivos = (E: string) => prisma.invoicePayment.count({ where: { companyId: E, invoiceType: 'PARTIDA', estado: 'ACTIVO' } });

describe('B9-2-02-R3: cobrar una partida o anular su cobro mientras se bloquea el mes o se cierra el ejercicio', () => {
  afterAll(borrarEmpresasDePrueba, 60_000);
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('sin carrera, la partida se cobra y el cobro se anula como siempre', async () => {
    const { E, cobrar } = await empresaConPartida();
    const r = await cobrar();
    expect(r.partida.estado).toBe('LIQUIDADA');
    expect(await asientos(E, ['POSTED'], 'TESORERIA')).toBe(1);
    const a = await anularLiquidacion(E, r.liquidacion.id, {}, U);
    expect(a.contraasiento).toBe(false);
    expect(await asientos(E, ['POSTED'], 'TESORERIA')).toBe(0);
    expect(await asientos(E, ['REVERSED'], 'TESORERIA')).toBe(1);
  });

  it('cobro: si bloquean el mes entre la comprobación y la transacción, no entra en el mes bloqueado', async () => {
    const { E, cobrar } = await empresaConPartida();
    const colada = colarAntesDeConReintento(() => cambiarBloqueoMes(E, Y, 3, 'bloqueado'));

    const e = await error(cobrar());

    expect(colada.colado).toBe(true);
    expect(await cobrosActivos(E)).toBe(0);
    expect(await asientos(E, ['POSTED'], 'TESORERIA')).toBe(0);
    expect(e?.statusCode).toBe(400);
  });

  it('cobro: si cierran el ejercicio entre la comprobación y la transacción, el año cerrado sigue a cero', async () => {
    const { E, cobrar } = await empresaConPartida();
    const colada = colarAntesDeConReintento(() => ejecutarCierreEjercicio(E, Y));

    const e = await error(cobrar());

    expect(colada.resultado).toBeTruthy();
    expect((await prisma.fiscalYear.findFirst({ where: { companyId: E, label: String(Y) } }))?.estado).toBe('CLOSED');
    expect(await cobrosActivos(E)).toBe(0);
    expect(conSaldo(await saldosPorCuenta(E, enY))).toEqual({});
    expect(e?.statusCode).toBe(400);
  });

  it('anulación: si bloquean el mes entre la comprobación y la transacción, el asiento del mes bloqueado no cambia', async () => {
    const { E, cobrar } = await empresaConPartida();
    const r = await cobrar();
    const colada = colarAntesDeConReintento(() => cambiarBloqueoMes(E, Y, 3, 'bloqueado'));

    const e = await error(anularLiquidacion(E, r.liquidacion.id, {}, U));

    expect(colada.colado).toBe(true);
    // El asiento del cobro sigue contando en el mes bloqueado; el cobro, activo (se anula después con contraasiento).
    expect(await asientos(E, ['POSTED'], 'TESORERIA')).toBe(1);
    expect(await asientos(E, ['REVERSED'], 'TESORERIA')).toBe(0);
    expect(await cobrosActivos(E)).toBe(1);
    expect(e?.statusCode).toBe(400);
  });
});
