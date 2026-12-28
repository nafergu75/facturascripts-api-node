/**
 * D13: un asiento de amortización en borrador que ya no pertenece a ningún cálculo de
 * amortización en vigor no se puede aprobar. Podía quedar alguno suelto de cuando dos
 * «Calcular» seguidos creaban cada uno su asiento del mes (B9-2-03): aprobarlo contaba
 * el gasto dos veces. Los que sí pertenecen a un cálculo en vigor se aprueban como siempre.
 *
 * El suelto tiene salida: se anula desde el propio asiento (G3-1). Sin ella quedaba
 * atascado para siempre y además impedía cerrar el ejercicio.
 *
 * Por la ruta HTTP real (la única que aprueba asientos; no hay aprobación en lote).
 * Necesita MySQL.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, jest } from '@jest/globals';
import { prisma } from '../config/database';
import * as auditoria from '../services/auditoria.service';
import { BD_DE_PRUEBAS, empresaDePrueba, type EmpresaDePrueba, type Respuesta } from './b9-ayuda-ventas';

const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

const TEXTO = 'Este asiento de amortización ya no pertenece a ningún cálculo en vigor: no se puede aprobar. Anúlalo con el botón «Anular» de este mismo asiento.';

let e: EmpresaDePrueba;
let bienId: string;
let n = 0;

const aprobar = (asientoId: string): Promise<Respuesta> => e.pide('post', `/accounting/journal-entries/${asientoId}/approve`, {});
const estado = async (id: string) => (await prisma.journalEntry.findUniqueOrThrow({ where: { id } })).estado;

/** Borrador de amortización de un mes: 681 al debe y 281 al haber. */
async function borradorAmortizacion(mes: string): Promise<string> {
  const a = await prisma.journalEntry.create({
    data: {
      companyId: e.id,
      fecha: new Date(`2026-${mes}-28T00:00:00Z`),
      numeroAsiento: `D13-${++n}`,
      descripcion: 'Amortización del inmovilizado',
      origen: 'AMORTIZACION',
      estado: 'DRAFT',
      lineas: {
        create: [
          { companyId: e.id, accountCode: '681', accountName: 'Amortización del inmovilizado', debe: 50, haber: 0 },
          { companyId: e.id, accountCode: '281', accountName: 'Amortización acumulada', debe: 0, haber: 50 },
        ],
      },
    },
  });
  return a.id;
}
const dotacion = (journalEntryId: string, periodo: string, extra: { anulada?: boolean; companyId?: string } = {}) =>
  prisma.dotacionAmortizacion.create({ data: { companyId: e.id, activoFijoId: bienId, periodo, importe: 50, journalEntryId, ...extra } });

async function noSeAprueba(id: string): Promise<void> {
  const r = await aprobar(id);
  expect(r.status).toBe(409);
  expect(r.body.error).toBe(TEXTO);
  expect(await estado(id)).toBe('DRAFT');
  expect(await prisma.auditLog.count({ where: { companyId: e.id, action: 'APROBAR_ASIENTO', resourceId: id } })).toBe(0);
}

