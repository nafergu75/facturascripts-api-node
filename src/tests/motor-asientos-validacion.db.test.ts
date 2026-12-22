/**
 * MC-08: crearAsientoConApuntes (el motor que usan liquidaciones, nominas,
 * traspaso 4709, asiento manual y tesoreria) no graba asientos que no se
 * sostienen:
 *  - debe = haber al centimo, siempre (antes solo en nominas o con exigirCuadre);
 *  - al menos dos apuntes, importes no negativos y sin debe y haber en la misma linea;
 *  - cada cuenta en el plan de la empresa y activa (los contraasientos pueden
 *    usar cuentas desactivadas despues: anulan lo que ya estaba);
 *  - sin transaccion de quien llama, abre la suya: si falla un apunte no queda
 *    la cabecera suelta.
 *
 * Necesita MySQL.
 */
import { describe, it, expect, beforeAll } from '@jest/globals';
import { prisma } from '../config/database';
import { asegurarPlanContableEmpresa } from '../services/chart-of-accounts.service';
import { crearAsientoConApuntes, type ApunteAsiento } from '../services/asientos.service';
import { revertirAsiento } from '../services/nominas/tesoreria';
import type { HttpError } from '../utils/http-errors';

const E = `motor-valida-${Date.now()}`;
const FECHA = '2026-06-15';

async function error(p: Promise<unknown>): Promise<HttpError> {
  try {
    await p;
  } catch (e) {
    return e as HttpError;
  }
  throw new Error('No ha fallado');
}

const ap = (subcuenta: string, debe: number, haber: number): ApunteAsiento => ({ subcuenta, debe, haber, concepto: 'Prueba' });
const asientosCon = (concepto: string) => prisma.journalEntry.count({ where: { companyId: E, descripcion: concepto } });

beforeAll(async () => {
  await prisma.company.create({ data: { id: E, name: 'Motor Valida SL', fsBaseUrl: 'http://localhost', fsApiKeyEnc: 'k' } });
  await asegurarPlanContableEmpresa(E);
  for (const codigo of ['572', '700', '629']) {
    expect(await prisma.chartOfAccounts.findFirst({ where: { companyId: E, codigo, activo: true } })).not.toBeNull();
  }
}, 60_000);

