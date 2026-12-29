/**
 * D37 (asientos fiscales): el rastro de apuntar y anular la liquidación del IVA, el Impuesto
 * sobre Sociedades y la aplicación del resultado se graba DENTRO de la transacción del asiento.
 * Antes se escribía después y aparte: si esa escritura fallaba, el asiento quedaba en el diario
 * (o anulado) sin que constara quién lo hizo.
 *
 *  A) si el rastro no se puede grabar, la operación se deshace entera y el cliente recibe el error;
 *  B) en el caso normal queda UNA sola fila, con la acción y el detalle de siempre.
 *
 * Por la ruta HTTP real. Los casos van en orden: cada uno parte de lo que dejó el anterior. Los
 * ejercicios son siempre años pasados, así que no depende del día. Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, jest } from '@jest/globals';
import { prisma } from '../config/database';
import { ejecutarCierreEjercicio } from '../services/cierreEjercicio.service';
import { cambiarBloqueoMes } from '../services/periodos.service';
import { BD_DE_PRUEBAS } from './b9-ayuda-ventas';
import { colarAntesDeLaTransaccion, Y } from './b9-2-02-r3-ayuda';
import { apuntar, empresaConAdmin, filas, foto, limpiarEmpresas, rastroCaido, type EmpresaConAdmin } from './d37h-ayuda';

const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

describeBd('D37: el rastro de los asientos fiscales va en la transacción de la operación', () => {
  let x: EmpresaConAdmin;
  const estado = async (id: string) => (await prisma.journalEntry.findUniqueOrThrow({ where: { id } })).estado;

  afterEach(() => {
    jest.restoreAllMocks();
  });
  afterAll(limpiarEmpresas, 120_000);

  /** Con la fila de rastro de esa acción caída, la operación da error de servidor y no mueve nada. */
  async function seDeshaceEntera(accion: string, operacion: () => Promise<{ status: number }>) {
    const antes = await foto(x.E);
    rastroCaido(accion);
    const r = await operacion();
    jest.restoreAllMocks();
    expect(await foto(x.E)).toEqual(antes);
    expect(r.status).toBeGreaterThanOrEqual(500);
  }

  describe('liquidación del IVA', () => {
    const liquidar = () => x.c.post(`/companies/${x.E}/tax-models/303/liquidacion-iva`, { ejercicio: Y, periodo: '1T', aceptarDiferencias: true });
    const anular = () => x.c.post(`/companies/${x.E}/tax-models/303/liquidacion-iva/anular`, { ejercicio: Y, periodo: '1T' });
    const viva = async () => (await prisma.journalEntry.findFirstOrThrow({ where: { companyId: x.E, invoiceType: 'LIQUIDACION_IVA', estado: 'POSTED' } })).id;

    beforeAll(async () => {
      x = await empresaConAdmin('d37h-iva');
      await apuntar(x.E, [
        [`${Y}-01-02`, [['572', 10000, 0], ['100', 0, 10000]]],
        [`${Y}-02-10`, [['572', 1210, 0], ['700', 0, 1000], ['477', 0, 210]]],
        [`${Y}-03-05`, [['600', 200, 0], ['472', 42, 0], ['572', 0, 242]]],
      ]);
      await prisma.modeloImpuesto.create({ data: { companyId: x.E, codigo: '303', ejercicio: Y, periodo: '1T', estado: 'presentado' } });
    }, 120_000);

    it('liquidar: si el rastro no se puede grabar, no queda el asiento', () => seDeshaceEntera('LIQUIDACION_IVA', liquidar), 60_000);

    it('liquidar: en el caso normal, una sola fila con el detalle de siempre; repetida (409), ninguna más', async () => {
      const r = await liquidar();
      expect(r.status).toBe(201);
      expect((await liquidar()).status).toBe(409);
      const f = await filas(x.E, 'LIQUIDACION_IVA');
      expect(f).toHaveLength(1);
      expect(f[0]).toMatchObject({ userId: x.admin, resourceType: 'JournalEntry', resourceId: r.body.data.asiento.asientoId });
      expect(f[0].meta).toEqual({ ejercicio: Y, periodo: '1T', repercutido: 210, soportado: 42, resultadoContable: 168, resultado303: expect.any(Number), diferencia: expect.any(Number) });
    }, 60_000);

    it('anular: si el rastro no se puede grabar, la liquidación sigue en pie', () => seDeshaceEntera('ANULAR_LIQUIDACION_IVA', anular), 60_000);

    it('anular: en el caso normal, una sola fila', async () => {
      const id = await viva();
      expect((await anular()).status).toBe(200);
      expect(await estado(id)).toBe('REVERSED');
      const f = await filas(x.E, 'ANULAR_LIQUIDACION_IVA');
      expect(f).toHaveLength(1);
      expect(f[0]).toMatchObject({ userId: x.admin, resourceType: 'JournalEntry', resourceId: id, meta: { ejercicio: Y, periodo: '1T' } });
    }, 60_000);

    it('anular dos veces a la vez: la que llega tarde no anula nada y no deja otra fila', async () => {
      expect((await liquidar()).status).toBe(201);
      const id = await viva();
      const colada = colarAntesDeLaTransaccion(anular);
      const tarde = await anular();
      expect((colada.resultado as { status: number }).status).toBe(200);
      expect(tarde.body.data).toEqual({ revertido: null, contraasiento: null });
      expect((await filas(x.E, 'ANULAR_LIQUIDACION_IVA')).filter((f) => f.resourceId === id)).toHaveLength(1);
    }, 60_000);

    it('anular con el mes bloqueado (contraasiento): si el rastro no se puede grabar, no queda ni el contraasiento', async () => {
      expect((await liquidar()).status).toBe(201);
      const id = await viva();
      await cambiarBloqueoMes(x.E, Y, 3, 'bloqueado');
      await seDeshaceEntera('ANULAR_LIQUIDACION_IVA', anular);
      const r = await anular();
      expect(r.status).toBe(200);
      expect(r.body.data.contraasiento).toBeTruthy();
      expect(await estado(id)).toBe('POSTED');
      expect((await filas(x.E, 'ANULAR_LIQUIDACION_IVA')).filter((f) => f.resourceId === id)).toHaveLength(1);
    }, 60_000);
  });

  describe('Impuesto sobre Sociedades', () => {
    const contabilizar = () => x.c.post(`/companies/${x.E}/tax-models/200/asiento-impuesto`, { ejercicio: Y, opciones: { incnAnterior: 100000 } });
    const anular = () => x.c.post(`/companies/${x.E}/tax-models/200/asiento-impuesto/anular`, { ejercicio: Y });
    let asientoId = '';

    beforeAll(async () => {
      x = await empresaConAdmin('d37h-is');
      await apuntar(x.E, [
        [`${Y}-01-02`, [['572', 10000, 0], ['100', 0, 10000]]],
        [`${Y}-02-10`, [['572', 1000, 0], ['700', 0, 1000]]],
      ]);
    }, 120_000);

    it('apuntar: si el rastro no se puede grabar, no queda el asiento', () => seDeshaceEntera('ASIENTO_IMPUESTO_SOCIEDADES', contabilizar), 60_000);

    it('apuntar: en el caso normal, una sola fila con el detalle de siempre; repetido (409), ninguna más', async () => {
      const r = await contabilizar();
      expect(r.status).toBe(201);
      expect((await contabilizar()).status).toBe(409);
      asientoId = r.body.data.asiento.asientoId;
      const f = await filas(x.E, 'ASIENTO_IMPUESTO_SOCIEDADES');
      expect(f).toHaveLength(1);
      expect(f[0]).toMatchObject({ userId: x.admin, resourceType: 'JournalEntry', resourceId: asientoId });
      expect(Object.keys(f[0].meta as object).sort()).toEqual(['cuota', 'ejercicio', 'opciones', 'saldo473']);
      expect(f[0].meta).toMatchObject({ ejercicio: Y, cuota: r.body.data.cuota, saldo473: 0, opciones: { cifraNegociosAnterior: 100000 } });
    }, 60_000);

    it('anular: si el rastro no se puede grabar, el asiento sigue en pie', () => seDeshaceEntera('ANULAR_ASIENTO_IMPUESTO_SOCIEDADES', anular), 60_000);

    it('anular: en el caso normal, una sola fila; repetido (409), ninguna más', async () => {
      expect((await anular()).status).toBe(200);
      expect((await anular()).status).toBe(409);
      expect(await estado(asientoId)).toBe('REVERSED');
      const f = await filas(x.E, 'ANULAR_ASIENTO_IMPUESTO_SOCIEDADES');
      expect(f).toHaveLength(1);
      expect(f[0]).toMatchObject({ userId: x.admin, resourceType: 'JournalEntry', resourceId: asientoId, meta: { ejercicio: Y } });
    }, 60_000);
  });

  describe('aplicación del resultado', () => {
    const N = Y - 1;
    const ruta = () => `/companies/${x.E}/periodos/cierre/aplicacion-resultado?ejercicio=${N}`;
    const aplicar = () => x.c.post(ruta(), { fecha: `${Y}-06-30`, destino: { reservasVoluntarias: 1000 }, confirmar: true });
    const anular = () => x.c.delete(ruta());
    let asientoId = '';

    beforeAll(async () => {
      x = await empresaConAdmin('d37h-res');
      await apuntar(x.E, [
        [`${N}-01-02`, [['572', 10000, 0], ['100', 0, 10000]]],
        [`${N}-02-10`, [['572', 1000, 0], ['700', 0, 1000]]],
      ]);
      await ejecutarCierreEjercicio(x.E, N);
    }, 120_000);

    it('aplicar: si el rastro no se puede grabar, no queda el asiento', () => seDeshaceEntera('APLICACION_RESULTADO', aplicar), 60_000);

    it('aplicar: en el caso normal, una sola fila con el reparto y lo confirmado; repetida (409), ninguna más', async () => {
      const r = await aplicar();
      expect(r.status).toBe(201);
      expect((await aplicar()).status).toBe(409);
      asientoId = r.body.data.asiento.asientoId;
      const f = await filas(x.E, 'APLICACION_RESULTADO');
      expect(f).toHaveLength(1);
      expect(f[0]).toMatchObject({ userId: x.admin, resourceType: 'JournalEntry', resourceId: asientoId });
      expect(f[0].meta).toEqual({
        ejercicio: N,
        resultado: 1000,
        destino: { reservaLegal: 0, reservasVoluntarias: 1000, dividendos: 0, compensacionPerdidas: 0, remanente: 0 },
        confirmado: ['reserva_legal'],
      });
    }, 60_000);

    it('anular: si el rastro no se puede grabar, la aplicación sigue en pie', () => seDeshaceEntera('ANULAR_APLICACION_RESULTADO', anular), 60_000);

    it('anular: en el caso normal, una sola fila; repetida (409), ninguna más', async () => {
      expect((await anular()).status).toBe(200);
      expect((await anular()).status).toBe(409);
      expect(await estado(asientoId)).toBe('REVERSED');
      const f = await filas(x.E, 'ANULAR_APLICACION_RESULTADO');
      expect(f).toHaveLength(1);
      expect(f[0]).toMatchObject({ userId: x.admin, resourceType: 'JournalEntry', resourceId: asientoId, meta: { ejercicio: N } });
    }, 60_000);
  });
});
