/**
 * D37 (amortización): el rastro de calcular la amortización y de anular la de un mes se
 * graba DENTRO de la transacción de la operación. Antes se escribía después y aparte: si
 * esa escritura fallaba, los asientos quedaban creados o anulados sin rastro.
 *
 *  A) si el rastro no se puede grabar, la operación se deshace entera;
 *  B) en el caso normal queda UNA sola fila por operación, con la acción y el detalle de siempre.
 *
 * Por la ruta HTTP real. Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, jest } from '@jest/globals';
import { prisma } from '../config/database';
import * as auditoria from '../services/auditoria.service';
import { BD_DE_PRUEBAS, empresaDePrueba, type EmpresaDePrueba, type Respuesta } from './b9-ayuda-ventas';

const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

let e: EmpresaDePrueba;
let userId: string;

const calcular = (hasta: string): Promise<Respuesta> => e.pide('post', '/inmovilizado/dotaciones', { hasta });
const anular = (periodo: string): Promise<Respuesta> => e.pide('post', `/inmovilizado/dotaciones/${periodo}/anular`);
const filas = (action: string) => prisma.auditLog.findMany({ where: { companyId: e.id, action }, orderBy: { timestamp: 'asc' } });

/** Todo lo que una operación deshecha no puede mover: asientos, dotaciones y rastro. */
async function foto() {
  const [asientos, dotaciones, rastro] = await Promise.all([
    prisma.journalEntry.findMany({ where: { companyId: e.id }, select: { id: true, estado: true }, orderBy: { id: 'asc' } }),
    prisma.dotacionAmortizacion.findMany({ where: { companyId: e.id }, select: { id: true, periodo: true, journalEntryId: true, anulada: true }, orderBy: { id: 'asc' } }),
    prisma.auditLog.count({ where: { companyId: e.id, action: { in: ['DOTACION_AMORTIZACION', 'DOTACION_AMORTIZACION_ANULADA'] } } }),
  ]);
  return { asientos, dotaciones, rastro };
}

/** Con la grabación del rastro caída, vaya dentro o fuera de la transacción. */
async function conRastroRoto(operacion: () => Promise<Respuesta>): Promise<Respuesta> {
  const corte = new Error('corte al grabar el rastro');
  const espias = [
    jest.spyOn(auditoria, 'registrarAuditoriaEnTransaccion').mockRejectedValue(corte),
    // La de fuera de la transacción se traga el fallo: no graba nada y sigue.
    jest.spyOn(auditoria, 'registrarAuditoria').mockResolvedValue(undefined),
  ];
  const r = await operacion();
  espias.forEach((s) => s.mockRestore());
  return r;
}

describeBd('D37: el rastro de la amortización va en la transacción de la operación', () => {
  beforeAll(async () => {
    e = await empresaDePrueba('d37-amo', { planContable: true });
    userId = (await prisma.membership.findFirstOrThrow({ where: { companyId: e.id }, select: { userId: true } })).userId;
    const alta = await e.pide('post', '/inmovilizado', { descripcion: 'Ordenador', subcuentaBien: '217', fechaAlta: '2026-01-01', coste: 3650, coeficiente: 10 });
    expect(alta.status).toBe(201);
  }, 120_000);

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    await e.limpiar();
  }, 120_000);

  it('calcular: si el rastro no se puede grabar, no quedan ni asientos ni dotaciones', async () => {
    const antes = await foto();
    const r = await conRastroRoto(() => calcular('2026-02'));
    expect(await foto()).toEqual(antes);
    expect(r.status).toBeGreaterThanOrEqual(500);
  });

  it('calcular: en el caso normal, una sola fila con los meses y sus asientos; sin nada pendiente, ninguna', async () => {
    const r = await calcular('2026-02');
    expect(r.status).toBe(200);
    expect(r.body.data.meses).toHaveLength(2);
    const f = await filas('DOTACION_AMORTIZACION');
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({
      userId,
      resourceType: 'ActivoFijo',
      resourceId: null,
      meta: { hasta: '2026-02', meses: r.body.data.meses.map((m: any) => ({ periodo: m.periodo, importe: m.importe, asiento: m.asiento.numero })) },
    });

    expect((await calcular('2026-02')).body.data.meses).toEqual([]);
    expect(await filas('DOTACION_AMORTIZACION')).toHaveLength(1);
  });

  it('anular un mes ya aprobado: si el rastro no se puede grabar, sigue contabilizado', async () => {
    const d = await prisma.dotacionAmortizacion.findFirstOrThrow({ where: { companyId: e.id, periodo: '2026-01' } });
    expect((await e.pide('post', `/accounting/journal-entries/${d.journalEntryId}/approve`, {})).status).toBe(200);
    const antes = await foto();
    expect(antes.asientos.find((a) => a.id === d.journalEntryId)?.estado).toBe('POSTED');
    const r = await conRastroRoto(() => anular('2026-01'));
    expect(await foto()).toEqual(antes);
    expect(r.status).toBeGreaterThanOrEqual(500);
  });

  it('anular un mes: en el caso normal, una sola fila con el mes y sus asientos', async () => {
    const r = await anular('2026-01');
    expect(r.status).toBe(200);
    const f = await filas('DOTACION_AMORTIZACION_ANULADA');
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ userId, resourceType: 'ActivoFijo', resourceId: null, meta: { periodo: '2026-01', asientos: r.body.data.asientos } });
    expect(await prisma.dotacionAmortizacion.count({ where: { companyId: e.id, periodo: '2026-01', anulada: false } })).toBe(0);
  });
});