describeBd('D13: aprobar un borrador de amortización', () => {
  beforeAll(async () => {
    e = await empresaDePrueba('d13-am', { planContable: true });
    bienId = (
      await prisma.activoFijo.create({
        data: {
          companyId: e.id,
          descripcion: 'Ordenador',
          subcuentaBien: '217',
          subcuentaAmortAcum: '281',
          subcuentaDotacion: '681',
          fechaAlta: '2026-01-01',
          fechaInicioAmortizacion: '2026-01-01',
          coste: 1200,
          coeficiente: 25,
        },
      })
    ).id;
  }, 120_000);

  afterAll(async () => {
    await prisma.dotacionAmortizacion.deleteMany({ where: { activoFijoId: bienId } });
    await e.limpiar();
  }, 120_000);

  it('suelto (ningún cálculo lo tiene): 409 con el motivo y sigue en borrador', async () => {
    await noSeAprueba(await borradorAmortizacion('02'));
  });

  it('de un cálculo anulado: tampoco', async () => {
    const id = await borradorAmortizacion('03');
    await dotacion(id, '2026-03', { anulada: true });
    await noSeAprueba(id);
  });

  it('si el cálculo que lo nombra es de otra empresa: tampoco', async () => {
    const id = await borradorAmortizacion('04');
    await dotacion(id, '2026-04', { companyId: `${e.id}-otra` });
    await noSeAprueba(id);
  });

  it('de un cálculo en vigor: se aprueba como siempre', async () => {
    const id = await borradorAmortizacion('05');
    await dotacion(id, '2026-05');
    const r = await aprobar(id);
    expect(r.status).toBe(200);
    expect(await estado(id)).toBe('POSTED');
  });

  it('el detalle no ofrece aprobar el suelto y dice por qué; el de un cálculo en vigor, sí (G3-4)', async () => {
    const detalle = async (id: string) => (await e.pide('get', `/accounting/journal-entries/${id}`)).body;
    const suelto = await borradorAmortizacion('11');
    expect(await detalle(suelto)).toMatchObject({ permitidoAprobar: false, permitidoAnular: true, validaciones: { cuadrado: true, errores: [TEXTO] } });

    const enVigor = await borradorAmortizacion('12');
    await dotacion(enVigor, '2026-12');
    expect(await detalle(enVigor)).toMatchObject({ permitidoAprobar: true, permitidoAnular: false, validaciones: { cuadrado: true, errores: [] } });
  });

  describe('la salida que indica el mensaje: anular ese borrador', () => {
    const anular = (id: string): Promise<Respuesta> => e.pide('post', `/accounting/journal-entries/${id}/anular`, { motivo: 'Repetido' });
    const detalle = async (id: string) => (await e.pide('get', `/accounting/journal-entries/${id}`)).body;
    const rastros = (id: string) => prisma.auditLog.findMany({ where: { companyId: e.id, resourceId: id, action: 'ANULAR_AMORTIZACION_SUELTA' } });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('se anula, deja un solo rastro y ya no impide cerrar el ejercicio', async () => {
      await prisma.journalEntry.updateMany({ where: { companyId: e.id, estado: 'DRAFT' }, data: { estado: 'REVERSED' } });
      const id = await borradorAmortizacion('07');
      await noSeAprueba(id);
      expect((await e.pide('get', '/periodos/cierre?ejercicio=2026')).body.data.borradores.total).toBe(1);
      expect(await detalle(id)).toMatchObject({ permitidoAnular: true, permitidoEditar: false });

      const r = await anular(id);
      expect(r.status).toBe(200);
      expect(r.body).toEqual({ revertido: `D13-${n}`, contraasiento: null });
      expect(await estado(id)).toBe('REVERSED');
      expect((await e.pide('get', '/periodos/cierre?ejercicio=2026')).body.data.borradores.total).toBe(0);
      const f = await rastros(id);
      expect(f).toHaveLength(1);
      expect(f[0]).toMatchObject({ resourceType: 'JournalEntry', meta: { numeroAsiento: `D13-${n}`, estadoAnterior: 'DRAFT', motivo: 'Repetido' } });

      expect((await anular(id)).status).toBe(409);
      expect(await rastros(id)).toHaveLength(1);
    });

    it('si el rastro no se puede grabar, sigue en borrador', async () => {
      const id = await borradorAmortizacion('08');
      const espia = jest.spyOn(auditoria, 'registrarAuditoriaEnTransaccion').mockRejectedValue(new Error('corte al grabar el rastro'));
      const r = await anular(id);
      expect(espia).toHaveBeenCalled();
      expect(r.status).toBeGreaterThanOrEqual(500);
      expect(await estado(id)).toBe('DRAFT');
    });

    it('el borrador de un cálculo en vigor no se anula por aquí: se anula su mes en Inmovilizado', async () => {
      const id = await borradorAmortizacion('09');
      await dotacion(id, '2026-09');
      expect(await detalle(id)).toMatchObject({ permitidoAnular: false });
      expect((await anular(id)).status).toBe(409);
      expect(await estado(id)).toBe('DRAFT');
    });

    it('uno suelto ya aprobado tampoco se anula por aquí', async () => {
      const id = await borradorAmortizacion('10');
      await prisma.journalEntry.update({ where: { id }, data: { estado: 'POSTED' } });
      expect(await detalle(id)).toMatchObject({ permitidoAnular: false });
      expect((await anular(id)).status).toBe(409);
      expect(await estado(id)).toBe('POSTED');
    });
  });

  describe('el motivo que bloquea el cierre dice la salida de cada borrador (RC-01)', () => {
    const DE_SIEMPRE =
      ' Apruébalos en el Motor contable antes de cerrar; si alguno no debe contar, anúlalo: el asiento manual, desde el propio asiento; el que sale de una factura o de una amortización, anulando esa factura o amortización.';
    const motivo = async (): Promise<string> => {
      const r = await e.pide('get', '/periodos/cierre?ejercicio=2026');
      expect(r.status).toBe(200);
      return (r.body.data.motivosBloqueo as string[]).find((m) => m.includes('asiento(s) en borrador')) ?? '';
    };
    /** Crea el borrador y devuelve su id y su número. */
    const borrador = async (mes: string) => ({ id: await borradorAmortizacion(mes), numero: `D13-${n}` });

    beforeEach(async () => {
      await prisma.journalEntry.updateMany({ where: { companyId: e.id, estado: 'DRAFT' }, data: { estado: 'REVERSED' } });
    });

    it('el suelto, con el asiento bueno del mes ya aprobado: se anula desde el propio asiento', async () => {
      const bueno = await borrador('01');
      await dotacion(bueno.id, '2026-01');
      expect((await aprobar(bueno.id)).status).toBe(200);
      const suelto = await borrador('01');

      const m = await motivo();
      expect(m).toContain(`Hay 1 asiento(s) en borrador con fecha de 2026 (${suelto.numero})`);
      expect(m).toContain(`De un cálculo de amortización que ya no está en vigor (${suelto.numero}): no se puede aprobar; anúlalo con el botón «Anular» del propio asiento.`);
      expect(m).not.toContain('Apruébalos');
      expect(m).not.toContain('anulando esa factura o amortización');
    });

    it('el de un cálculo en vigor: el texto de siempre', async () => {
      const enVigor = await borrador('02');
      await dotacion(enVigor.id, '2026-02');
      const m = await motivo();
      expect(m).toContain(`(${enVigor.numero})`);
      expect(m.endsWith(DE_SIEMPRE)).toBe(true);
      expect(m).not.toContain('ya no está en vigor');
    });

    it('de los dos: cada uno con lo suyo, y una sola consulta para todos', async () => {
      const enVigor = await borrador('06');
      await dotacion(enVigor.id, '2026-06');
      const s1 = await borrador('07');
      const s2 = await borrador('08');
      const espia = jest.spyOn(prisma.dotacionAmortizacion, 'findMany');
      const m = await motivo();
      expect(espia).toHaveBeenCalledTimes(1);
      espia.mockRestore();
      expect(m).toContain(`De un cálculo de amortización que ya no está en vigor (${s1.numero}, ${s2.numero}): no se pueden aprobar; anúlalos con el botón «Anular» de cada asiento.`);
      expect(m).toContain(' Los demás, apruébalos en el Motor contable antes de cerrar;');
      expect(m).toContain('anulando esa factura o amortización.');
    });
  });

  it('un borrador de otro origen no se ve afectado', async () => {
    const id = await borradorAmortizacion('06');
    await prisma.journalEntry.update({ where: { id }, data: { origen: 'TESORERIA' } });
    expect((await aprobar(id)).status).toBe(200);
  });
});
