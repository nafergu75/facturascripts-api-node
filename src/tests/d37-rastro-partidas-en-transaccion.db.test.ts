/**
 * D37 (partidas de 2026): el rastro de cobrar o pagar una factura pendiente de 2026 y el de
 * anular esa liquidación se graban DENTRO de la transacción que crea o anula el cobro y su
 * asiento. Si el rastro no se puede escribir, no queda nada grabado.
 * Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterEach, jest } from '@jest/globals';
import { prisma } from '../config/database';
import * as auditoria from '../services/auditoria.service';
import { anularLiquidacion, liquidarPartida } from '../services/arranque/partidas.service';
import { BD_DE_PRUEBAS } from './b9-ayuda-ventas';
import { AJUSTES_A, ficherosEmpresaA } from './fixtures/arranque/generar';
import { empresaDePrueba, traerCarga, USUARIO_PRUEBA } from './fixtures/arranque/importar';

const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;
const E = `d37p-${Date.now()}`;
const U = USUARIO_PRUEBA;

/** El rastro no se puede escribir, ni por la vía de fuera de la transacción ni por la de dentro. */
function rastroRoto(): void {
  jest.spyOn(prisma.auditLog, 'create').mockRejectedValue(new Error('corte al escribir el rastro') as never);
  jest.spyOn(auditoria, 'registrarAuditoriaEnTransaccion').mockRejectedValue(new Error('corte al escribir el rastro'));
}
const partida = (doc: string) => prisma.partidaPendiente.findFirstOrThrow({ where: { companyId: E, numeroDocumento: doc, estado: { not: 'ANULADA' } } });
const pagos = (id: string) => prisma.invoicePayment.findMany({ where: { companyId: E, invoiceType: 'PARTIDA', invoiceId: id } });
const asientos = (id: string) => prisma.journalEntry.findMany({ where: { companyId: E, invoiceType: 'PARTIDA', invoiceId: id } });
const rastro = (id: string, action: string) => prisma.auditLog.findMany({ where: { companyId: E, resourceId: id, action } });

describeBd('D37: el rastro de las partidas de 2026 va en la misma transacción', () => {
  beforeAll(async () => {
    await empresaDePrueba(E);
    await traerCarga(E, Object.values(ficherosEmpresaA()), AJUSTES_A);
  }, 240_000);

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('si el rastro falla al cobrar una partida, no queda cobro, ni asiento, y la partida sigue pendiente', async () => {
    const p = await partida('A-2026-001');
    rastroRoto();
    const r = await liquidarPartida(E, p.id, { fecha: '2027-01-20', importe: 10, caja: true }, U).then(
      () => 'grabado',
      (e: Error) => e.message,
    );
    jest.restoreAllMocks();

    expect(r).toBe('corte al escribir el rastro');
    expect(await pagos(p.id)).toHaveLength(0);
    expect(await asientos(p.id)).toHaveLength(0);
    expect((await partida('A-2026-001')).estado).toBe('PENDIENTE');
  }, 60_000);

  it('en el caso normal queda UNA fila por liquidación y otra por anulación, con la acción y el detalle de siempre', async () => {
    const p = await partida('A-2026-001');
    const { liquidacion } = await liquidarPartida(E, p.id, { fecha: '2027-01-20', importe: 10, caja: true }, U);
    const filas = await rastro(p.id, 'PARTIDA_LIQUIDADA');
    expect(filas).toHaveLength(1);
    expect(filas[0]).toMatchObject({ userId: U, companyId: E, resourceType: 'PartidaPendiente' });
    expect(filas[0].meta).toEqual({ pagoId: liquidacion.id, movimientoId: null });

    const { contraasiento } = await anularLiquidacion(E, liquidacion.id, {}, U);
    expect(contraasiento).toBe(false);
    const anuladas = await rastro(p.id, 'PARTIDA_LIQUIDACION_ANULADA');
    expect(anuladas).toHaveLength(1);
    expect(anuladas[0]).toMatchObject({ userId: U, companyId: E, resourceType: 'PartidaPendiente' });
    expect(anuladas[0].meta).toEqual({ pagoId: liquidacion.id, contraasiento: false });
  }, 60_000);

  it('si el rastro falla al anular una liquidación, sigue activa, con su asiento contabilizado y la partida como estaba', async () => {
    const p = await partida('A-2026-002');
    const { liquidacion } = await liquidarPartida(E, p.id, { fecha: '2027-01-21', caja: true }, U);
    expect((await partida('A-2026-002')).estado).toBe('LIQUIDADA');

    rastroRoto();
    const r = await anularLiquidacion(E, liquidacion.id, {}, U).then(
      () => 'anulado',
      (e: Error) => e.message,
    );
    jest.restoreAllMocks();

    expect(r).toBe('corte al escribir el rastro');
    const [pago] = await pagos(p.id);
    expect(pago.estado).toBe('ACTIVO');
    expect((await asientos(p.id)).map((a) => a.estado)).toEqual(['POSTED']);
    expect((await partida('A-2026-002')).estado).toBe('LIQUIDADA');
    expect(await rastro(p.id, 'PARTIDA_LIQUIDACION_ANULADA')).toHaveLength(0);
  }, 60_000);
});
