/**
 * D13: un asiento de amortización en borrador que ya no pertenece a ningún cálculo de
 * amortización en vigor no se puede aprobar. Podía quedar alguno suelto de cuando dos
 * «Calcular» seguidos creaban cada uno su asiento del mes (B9-2-03): aprobarlo contaba
 * el gasto dos veces. Los que sí pertenecen a un cálculo en vigor se aprueban como siempre.
 *
 * Por la ruta HTTP real (la única que aprueba asientos; no hay aprobación en lote).
 * Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { prisma } from '../config/database';
import { BD_DE_PRUEBAS, empresaDePrueba, type EmpresaDePrueba, type Respuesta } from './b9-ayuda-ventas';

const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

const TEXTO = 'Este asiento de amortización ya no pertenece a ningún cálculo en vigor: no se puede aprobar. Anúlalo o vuelve a calcular la amortización.';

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

  it('un borrador de otro origen no se ve afectado', async () => {
    const id = await borradorAmortizacion('06');
    await prisma.journalEntry.update({ where: { id }, data: { origen: 'TESORERIA' } });
    expect((await aprobar(id)).status).toBe(200);
  });
});
