/**
 * D39 (asientos): al ajustar una línea de un asiento en borrador, el rastro guarda de
 * qué asiento era y qué tenía la línea antes y después. Antes solo guardaba lo que
 * venía en la petición ({ cambios }): no se podía saber qué cuenta o qué importe había.
 *
 * Por la ruta HTTP real. Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { prisma } from '../config/database';
import { BD_DE_PRUEBAS, empresaDePrueba, type EmpresaDePrueba, type Respuesta } from './b9-ayuda-ventas';

const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

let e: EmpresaDePrueba;
let n = 0;

const patch = (asientoId: string, lineaId: string, cuerpo: object): Promise<Respuesta> =>
  e.pide('patch' as never, `/accounting/journal-entries/${asientoId}/lines/${lineaId}`, cuerpo);

/** Borrador que no es manual: 629 al debe y 572 al haber, 100 €. */
async function borrador() {
  const a = await prisma.journalEntry.create({
    data: {
      companyId: e.id,
      fecha: new Date('2026-06-15T00:00:00Z'),
      numeroAsiento: `D39-${++n}`,
      descripcion: 'Borrador de prueba',
      origen: 'TESORERIA',
      estado: 'DRAFT',
      lineas: {
        create: [
          { companyId: e.id, accountCode: '629', accountName: 'Otros servicios', debe: 100, haber: 0 },
          { companyId: e.id, accountCode: '572', accountName: 'Bancos', debe: 0, haber: 100 },
        ],
      },
    },
    include: { lineas: true },
  });
  return { id: a.id, numero: a.numeroAsiento, gasto: a.lineas.find((l) => l.accountCode === '629')!.id };
}
const rastro = (lineaId: string) =>
  prisma.auditLog.findMany({ where: { companyId: e.id, action: 'AJUSTAR_LINEA_ASIENTO', resourceId: lineaId }, orderBy: [{ timestamp: 'asc' }, { id: 'asc' }] });
const nombreDe = async (codigo: string) => (await prisma.chartOfAccounts.findFirstOrThrow({ where: { companyId: e.id, codigo } })).nombre;

describeBd('D39: el rastro de ajustar una línea guarda el asiento, el antes y el después', () => {
  beforeAll(async () => {
    e = await empresaDePrueba('d39-as', { planContable: true });
  }, 120_000);

  afterAll(async () => {
    await e.limpiar();
  }, 120_000);

  it('cambio de cuenta: queda el asiento, la cuenta que había y la que queda', async () => {
    const a = await borrador();
    expect((await patch(a.id, a.gasto, { accountCode: '628' })).status).toBe(200);
    const f = await rastro(a.gasto);
    expect(f).toHaveLength(1);
    expect(f[0].resourceType).toBe('JournalEntryLine');
    expect(f[0].meta).toMatchObject({
      // Lo que ya se guardaba.
      cambios: { accountCode: '628' },
      journalEntryId: a.id,
      numeroAsiento: a.numero,
      origen: 'TESORERIA',
      antes: { accountCode: '629', accountName: 'Otros servicios', debe: 100, haber: 0 },
      despues: { accountCode: '628', accountName: await nombreDe('628'), debe: 100, haber: 0 },
    });
  });

  it('dos ajustes seguidos: el «antes» del segundo es el «después» del primero', async () => {
    const a = await borrador();
    expect((await patch(a.id, a.gasto, { accountCode: '628' })).status).toBe(200);
    expect((await patch(a.id, a.gasto, { accountCode: '629', debe: 100 })).status).toBe(200);
    const f = await rastro(a.gasto);
    expect(f).toHaveLength(2);
    const [primero, segundo] = f.map((x) => x.meta as { antes: unknown; despues: unknown });
    expect(segundo.antes).toEqual(primero.despues);
    expect(segundo.despues).toMatchObject({ accountCode: '629', debe: 100, haber: 0 });
  });
});
