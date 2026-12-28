/**
 * D22 (FUS-4): cuando el contraasiento de una nómina se compensa del todo con otra del mismo mes,
 * las cuentas que quedan a cero no salen, y si todas quedan a cero no sale el asiento agrupado. Lo
 * mismo en los informes, los apuntes, el listado y el detalle, con los totales y las páginas
 * exactos; y se sigue avisando de que hay anulaciones compensadas. Necesita MySQL. Datos inventados.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { randomBytes } from 'crypto';
import { prisma } from '../config/database';
import { accountingEngineController } from '../controllers/accounting-engine.controller';
import { informeApuntes, listarApuntes, type FiltroApuntes } from '../services/apuntesContables.service';
import { informeDetalleTercero, informeDiario, informeMayor, informeMayorTerceros, informeSumasYSaldos } from '../services/informesContables.service';

function hostDeLaBd(): string {
  try {
    return new URL(process.env.DATABASE_URL ?? '').hostname;
  } catch {
    return '';
  }
}
const BD_DE_PRUEBAS = process.env.CI === 'true' || ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(hostDeLaBd());
const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

const SUFIJO = `${Date.now()}${randomBytes(3).toString('hex')}`;
const LECTOR = { verNominas: false };
const CONTABLE = { verNominas: true };
const JUNIO = { desde: '2026-06-01', hasta: '2026-06-30', ejercicio: 2026 };
const TODAS = { desde: '1', hasta: '9' };
const PAGOS = 'nominas-2026-06-NOMINA_PAGO-POSTED';
const NOMINAS = 'nominas-2026-06-NOMINA-POSTED';
const NOTA = 'nóminas o pagos anulados con un contraasiento';
let E: string;
let proveedor: string;
let compra: string;
let n = 0;

type Linea = [cuenta: string, debe: number, haber: number];
async function asiento(fecha: string, descripcion: string, lineas: Linea[], tipo: string | null, referencia: string | null = null) {
  const numeroAsiento = `ASI-${++n}`;
  const a = await prisma.journalEntry.create({
    data: {
      companyId: E, fecha: new Date(`${fecha}T00:00:00.000Z`), numeroAsiento, descripcion, origen: tipo ?? 'AJUSTE_MANUAL', estado: 'POSTED', invoiceType: tipo,
      lineas: { create: lineas.map(([accountCode, debe, haber]) => ({ accountCode, debe, haber, accountName: accountCode, referencia, companyId: E })) },
    },
  });
  return { id: a.id, numeroAsiento };
}
/** Un asiento de mayo y, en junio, su contraasiento como lo escribe revertirAsiento. */
async function anulado(descripcion: string, lineas: Linea[], tipo: string | null) {
  const { numeroAsiento } = await asiento('2026-05-31', descripcion, lineas, tipo);
  await asiento('2026-06-10', `Anulación ${descripcion} (${numeroAsiento})`, lineas.map(([c, d, h]): Linea => [c, h, d]), tipo, `REV ${numeroAsiento}`);
}
const filtro = (extra: Partial<FiltroApuntes> = {}): FiltroApuntes => ({ periodo: { desde: JUNIO.desde, hasta: JUNIO.hasta, nombre: null }, estado: 'todos', incluirCierre: false, verNominas: false, ...extra });
const FECHAS = { desde: JUNIO.desde, hasta: JUNIO.hasta };
const pagina = async (page: number, limit: number) => {
  const r = await accountingEngineController.listarAsientosPagina(E, FECHAS, { page, limit, offset: (page - 1) * limit }, LECTOR);
  return { total: r.total, ids: (r.items as Array<{ id: string }>).map((a) => a.id) };
};

