/**
 * Bloque 7, C1 — conciliacion bancaria (PR 19): al anular el cobro o el pago de una
 * factura pendiente de 2026 (partida), el movimiento del banco que se habia casado con
 * SU ASIENTO vuelve a quedar pendiente. Antes solo se soltaba el que se concilio con la
 * partida («partida:<id>»); el enlazado con el asiento («asiento:<id>») se quedaba
 * conciliado con un asiento anulado.
 *
 * Con el mes abierto (el asiento pasa a anulado) y con el mes bloqueado (contraasiento).
 *
 * Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { randomBytes } from 'crypto';
import { prisma } from '../config/database';
import { anularLiquidacion, liquidarPartida } from '../services/arranque/partidas.service';
import { treasuryService } from '../services/treasury.service';
import { AJUSTES_A, ficherosEmpresaA } from './fixtures/arranque/generar';
import { empresaDePrueba, traerCarga, USUARIO_PRUEBA } from './fixtures/arranque/importar';
import { borrarEmpresas } from './b7-c1-limpieza';

const E = `b7c1-liq-${Date.now()}-${randomBytes(3).toString('hex')}`;
const U = USUARIO_PRUEBA;
let banco = '';

const partida = (doc: string) => prisma.partidaPendiente.findFirstOrThrow({ where: { companyId: E, numeroDocumento: doc, estado: { not: 'ANULADA' } } });
const mov = (id: string) => prisma.bankMovement.findUniqueOrThrow({ where: { id } });
const bloquear = (mes: number, estado: 'bloqueado' | 'abierto') =>
  prisma.periodo.upsert({
    where: { companyId_ejercicio_mes: { companyId: E, ejercicio: 2027, mes } },
    create: { companyId: E, ejercicio: 2027, mes, estado },
    update: { estado },
  });

/** Paga la partida por el banco y casa un cargo del extracto con el asiento de ese pago. */
async function pagoCasadoConSuAsiento(doc: string, fecha: string) {
  const p = await partida(doc);
  const { liquidacion } = await liquidarPartida(E, p.id, { fecha, cuentaBancariaId: banco }, U);
  const pago = await prisma.invoicePayment.findUniqueOrThrow({ where: { id: liquidacion.id } });
  const cargo = await prisma.bankMovement.create({ data: { companyId: E, cuentaBancariaId: banco, fecha, importe: -Number(pago.importe), concepto: `Pago ${doc}`, origen: 'CSV' } });
  // Por el camino real: el asiento del pago se propone para el cargo y se enlaza.
  const { asientos } = await treasuryService.propuestasDeMovimiento(E, cargo.id);
  expect(asientos.map((a) => a.id)).toEqual([pago.journalEntryId]);
  await treasuryService.conciliarMovimiento(E, cargo.id, 'asiento', pago.journalEntryId, U);
  expect(await mov(cargo.id)).toMatchObject({ conciliado: true, referencia: `asiento:${pago.journalEntryId}` });
  return { pagoId: pago.id, asientoId: pago.journalEntryId!, cargoId: cargo.id };
}

beforeAll(async () => {
  await empresaDePrueba(E);
  await traerCarga(E, Object.values(ficherosEmpresaA()), AJUSTES_A);
  banco = (await prisma.bankAccount.findFirstOrThrow({ where: { companyId: E, subcuentaCodigo: '5720000001' } })).id;
}, 120_000);

afterAll(async () => {
  await borrarEmpresas([E]);
}, 60_000);

describe('anular el pago de una factura pendiente de 2026 casado con un movimiento por su asiento', () => {
  it('con el mes abierto: el asiento queda anulado y el movimiento, pendiente y sin proponer ese asiento', async () => {
    const { pagoId, asientoId, cargoId } = await pagoCasadoConSuAsiento('FP-77', '2027-01-15');
    const r = await anularLiquidacion(E, pagoId, {}, U);
    expect(r.contraasiento).toBe(false);
    expect((await prisma.journalEntry.findUniqueOrThrow({ where: { id: asientoId } })).estado).toBe('REVERSED');
    expect(await mov(cargoId)).toMatchObject({ conciliado: false, referencia: null });
    expect((await treasuryService.propuestasDeMovimiento(E, cargoId)).asientos.map((a) => a.id)).not.toContain(asientoId);
  });

  it('con el mes bloqueado (contraasiento): el movimiento también vuelve a quedar pendiente', async () => {
    const { pagoId, asientoId, cargoId } = await pagoCasadoConSuAsiento('L-0330', '2027-02-10');
    await bloquear(2, 'bloqueado');
    try {
      const r = await anularLiquidacion(E, pagoId, { fecha: '2027-03-01' }, U);
      expect(r.contraasiento).toBe(true);
      // El asiento original sigue apuntado (lo compensa el contraasiento), pero ya no sostiene la conciliación.
      expect((await prisma.journalEntry.findUniqueOrThrow({ where: { id: asientoId } })).estado).toBe('POSTED');
      expect(await mov(cargoId)).toMatchObject({ conciliado: false, referencia: null });
    } finally {
      await bloquear(2, 'abierto');
    }
  });
});
