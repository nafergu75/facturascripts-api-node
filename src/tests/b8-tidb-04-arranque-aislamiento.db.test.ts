/**
 * B8-TIDB-04: «Traer la contabilidad de 2026». Aplicar una fase, deshacer la carga y los
 * guardados del seguimiento (avisos, datos fiscales, bancos) bloquean la fila de la carga
 * con FOR UPDATE y la releen con una lectura normal. En TiDB esa relectura ve la foto del
 * inicio de la transaccion (la segunda llamada no veria el cursor ya avanzado y repetiria
 * la fase) salvo que la transaccion se abra en READ COMMITTED.
 *
 * En MariaDB la carrera no se reproduce: se fija el aislamiento de esas transacciones y
 * que dos llamadas a la vez se siguen comportando igual.
 *
 * Necesita MySQL.
 */
import { describe, it, expect, jest } from '@jest/globals';
import { prisma } from '../config/database';
import { aplicarFase, confirmarCarga } from '../services/arranque/aplicar.service';
import { subirYAnalizar } from '../services/arranque/cargas.service';
import { deshacerCarga } from '../services/arranque/deshacer.service';
import { aceptarAviso, guardarBancos, guardarDatosFiscales } from '../services/arranque/seguimiento.service';
import { AJUSTES_A, ficherosEmpresaA } from './fixtures/arranque/generar';
import { aplicarTodo, empresaDePrueba, traerCarga, TODOS, USUARIO_PRUEBA } from './fixtures/arranque/importar';

const SUFIJO = Date.now();
const U = USUARIO_PRUEBA;

/** Aislamiento con el que se ha abierto cada transaccion interactiva desde que se creo (o se limpio) el espia. */
function aislamientos(espia: { mock: { calls: unknown[][] } }): Array<string | undefined> {
  return espia.mock.calls.filter((c) => typeof c[0] === 'function').map((c) => (c[1] as { isolationLevel?: string } | undefined)?.isolationLevel);
}
function todasEnLeerConfirmado(espia: { mock: { calls: unknown[][] } }) {
  const vistos = aislamientos(espia);
  expect(vistos.length).toBeGreaterThan(0);
  expect(vistos).toEqual(vistos.map(() => 'ReadCommitted'));
}

describe('B8-TIDB-04: la carga de arranque en READ COMMITTED', () => {
  it('aplicar una fase: READ COMMITTED, y dos a la vez dan una hecha y un 409', async () => {
    const E = `b8-tidb-04-apl-${SUFIJO}`;
    await empresaDePrueba(E);
    const r = await subirYAnalizar(E, 2027, U, Object.values(ficherosEmpresaA()), AJUSTES_A, TODOS);
    await confirmarCarga(E, 2027, r.carga.id, r.vista.huella, U);
    // La primera fase (plan y terceros) prepara el plan antes de su transaccion: se deja pasar.
    await aplicarFase(E, 2027, r.carga.id, U);

    const espia = jest.spyOn(prisma, '$transaction');
    try {
      await aplicarFase(E, 2027, r.carga.id, U);
      todasEnLeerConfirmado(espia);

      espia.mockClear();
      // Hasta que la siguiente fase sea la del inmovilizado (la que duplicaria bienes).
      for (let i = 0; i < 40; i++) {
        const c = await prisma.cargaArranque.findUniqueOrThrow({ where: { id: r.carga.id } });
        const pendiente = (c.fases as Array<{ fase: string; estado: string }>).find((f) => f.estado === 'PENDIENTE');
        if (pendiente?.fase === 'INMOVILIZADO') break;
        await aplicarFase(E, 2027, r.carga.id, U);
      }
      espia.mockClear();
      const dos = await Promise.allSettled([aplicarFase(E, 2027, r.carga.id, U), aplicarFase(E, 2027, r.carga.id, U)]);
      expect(dos.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
      expect(((dos.find((x) => x.status === 'rejected') as PromiseRejectedResult).reason as { statusCode?: number }).statusCode).toBe(409);
      todasEnLeerConfirmado(espia);
    } finally {
      espia.mockRestore();
    }
    expect(await prisma.activoFijo.count({ where: { companyId: E } })).toBe(2);
    await aplicarTodo(E, r.carga.id);
    expect(await prisma.activoFijo.count({ where: { companyId: E } })).toBe(2);
  }, 180_000);

  it('seguimiento (aviso, datos fiscales y bancos) y deshacer: READ COMMITTED, y guardados a la vez no se pisan', async () => {
    const E = `b8-tidb-04-seg-${SUFIJO}`;
    await empresaDePrueba(E);
    const { r } = await traerCarga(E, Object.values(ficherosEmpresaA()), { resultadoDeclarado: 7200 });

    const espia = jest.spyOn(prisma, '$transaction');
    try {
      await Promise.all([
        guardarDatosFiscales(E, 2027, { resultado303T4: 1785 }, U),
        aceptarAviso(E, 2027, 'bancos:cuenta', 'La doy de alta en Bancos', U),
        guardarBancos(E, 2027, { '5720000001': { saldoExtracto: 18630 } }, U),
      ]);
      // Las tres bloquean la carga: tres transacciones, las tres en READ COMMITTED.
      expect(aislamientos(espia).filter((a) => a === 'ReadCommitted')).toHaveLength(3);
      todasEnLeerConfirmado(espia);
      const c = await prisma.cargaArranque.findUniqueOrThrow({ where: { id: r.carga.id } });
      const resumen = c.resumen as { datosFiscales?: { resultado303T4?: number }; avisosAceptados?: Array<{ clave: string }>; bancos?: Record<string, { saldoExtracto: number }> };
      expect(resumen.datosFiscales?.resultado303T4).toBe(1785);
      expect(resumen.avisosAceptados?.map((a) => a.clave)).toEqual(['bancos:cuenta']);
      expect(resumen.bancos?.['5720000001']?.saldoExtracto).toBe(18630);

      espia.mockClear();
      const dos = await Promise.allSettled([deshacerCarga(E, 2027, r.carga.id, {}, U), deshacerCarga(E, 2027, r.carga.id, {}, U)]);
      expect(dos.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
      expect(((dos.find((x) => x.status === 'rejected') as PromiseRejectedResult).reason as { statusCode?: number }).statusCode).toBe(409);
      todasEnLeerConfirmado(espia);
    } finally {
      espia.mockRestore();
    }
    expect((await prisma.cargaArranque.findUniqueOrThrow({ where: { id: r.carga.id } })).estado).toBe('DESHECHA');
  }, 180_000);
});
