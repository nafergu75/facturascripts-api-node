/**
 * D22 (FUS-1): un asiento normal que junta una cuenta de sueldos con ventas, clientes, IVA o capital
 * va ENTERO en el grupo de nóminas de su mes. Pasa al importar un diario sin número de asiento: la
 * app junta todos los apuntes de cada día. Para quien tiene Contabilidad y NO Nóminas, en un mes
 * cortado esas ventas también faltan: los informes, los apuntes descargados y Carmen lo dicen, solo
 * entonces. Con la importación de verdad (confirmarDiario). Necesita MySQL. Datos inventados.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { randomBytes } from 'crypto';
import { prisma } from '../config/database';
import type { AuthUser } from '../types/express';
import { informeApuntes, type FiltroApuntes } from '../services/apuntesContables.service';
import { construirContexto } from '../services/carmen/contexto';
import { intencionPorId } from '../services/carmen/intenciones/catalogo';
import {
  informeBalance,
  informeDetalleTercero,
  informeDiario,
  informeMayor,
  informeMayorTerceros,
  informePerdidasGanancias,
  informeSumasYSaldos,
} from '../services/informesContables.service';
import { confirmarDiario } from '../services/puestaEnMarcha/puestaEnMarcha.service';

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
const NOTA = /juntan nóminas con otros movimientos.*también faltan/;
const LECTOR = { verNominas: false };
const CONTABLE = { verNominas: true };
/** `mixta`: el diario importado por días. `aparte`: lo mismo, con la nómina en su propio asiento. */
const E = { mixta: '', aparte: '' };
let cliente: string;

const PERIODO = { desde: '2026-01-01', hasta: '2026-03-20', ejercicio: 2026 };

/** Las notas de cada informe, y las de los apuntes descargados. */
async function notas(empresa: string, lector: { verNominas: boolean }) {
  const f: FiltroApuntes = { periodo: { ...PERIODO, nombre: null }, estado: 'todos', incluirCierre: false, verNominas: lector.verNominas } as FiltroApuntes;
  const informes = {
    balance: await informeBalance(empresa, PERIODO, lector),
    pyg: await informePerdidasGanancias(empresa, PERIODO, lector),
    sumas: await informeSumasYSaldos(empresa, PERIODO, 'subcuenta', { lector }),
    mayor: await informeMayor(empresa, PERIODO, { desde: '1', hasta: '9' }, undefined, lector),
    diario: await informeDiario(empresa, PERIODO, false, lector),
    clientes: await informeMayorTerceros(empresa, 'clientes', PERIODO, {}, lector),
    cliente: await informeDetalleTercero(empresa, 'clientes', PERIODO, cliente, lector).catch(() => null),
    apuntes: await informeApuntes(empresa, f),
  };
  return Object.entries(informes).filter(([, r]) => r).map(([k, r]) => [k, NOTA.test((r!.tabla.notas ?? []).join(' '))]);
}
async function carmen(empresa: string, rol: string) {
  const user = { userId: `u-${SUFIJO}`, roles: [rol], rolesPorEmpresa: { [empresa]: [rol] }, companies: [empresa] } as AuthUser;
  const r = await intencionPorId('INT-18')!.ejecutar(construirContexto(user, empresa, '2026-03-20'), {});
  return JSON.stringify((r as { avisos?: string[] }).avisos ?? []);
}

describeBd('D22: asientos que juntan nóminas con otros movimientos', () => {
  beforeAll(async () => {
    for (const k of ['mixta', 'aparte'] as const) {
      E[k] = (await prisma.company.create({ data: { name: `D22 ${k} ${SUFIJO}`, fsBaseUrl: '', fsApiKeyEnc: '', isActive: true }, select: { id: true } })).id;
    }
    const ap = (fecha: string, cuenta: string, debe: number, haber: number) => ({ fecha, asiento: '', cuenta, nombre: cuenta, concepto: 'Apunte', debe, haber });
    const venta = [ap('2026-03-16', '43000001', 12100, 0), ap('2026-03-16', '70000000', 0, 10000), ap('2026-03-16', '47700000', 0, 2100)];
    const apuntes = [
      ...venta,
      ap('2026-03-16', '46500001', 2000, 0), ap('2026-03-16', '57200001', 0, 2000),
      ap('2026-03-17', '43000001', 1210, 0), ap('2026-03-17', '70000000', 0, 1000), ap('2026-03-17', '47700000', 0, 210),
    ];
    const r = await confirmarDiario(E.mixta, { apuntes, avisos: [], errores: [] } as never, { ejercicio: 2026, incluirEspeciales: true } as never);
    expect(r.asientosCreados).toBe(2);
    cliente = (await prisma.customer.create({ data: { companyId: E.mixta, nombreFiscal: 'Cliente Uno', nifCif: 'B12345674', subcuenta430: '43000001' }, select: { id: true } })).id;
    // La nómina y su pago, sin nada ajeno; y la venta, en otro asiento.
    const asiento = (n: string, fecha: string, lineas: Array<[string, number, number]>) =>
      prisma.journalEntry.create({
        data: { companyId: E.aparte, fecha: new Date(`${fecha}T00:00:00.000Z`), numeroAsiento: n, descripcion: n, origen: 'IMPORTACION', estado: 'POSTED', lineas: { create: lineas.map(([accountCode, debe, haber]) => ({ accountCode, accountName: accountCode, debe, haber, companyId: E.aparte })) } },
      });
    await asiento('IMP-1', '2026-02-28', [['64000000', 2000, 0], ['64200000', 600, 0], ['47600000', 0, 700], ['47510000', 0, 300], ['46500001', 0, 1600]]);
    await asiento('IMP-2', '2026-03-16', [['46500001', 1600, 0], ['57200001', 0, 1600]]);
    await asiento('IMP-3', '2026-03-16', [['43000001', 121, 0], ['70000000', 0, 100], ['47700000', 0, 21]]);
  });

  afterAll(async () => {
    const empresas = { companyId: { in: Object.values(E) } };
    await prisma.journalEntry.deleteMany({ where: empresas });
    await prisma.customer.deleteMany({ where: empresas });
    await prisma.chartOfAccounts.deleteMany({ where: empresas });
    await prisma.fiscalYear.deleteMany({ where: empresas });
    await prisma.company.deleteMany({ where: { id: { in: Object.values(E) } } });
  });

  it('en un mes cortado faltan también las ventas del asiento mixto, y todos los informes lo dicen', async () => {
    const [c, l] = [await informePerdidasGanancias(E.mixta, PERIODO, CONTABLE), await informePerdidasGanancias(E.mixta, PERIODO, LECTOR)];
    const negocios = (r: typeof c) => r.actual.partidas.find((p) => p.codigo === '1')?.importe;
    expect([negocios(c), negocios(l)]).toEqual([11000, 1000]);
    expect(await notas(E.mixta, LECTOR)).toEqual(['balance', 'pyg', 'sumas', 'mayor', 'diario', 'clientes', 'cliente', 'apuntes'].map((k) => [k, true]));
    expect(await carmen(E.mixta, 'solo_lectura')).toMatch(NOTA);
  });

  it('no lo dicen a quien tiene Nóminas ni cuando las nóminas van en su propio asiento', async () => {
    expect((await notas(E.mixta, CONTABLE)).filter(([, sale]) => sale)).toEqual([]);
    expect(await carmen(E.mixta, 'contable')).not.toMatch(NOTA);
    expect((await notas(E.aparte, LECTOR)).filter(([, sale]) => sale)).toEqual([]);
  });
});
