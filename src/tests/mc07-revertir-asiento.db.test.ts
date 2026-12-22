/**
 * MC-07: revertirAsiento (la anulacion de asientos que usan el asiento manual,
 * nominas, seguros sociales, 111, liquidacion del IVA, traspaso 4709 y la
 * conciliacion contra cuenta):
 *  - exige quien (userId) y un motivo no vacio y acotado: sin motivo, 400;
 *  - cambia el asiento con una actualizacion condicionada (id + empresa +
 *    estado leido): dos anulaciones a la vez no hacen dos contraasientos ni
 *    dos REVERSED (la segunda, 409);
 *  - deja en la auditoria quien, el motivo, el asiento original y el
 *    contraasiento, dentro de la misma transaccion.
 * La ruta del asiento manual exige el motivo (400 sin el).
 *
 * Necesita MySQL.
 */
import { describe, it, expect, beforeAll } from '@jest/globals';
import { prisma } from '../config/database';
import { asegurarPlanContableEmpresa } from '../services/chart-of-accounts.service';
import { crearAsientoConApuntes, type ApunteAsiento } from '../services/asientos.service';
import { conReintento, revertirAsiento } from '../services/nominas/tesoreria';
import { anularAsientoManualSchema } from '../schemas/entradas.schemas';
import type { HttpError } from '../utils/http-errors';

const E = `mc07-revertir-${Date.now()}`;
const FECHA = '2026-06-15';
const USUARIO = 'usuario-mc07';

async function error(p: Promise<unknown>): Promise<HttpError> {
  try {
    await p;
  } catch (e) {
    return e as HttpError;
  }
  throw new Error('No ha fallado');
}

const ap = (subcuenta: string, debe: number, haber: number): ApunteAsiento => ({ subcuenta, debe, haber, concepto: 'Prueba' });

async function asiento(concepto: string): Promise<string> {
  const r = await crearAsientoConApuntes(E, { fecha: FECHA, concepto, apuntes: [ap('629', 40, 0), ap('572', 0, 40)], origen: 'TESORERIA' });
  return String(r.asiento.idasiento);
}

const opciones = (abierto: boolean, motivo: string) => ({
  abierto,
  fechaAnulacion: '2026-07-01',
  origen: 'TESORERIA',
  invoiceType: 'PRUEBA_MC07',
  invoiceId: 'x',
  userId: USUARIO,
  motivo,
});

const contraasientosDe = (concepto: string) => prisma.journalEntry.count({ where: { companyId: E, descripcion: { startsWith: `Anulación ${concepto}` } } });

beforeAll(async () => {
  await prisma.company.create({ data: { id: E, name: 'MC07 Revertir SL', fsBaseUrl: 'http://localhost', fsApiKeyEnc: 'k' } });
  await asegurarPlanContableEmpresa(E);
}, 60_000);

describe('MC-07: revertirAsiento con quien, motivo y sin carreras', () => {
  it('sin motivo (vacío o solo espacios) o con uno enorme: 400 y nada cambia', async () => {
    const id = await asiento('Sin motivo');
    for (const motivo of ['', '   ', 'x'.repeat(501)]) {
      const e = await error(prisma.$transaction((tx) => revertirAsiento(tx, E, id, opciones(false, motivo))));
      expect(e).toMatchObject({ statusCode: 400 });
    }
    expect(await error(prisma.$transaction((tx) => revertirAsiento(tx, E, id, { ...opciones(true, 'Correcto'), userId: '' })))).toMatchObject({ statusCode: 400 });
    expect(await contraasientosDe('Sin motivo')).toBe(0);
    expect((await prisma.journalEntry.findUnique({ where: { id } }))?.estado).toBe('POSTED');
  });

  it('la ruta del asiento manual exige el motivo', () => {
    expect(anularAsientoManualSchema.safeParse({}).success).toBe(false);
    expect(anularAsientoManualSchema.safeParse({ motivo: '   ' }).success).toBe(false);
    expect(anularAsientoManualSchema.safeParse({ motivo: 'x'.repeat(501) }).success).toBe(false);
    expect(anularAsientoManualSchema.safeParse({ motivo: 'Duplicado' }).success).toBe(true);
  });

  it('dos anulaciones a la vez con el periodo cerrado: un solo contraasiento, la otra 409', async () => {
    const id = await asiento('Carrera cerrado');
    // Como lo llaman los servicios: con conReintento (repite si choca el numero del asiento).
    const r = await Promise.allSettled([
      conReintento(() => prisma.$transaction((tx) => revertirAsiento(tx, E, id, opciones(false, 'Primera')))),
      conReintento(() => prisma.$transaction((tx) => revertirAsiento(tx, E, id, opciones(false, 'Segunda')))),
    ]);
    expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    const fallo = r.find((x) => x.status === 'rejected') as PromiseRejectedResult;
    // 409 de la actualizacion condicionada (o el error de bloqueo de la BD): nunca dos contraasientos.
    expect(fallo).toBeDefined();
    expect(await contraasientosDe('Carrera cerrado')).toBe(1);
  });

  it('dos anulaciones a la vez con el periodo abierto: un solo REVERSED y una sola entrada de auditoría', async () => {
    const id = await asiento('Carrera abierto');
    const r = await Promise.allSettled([
      prisma.$transaction((tx) => revertirAsiento(tx, E, id, opciones(true, 'Primera'))),
      prisma.$transaction((tx) => revertirAsiento(tx, E, id, opciones(true, 'Segunda'))),
    ]);
    const revertidos = r.filter((x) => x.status === 'fulfilled' && x.value.revertido);
    expect(revertidos).toHaveLength(1);
    for (const x of r) if (x.status === 'rejected') expect((x.reason as HttpError).statusCode).toBe(409);
    expect((await prisma.journalEntry.findUnique({ where: { id } }))?.estado).toBe('REVERSED');
    expect(await prisma.auditLog.count({ where: { companyId: E, action: 'REVERTIR_ASIENTO', resourceId: id } })).toBe(1);
  });

  it('deja en la auditoría quién, el motivo, el original y el contraasiento', async () => {
    const id = await asiento('Auditado');
    const rev = await prisma.$transaction((tx) => revertirAsiento(tx, E, id, opciones(false, '  Factura duplicada  ')));
    expect(rev.contraasiento).not.toBeNull();
    const logs = await prisma.auditLog.findMany({ where: { companyId: E, action: 'REVERTIR_ASIENTO', resourceId: id } });
    expect(logs).toHaveLength(1);
    expect(logs[0].userId).toBe(USUARIO);
    expect(logs[0].resourceType).toBe('JournalEntry');
    expect(logs[0].meta).toMatchObject({
      motivo: 'Factura duplicada',
      original: { id, numero: expect.any(String) },
      contraasiento: { id: rev.contraasiento!.id, numero: rev.contraasiento!.numero },
    });
  });

  it('si la transacción se deshace, no queda la entrada de auditoría', async () => {
    const id = await asiento('Deshecho');
    await expect(
      prisma.$transaction(async (tx) => {
        await revertirAsiento(tx, E, id, opciones(true, 'Se deshace'));
        throw new Error('fallo posterior');
      }),
    ).rejects.toThrow('fallo posterior');
    expect(await prisma.auditLog.count({ where: { companyId: E, action: 'REVERTIR_ASIENTO', resourceId: id } })).toBe(0);
    expect((await prisma.journalEntry.findUnique({ where: { id } }))?.estado).toBe('POSTED');
  });
});