describe('crearAsientoConApuntes valida el asiento antes de grabarlo', () => {
  it('descuadrado (572 D100 / 700 H60): 400 y nada grabado, con y sin transaccion', async () => {
    const apuntes = [ap('572', 100, 0), ap('700', 0, 60)];
    expect(await error(crearAsientoConApuntes(E, { fecha: FECHA, concepto: 'Descuadrado', apuntes, origen: 'TESORERIA' }))).toMatchObject({ statusCode: 400, message: expect.stringContaining('no cuadra') });
    expect(await error(prisma.$transaction((tx) => crearAsientoConApuntes(E, { tx, fecha: FECHA, concepto: 'Descuadrado', apuntes, origen: 'TESORERIA' })))).toMatchObject({ statusCode: 400 });
    expect(await asientosCon('Descuadrado')).toBe(0);
  });

  it('cuenta que no esta en el plan: 400', async () => {
    const e = await error(crearAsientoConApuntes(E, { fecha: FECHA, concepto: 'Inexistente', apuntes: [ap('572', 100, 0), ap('9999', 0, 100)] }));
    expect(e).toMatchObject({ statusCode: 400, message: expect.stringContaining('9999') });
    expect(await asientosCon('Inexistente')).toBe(0);
  });

  it('importe negativo: 400', async () => {
    const e = await error(crearAsientoConApuntes(E, { fecha: FECHA, concepto: 'Negativo', apuntes: [ap('572', -100, 0), ap('700', -100, 0), ap('629', 0, -200)] }));
    expect(e).toMatchObject({ statusCode: 400 });
    expect(await asientosCon('Negativo')).toBe(0);
  });

  it('un solo apunte o ninguno: 400', async () => {
    expect(await error(crearAsientoConApuntes(E, { fecha: FECHA, concepto: 'Uno', apuntes: [ap('572', 0, 0)] }))).toMatchObject({ statusCode: 400 });
    expect(await error(crearAsientoConApuntes(E, { fecha: FECHA, concepto: 'Uno', apuntes: [] }))).toMatchObject({ statusCode: 400 });
    expect(await asientosCon('Uno')).toBe(0);
  });

  it('debe y haber en la misma linea: 400', async () => {
    const e = await error(crearAsientoConApuntes(E, { fecha: FECHA, concepto: 'Doble', apuntes: [ap('572', 50, 50), ap('700', 0, 0)] }));
    expect(e).toMatchObject({ statusCode: 400 });
    expect(await asientosCon('Doble')).toBe(0);
  });

  it('cuenta desactivada: 400 en un asiento nuevo', async () => {
    await prisma.chartOfAccounts.create({ data: { companyId: E, codigo: '6290009', nombre: 'Gasto dado de baja', grupo: 6, nivel: 4, naturaleza: 'GASTO', tipoUso: 'PYG', activo: false, parentCodigo: '629' } });
    const e = await error(crearAsientoConApuntes(E, { fecha: FECHA, concepto: 'Desactivada', apuntes: [ap('6290009', 10, 0), ap('572', 0, 10)] }));
    expect(e).toMatchObject({ statusCode: 400, message: expect.stringContaining('6290009') });
    expect(await asientosCon('Desactivada')).toBe(0);
  });

  it('sin transaccion de quien llama: si falla un apunte no queda la cabecera', async () => {
    // 10^13 no cabe en DECIMAL(14,2): falla al grabar los apuntes.
    await expect(crearAsientoConApuntes(E, { fecha: FECHA, concepto: 'Atomico', apuntes: [ap('572', 1e13, 0), ap('700', 0, 1e13)], origen: 'TESORERIA' })).rejects.toBeDefined();
    expect(await asientosCon('Atomico')).toBe(0);
  });

  it('un asiento correcto se graba entero, sin transaccion de quien llama', async () => {
    const r = await crearAsientoConApuntes(E, { fecha: FECHA, concepto: 'Correcto', apuntes: [ap('572', 121, 0), ap('700', 0, 121)], origen: 'TESORERIA' });
    expect(r.asiento.numero).toMatch(/^TES-\d{5}$/);
    const lineas = await prisma.journalEntryLine.findMany({ where: { entryId: String(r.asiento.idasiento) } });
    expect(lineas).toHaveLength(2);
  });

  it('el contraasiento de un asiento cuya cuenta se ha desactivado despues se graba', async () => {
    await prisma.chartOfAccounts.create({ data: { companyId: E, codigo: '6290010', nombre: 'Gasto vivo', grupo: 6, nivel: 4, naturaleza: 'GASTO', tipoUso: 'PYG', activo: true, parentCodigo: '629' } });
    const original = await crearAsientoConApuntes(E, { fecha: FECHA, concepto: 'Para anular', apuntes: [ap('6290010', 30, 0), ap('572', 0, 30)], origen: 'TESORERIA' });
    await prisma.chartOfAccounts.update({ where: { companyId_codigo: { companyId: E, codigo: '6290010' } }, data: { activo: false } });
    const rev = await prisma.$transaction((tx) =>
      revertirAsiento(tx, E, String(original.asiento.idasiento), { abierto: false, fechaAnulacion: '2026-07-01', origen: 'TESORERIA', invoiceType: 'PRUEBA', invoiceId: 'x', userId: 'prueba', motivo: 'Prueba' }),
    );
    expect(rev.contraasiento).not.toBeNull();
    const lineas = await prisma.journalEntryLine.findMany({ where: { entryId: rev.contraasiento!.id } });
    expect(lineas.find((l) => l.accountCode === '6290010')).toMatchObject({ haber: expect.anything() });
    expect(Number(lineas.find((l) => l.accountCode === '6290010')!.haber)).toBe(30);
  });
});