describeBd('D22: nóminas que se compensan del todo con un contraasiento', () => {
  beforeAll(async () => {
    E = (await prisma.company.create({ data: { name: `D22 cero ${SUFIJO}`, fsBaseUrl: '', fsApiKeyEnc: '', isActive: true }, select: { id: true } })).id;
    proveedor = (await prisma.supplier.create({ data: { companyId: E, nombreFiscal: `Gestoría ${SUFIJO}`, nifCif: 'B12345674', subcuenta410: '4100001' }, select: { id: true } })).id;
    // Nóminas de junio: lo nuevo y lo anulado son iguales y el grupo entero queda a cero.
    await anulado('Nómina 05/2026', [['640000', 100, 0], ['4650002', 0, 100]], 'NOMINA');
    await asiento('2026-06-30', 'Nómina 06/2026', [['640000', 100, 0], ['4650001', 0, 100]], 'NOMINA');
    await anulado('Paga por la gestoría', [['640000', 40, 0], ['4100001', 0, 40]], null);
    await asiento('2026-06-12', 'Paga por la gestoría', [['640000', 40, 0], ['4100001', 0, 40]], null);
    // Pagos: la 465 queda a cero, pero cada banco lleva lo suyo.
    await anulado('Pago nóminas 05/2026', [['4650002', 100, 0], ['5720002', 0, 100]], 'NOMINA_PAGO');
    await asiento('2026-06-30', 'Pago nóminas 06/2026', [['4650001', 100, 0], ['5720001', 0, 100]], 'NOMINA_PAGO');
    compra = (await asiento('2026-06-08', 'Compra de material', [['600000', 300, 0], ['4100001', 0, 300]], null)).id;
  });

  afterAll(async () => {
    await prisma.journalEntry.deleteMany({ where: { companyId: E } });
    await prisma.supplier.deleteMany({ where: { companyId: E } });
    await prisma.company.deleteMany({ where: { id: E } });
  });

  it('los informes: ni el asiento vacío ni las cuentas a cero, y los mismos saldos que el contable', async () => {
    const diario = await informeDiario(E, JUNIO, false, LECTOR);
    expect(diario.asientos.map((a) => [a.id, a.lineas.map((l) => [l.cuenta, l.debe, l.haber])])).toEqual([
      [compra, [['600000', 300, 0], ['4100001', 0, 300]]],
      [PAGOS, [['5720001', 0, 100], ['5720002', 0, -100]]],
    ]);
    expect(diario.tabla.filas.at(-1)!.celdas).toEqual([null, null, null, 'Total (2 asientos)', 300, 300]);
    // La 640 sale solo por su saldo inicial (lo de mayo).
    const mayor = await informeMayor(E, JUNIO, TODAS, undefined, LECTOR);
    expect(mayor.cuentas.map((c) => [c.cuenta, c.movimientos.length])).toEqual([['4100001', 1], ['5720001', 1], ['5720002', 1], ['600000', 1], ['640', 0]]);
    const [sl, sc] = [await informeSumasYSaldos(E, JUNIO, 'subcuenta', { lector: LECTOR }), await informeSumasYSaldos(E, JUNIO, 'subcuenta', { lector: CONTABLE })];
    expect(sl.filas.filter((f) => !f.saldoInicial && !f.debe && !f.haber && !f.saldoDeudor && !f.saldoAcreedor)).toEqual([]);
    expect(sl.filas.map((f) => f.cuenta)).toEqual(mayor.cuentas.map((c) => c.cuenta));
    expect([sl.totales.saldoDeudor, sl.totales.saldoAcreedor, sl.cuadra]).toEqual([sc.totales.saldoDeudor, sc.totales.saldoAcreedor, true]);
    const deProveedor = await informeDetalleTercero(E, 'proveedores', JUNIO, proveedor, LECTOR);
    expect(deProveedor.tercero.movimientos.map((m) => [m.asientoId, m.debe, m.haber])).toEqual([[compra, 0, 300]]);
  });

  it('los apuntes: no cuentan los que quedan a cero, y las páginas son exactas', async () => {
    const vistos: Array<[string, string]> = [];
    for (let p = 1; p <= 3; p++) {
      const r = await listarApuntes(E, filtro(), { pagina: p, porPagina: 3 });
      expect([r.paginas, r.totales.apuntes, r.totales.debe, r.totales.haber]).toEqual([2, 4, 300, 300]);
      vistos.push(...r.apuntes.map((a): [string, string] => [a.asientoId, a.cuenta]));
    }
    expect(vistos).toEqual([[compra, '600000'], [compra, '4100001'], [PAGOS, '5720001'], [PAGOS, '5720002']]);
    expect((await listarApuntes(E, filtro({ cuenta: '46' }))).totales.apuntes).toBe(0);
  });

  it('el listado y el detalle de asientos: el grupo vacío no existe', async () => {
    expect(await pagina(1, 50)).toEqual({ total: 2, ids: [compra, PAGOS] });
    expect([await pagina(1, 1), await pagina(2, 1), await pagina(3, 1)]).toEqual([{ total: 2, ids: [compra] }, { total: 2, ids: [PAGOS] }, { total: 2, ids: [] }]);
    const { asientos } = await accountingEngineController.listarAsientosConTope(E, FECHAS, undefined, LECTOR);
    expect(asientos.map((a: { id: string }) => a.id)).toEqual([PAGOS, compra]);
    const d = await accountingEngineController.obtenerAsientoDetallado(E, PAGOS, LECTOR);
    expect(d.lineas.map((l: { accountCode: string; debe: unknown; haber: unknown }) => [l.accountCode, l.debe, l.haber])).toEqual([['5720001', 0, 100], ['5720002', 0, -100]]);
    await expect(accountingEngineController.obtenerAsientoDetallado(E, NOMINAS, LECTOR)).rejects.toMatchObject({ message: `Asiento ${NOMINAS} no encontrado.` });
  });

  it('se sigue avisando de que hay anulaciones compensadas, también en las cuentas que ya no salen', async () => {
    const informes = [
      await informeSumasYSaldos(E, JUNIO, 'subcuenta', { lector: LECTOR }),
      await informeDiario(E, JUNIO, false, LECTOR),
      await informeMayor(E, JUNIO, { cuenta: '640' }, undefined, LECTOR),
      await informeMayorTerceros(E, 'proveedores', JUNIO, {}, LECTOR),
      await informeDetalleTercero(E, 'proveedores', JUNIO, proveedor, LECTOR),
      await informeApuntes(E, filtro()),
      await informeApuntes(E, filtro({ cuenta: '640' })),
      await informeApuntes(E, filtro({ cuenta: '410' })),
    ];
    expect(informes.map((i) => (i.tabla.notas ?? []).join(' ').includes(NOTA))).toEqual(informes.map(() => true));
    for (const i of [await informeMayor(E, JUNIO, { cuenta: '600' }, undefined, LECTOR), await informeApuntes(E, filtro({ cuenta: '600' })), await informeApuntes(E, filtro({ importeMin: 200 })), await informeDiario(E, JUNIO, false, CONTABLE)]) {
      expect((i.tabla.notas ?? []).join(' ')).not.toContain(NOTA);
    }
  });
});
