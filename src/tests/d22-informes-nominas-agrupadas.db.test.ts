/**
 * D22 con la app real (token, permisos de la BD): balance, PyG, sumas y saldos, mayor, diario y
 * terceros para quien tiene Contabilidad en lectura y NO Nóminas (solo_lectura), al lado de lo que
 * ve el contable. Necesita MySQL. Datos inventados.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { randomBytes } from 'crypto';
import request from 'supertest';
import * as XLSX from 'xlsx';
import { Prisma } from '@prisma/client';
import { app } from '../app';
import { prisma } from '../config/database';
import { authService } from '../services/auth.service';
import { hashPassword } from '../utils/password';
import { aAsientoInforme } from '../services/informesContables.calculo';
import { esAsientoDeNomina, sqlAsientoDeNomina, whereAsientoDeNomina, whereNoAsientoDeNomina } from '../services/nominas/lecturaAgrupada';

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
const CONTRASENA = randomBytes(18).toString('base64url');
type Perfil = 'contable' | 'solo_lectura';
const token: Partial<Record<Perfil, string>> = {};
let E: string;
let proveedor: string;

type Linea = [cuenta: string, debe: number, haber: number, nombre?: string];
let n = 0;
const asiento = (fecha: string, descripcion: string, lineas: Linea[], extra: { origen?: string; invoiceType?: string; invoiceId?: string; estado?: string; numero?: string } = {}) =>
  prisma.journalEntry.create({
    data: {
      companyId: E,
      fecha: new Date(`${fecha}T00:00:00.000Z`),
      numeroAsiento: extra.numero ?? `AJ-${++n}`,
      descripcion,
      origen: extra.origen ?? 'AJUSTE_MANUAL',
      estado: extra.estado ?? 'POSTED',
      invoiceType: extra.invoiceType ?? null,
      invoiceId: extra.invoiceId ?? null,
      lineas: { create: lineas.map(([accountCode, debe, haber, accountName]) => ({ accountCode, debe, haber, accountName: accountName ?? accountCode, companyId: E })) },
    },
  });
const nomina = (fecha: string, sub: string, bruto: number, ss: number, irpf: number, extra = {}) =>
  asiento(
    fecha,
    `Nómina ${fecha.slice(5, 7)}/${fecha.slice(0, 4)} - trabajador ${sub}`,
    [['640000', bruto, 0], ['642000', ss, 0], ['476000', 0, ss], ['475101', 0, irpf], [sub, 0, Math.round((bruto - irpf) * 100) / 100, `Remuneraciones pendientes - trabajador ${sub}`]],
    { origen: 'NOMINA', invoiceType: 'NOMINA', invoiceId: `nom-${++n}`, numero: `NOM-${n}`, ...extra },
  );

const pedir = (perfil: Perfil, ruta: string) => request(app).get(`/companies/${E}/informes-contables${ruta}`).set('Authorization', `Bearer ${token[perfil]}`);
async function ver(perfil: Perfil, ruta: string) {
  const r = await pedir(perfil, ruta);
  expect([ruta, r.status]).toEqual([ruta, 200]);
  return r.body.data;
}
/** Lo mismo con los dos perfiles. */
const losDos = async (ruta: string) => [await ver('contable', ruta), await ver('solo_lectura', ruta)];

/** Nada de una persona: ni su subcuenta, ni su número, ni su nombre, ni un importe suyo. */
const RASTROS = [/46[05]0\d/, /trabajador 465/i, /NOM-\d/, /Fulano/, /1873[.,]45/, /987[.,]65/, /1\.873,45/, /1686[.,]1\b/];
const rastrosEn = (texto: string) => RASTROS.filter((r) => r.test(texto)).map(String);

const PERIODOS = ['ejercicio=2026', 'desde=2026-01-01&hasta=2026-03-31', 'desde=2026-03-01&hasta=2026-03-31', 'desde=2026-04-01&hasta=2026-04-30', 'desde=2026-04-01&hasta=2026-06-30', 'ejercicio=2025'];
const INFORMES = (p: string) => [
  `/balance?${p}`,
  `/perdidas-ganancias?${p}`,
  `/sumas-saldos?${p}`,
  `/sumas-saldos?${p}&nivel=4`,
  `/sumas-saldos?${p}&nivel=3`,
  `/sumas-saldos?${p}&ocultarSinMovimiento=0`,
  `/mayor?${p}&cuentaDesde=1&cuentaHasta=9`,
  `/mayor?${p}&cuenta=640`,
  `/mayor?${p}&cuenta=465`,
  `/diario?${p}`,
  `/diario?${p}&incluirCierre=1`,
  `/terceros/proveedores?${p}`,
  `/terceros/proveedores/${proveedor}?${p}`,
];

describeBd('D22: informes contables sin permiso de Nóminas', () => {
  beforeAll(async () => {
    E = (await prisma.company.create({ data: { name: `D22 ${SUFIJO}`, fsBaseUrl: '', fsApiKeyEnc: '', isActive: true }, select: { id: true } })).id;
    proveedor = (await prisma.supplier.create({ data: { companyId: E, nombreFiscal: `Proveedor ${SUFIJO}`, nifCif: 'B12345674', subcuenta400: '4000001' }, select: { id: true } })).id;
    await prisma.chartOfAccounts.create({ data: { companyId: E, codigo: '4650001', nombre: 'Remuneraciones pendientes - trabajador 4650001', grupo: 4, nivel: 7, naturaleza: 'PASIVO', tipoUso: 'BALANCE', esBasePGC: false } });

    // 2025: una nómina del diario de la gestoría, con el nombre en el concepto.
    await asiento('2025-12-20', 'Nómina diciembre Fulano de Tal', [['640000', 1500, 0, 'Fulano de Tal'], ['4650001', 0, 1500, 'Fulano de Tal']], { origen: 'HISTORICO' });
    await asiento('2025-12-22', 'Capital', [['5720001', 9000, 0], ['100000', 0, 9000]]);
    // 2026: la apertura con el saldo de cada trabajador.
    await asiento('2026-01-01', 'Apertura ejercicio 2026', [['5720001', 9000, 0], ['129000', 1500, 0], ['4650001', 0, 1500, 'Trabajador 4650001'], ['100000', 0, 9000]], { origen: 'APERTURA' });
    await asiento('2026-03-10', 'Compra de material', [['600000', 300, 0], ['4000001', 0, 300]]);
    await nomina('2026-03-14', '4650004', 987.65, 0, 0);
    await nomina('2026-03-31', '4650001', 2000, 600, 300);
    await nomina('2026-03-31', '4650002', 1873.45, 562.04, 187.35);
    await nomina('2026-03-31', '4650003', 1200.1, 360.03, 24);
    // Un borrador: no cuenta en ningún informe.
    await nomina('2026-03-31', '4650002', 1873.45, 0, 0, { estado: 'DRAFT' });
    // Pago con 50 € de más al primero: su 465 queda deudora y la de los demás, acreedora.
    await asiento('2026-04-05', 'Pago nóminas 03/2026', [['4650001', 3250, 0], ['4650002', 1000, 0], ['5720001', 0, 4250]], { origen: 'NOMINA_PAGO', invoiceType: 'NOMINA_PAGO', invoiceId: '2026-03' });
    await asiento('2026-04-20', 'Transferencia Fulano de Tal', [['4650004', 987.65, 0, 'Fulano de Tal'], ['5720001', 0, 987.65]], { origen: 'TESORERIA' });
    await asiento('2026-04-30', 'Anticipo Fulano de Tal', [['4600007', 150, 0, 'Anticipo Fulano'], ['5720001', 0, 150]]);
    await asiento('2026-12-31', 'Regularización ejercicio 2026', [['129000', 7307.27, 0], ['640000', 0, 6061.2], ['642000', 0, 1522.07 - 576], ['600000', 0, 300]], { origen: 'REGULARIZACION' });
    await asiento('2026-12-31', 'Cierre ejercicio 2026', [['4650003', 1176.1, 0, 'Trabajador 4650003'], ['4650002', 686.1, 0], ['5720001', 0, 1862.2]], { origen: 'CIERRE' });

    const hash = await hashPassword(CONTRASENA);
    for (const perfil of ['contable', 'solo_lectura'] as Perfil[]) {
      const email = `d22-${perfil}-${SUFIJO}@test.local`;
      await prisma.user.create({ data: { email, passwordHash: hash, memberships: { create: { companyId: E, role: perfil } } } });
      token[perfil] = (await authService.login({ email, password: CONTRASENA })).token;
    }
  });

  afterAll(async () => {
    const ids = (await prisma.user.findMany({ where: { email: { endsWith: `-${SUFIJO}@test.local` } }, select: { id: true } })).map((u) => u.id);
    await prisma.auditLog.deleteMany({ where: { OR: [{ userId: { in: ids } }, { companyId: E }] } });
    await prisma.user.deleteMany({ where: { id: { in: ids } } });
    await prisma.journalEntry.deleteMany({ where: { companyId: E } });
    await prisma.chartOfAccounts.deleteMany({ where: { companyId: E } });
    await prisma.supplier.deleteMany({ where: { companyId: E } });
    await prisma.company.deleteMany({ where: { id: E } });
  });

  it('ningún informe enseña el rastro de un trabajador (y el contable sí lo ve)', async () => {
    const conRastro: string[] = [];
    let delContable = '';
    for (const p of [...PERIODOS, 'desde=2026-03-01&hasta=2026-03-20', 'desde=2026-04-10&hasta=2026-04-25']) {
      for (const ruta of INFORMES(p)) {
        const r = rastrosEn(JSON.stringify(await ver('solo_lectura', ruta)));
        if (r.length) conRastro.push(`${ruta}: ${r.join(' ')}`);
        if (p === 'ejercicio=2026') delContable += JSON.stringify(await ver('contable', ruta));
      }
    }
    expect(conRastro).toEqual([]);
    expect(rastrosEn(delContable)).toHaveLength(RASTROS.length - 1); // el formato con punto de miles solo sale en PDF
  });

  it('el Excel del diario, el mayor y el sumas y saldos tampoco', async () => {
    const binario = (res: NodeJS.ReadableStream, cb: (e: Error | null, b: Buffer) => void) => {
      const trozos: Buffer[] = [];
      res.on('data', (c: Buffer) => trozos.push(c));
      res.on('end', () => cb(null, Buffer.concat(trozos)));
    };
    const celdas = async (perfil: Perfil, ruta: string) => {
      const r = await pedir(perfil, `${ruta}&formato=xlsx`).buffer(true).parse(binario as never);
      expect([ruta, r.status]).toEqual([ruta, 200]);
      const libro = XLSX.read(r.body, { type: 'buffer' });
      return JSON.stringify(libro.SheetNames.map((h) => XLSX.utils.sheet_to_json(libro.Sheets[h], { header: 1 })));
    };
    for (const ruta of ['/diario?ejercicio=2026', '/mayor?ejercicio=2026&cuentaDesde=1&cuentaHasta=9', '/sumas-saldos?ejercicio=2026']) {
      expect([ruta, rastrosEn(await celdas('solo_lectura', ruta))]).toEqual([ruta, []]);
      expect(rastrosEn(await celdas('contable', ruta)).length).toBeGreaterThan(0);
    }
  });

  it.each(PERIODOS)('los totales son los mismos al céntimo que los del contable (%s)', async (p) => {
    const [bc, bl] = await losDos(`/balance?${p}`);
    expect({ balance: bl.balance, anterior: bl.anterior, cuadra: bl.cuadra }).toEqual({ balance: bc.balance, anterior: bc.anterior, cuadra: bc.cuadra });
    const [gc, gl] = await losDos(`/perdidas-ganancias?${p}`);
    expect({ actual: gl.actual, anterior: gl.anterior }).toEqual({ actual: gc.actual, anterior: gc.anterior });
    for (const nivel of ['subcuenta', '3', '4']) {
      const [sc, sl] = await losDos(`/sumas-saldos?${p}&nivel=${nivel}`);
      expect([nivel, sl.totales, sl.cuadra]).toEqual([nivel, sc.totales, sc.cuadra]);
      // Sin el nombre: el del asiento agrupado es el oficial, porque el del apunte puede ser el de una persona.
      const sinPersonal = (filas: Array<{ cuenta: string; nombre: string }>) => filas.filter((f) => !/^(46[05]|64[012])/.test(f.cuenta)).map(({ nombre: _n, ...f }) => f);
      expect(sinPersonal(sl.filas)).toEqual(sinPersonal(sc.filas));
    }
    const [dc, dl] = await losDos(`/diario?${p}`);
    expect([dl.totalDebe, dl.totalHaber]).toEqual([dc.totalDebe, dc.totalHaber]);
    const sumas = (d: { cuentas: Array<{ cuenta: string; saldoInicial: number; totalDebe: number; totalHaber: number; saldoFinal: number }> }) => {
      const m: Record<string, number[]> = {};
      for (const c of d.cuentas) {
        const k = /^(46[05]|64[012])/.test(c.cuenta) ? c.cuenta.slice(0, 3) : c.cuenta;
        const v = [c.saldoInicial, c.totalDebe, c.totalHaber, c.saldoFinal];
        m[k] = (m[k] ?? [0, 0, 0, 0]).map((x, i) => Math.round((x + v[i]) * 100) / 100);
      }
      return m;
    };
    const [mc, ml] = await losDos(`/mayor?${p}&cuentaDesde=1&cuentaHasta=9`);
    expect(sumas(ml)).toEqual(sumas(mc));
    const [tc, tl] = await losDos(`/terceros/proveedores?${p}`);
    expect(tl.totales).toEqual(tc.totales);
  });

  it('el mayor de la 640 tiene una fila por mes; el contable, una por trabajador', async () => {
    const [c, l] = await losDos('/mayor?ejercicio=2026&cuenta=640');
    expect(c.cuentas[0].movimientos).toHaveLength(4);
    expect(l.cuentas[0].movimientos).toEqual([
      expect.objectContaining({ fecha: '2026-03-31', asiento: 'NOMINAS-2026-03', asientoId: 'nominas-2026-03-NOMINA-POSTED', concepto: 'Nóminas 03/2026 (agrupadas)', debe: 6061.2 }),
    ]);
    expect(l.tabla.notas.join(' ')).toContain('Las nóminas y sus pagos salen agrupados por mes');
    expect(c.tabla.notas.join(' ')).not.toContain('agrupados');
  });

  it('el mayor de la subcuenta de un trabajador sale vacío, sin decir que existe', async () => {
    const [real, inventada] = [await ver('solo_lectura', '/mayor?ejercicio=2026&cuenta=4650001'), await ver('solo_lectura', '/mayor?ejercicio=2026&cuenta=4659123')];
    expect(real.cuentas).toEqual([]);
    expect(real.tabla.notas).toEqual(inventada.tabla.notas);
    expect((await ver('solo_lectura', '/sumas-saldos?ejercicio=2026&cuenta=4650001')).filas).toEqual([]);
    expect((await ver('contable', '/mayor?ejercicio=2026&cuenta=4650001')).cuentas).toHaveLength(1);
  });

  it.each([
    ['46500000', '57299999'],
    ['46500000', '46599999'],
    ['4650', '4659'],
    ['46000000', '47999999'],
    ['4600000', '4699999'],
    ['465', '465'],
    ['40000000', '49999999'],
  ])('un rango de cuentas largo que cubre la 465 o la 460 enteras suma lo mismo que al contable (%s a %s)', async (desde, hasta) => {
    const p = `ejercicio=2026&cuentaDesde=${desde}&cuentaHasta=${hasta}`;
    const [sc, sl] = await losDos(`/sumas-saldos?${p}`);
    expect(sc.totales.debe + sc.totales.haber).toBeGreaterThan(0);
    expect(sl.totales).toEqual(sc.totales);
    const [mc, ml] = await losDos(`/mayor?${p}`);
    const total = (m: { cuentas: Array<Record<'totalDebe' | 'totalHaber' | 'saldoFinal', number>> }) =>
      (['totalDebe', 'totalHaber', 'saldoFinal'] as const).map((k) => Math.round(m.cuentas.reduce((s, c) => s + c[k] * 100, 0)));
    expect(total(ml)).toEqual(total(mc));
    expect([...sl.tabla.notas, ...ml.tabla.notas].join(' ')).not.toContain('solo una parte');
  });

  it.each([
    ['cuentaDesde=4650002&cuentaHasta=5729999', '465'],
    ['cuentaDesde=4000000&cuentaHasta=4650002', '465'],
    ['cuentaDesde=4650001&cuentaHasta=4650001', '465'],
    ['cuenta=4600007', '460'],
  ])('un filtro que solo coge una parte de esas cuentas no la enseña y lo dice (%s)', async (filtro, grupo) => {
    for (const informe of ['/sumas-saldos', '/mayor']) {
      const l = await ver('solo_lectura', `${informe}?ejercicio=2026&${filtro}`);
      expect([informe, JSON.stringify(l.filas ?? l.cuentas).includes(`"cuenta":"${grupo}`)]).toEqual([informe, false]);
      expect([informe, l.tabla.notas.join(' ')]).toEqual([informe, expect.stringContaining(`solo una parte de la cuenta ${grupo}`)]);
      expect(l.tabla.notas.join(' ')).not.toContain('No hay movimientos en esas cuentas');
      expect((await ver('contable', `${informe}?ejercicio=2026&${filtro}`)).tabla.notas.join(' ')).not.toContain('solo una parte');
    }
  });

  it('en un mes cortado no sale nada de sus nóminas, y las fechas de inicio no lo aíslan', async () => {
    const d = await ver('solo_lectura', '/diario?desde=2026-03-01&hasta=2026-03-20');
    expect(d.asientos.map((a: { concepto: string }) => a.concepto)).toEqual(['Compra de material']);
    const deLa640 = async (desde: string) => (await ver('solo_lectura', `/mayor?desde=${desde}&hasta=2026-03-31&cuenta=640`)).cuentas[0].totalDebe;
    expect([await deLa640('2026-03-14'), await deLa640('2026-03-15')]).toEqual([6061.2, 6061.2]);
  });

  it('el diario del contable no cambia y el del lector no numera los agrupados', async () => {
    const [c, l] = await losDos('/diario?ejercicio=2026');
    expect(c.asientos).toHaveLength(9);
    expect(l.asientos.map((a: { numero: string; orden: number | null }) => [a.numero.replace(/^AJ-\d+$/, 'AJ'), a.orden === null])).toEqual([
      ['AJ', false],
      ['AJ', false],
      ['NOMINAS-2026-03', true],
      ['PAGO-NOMINAS-2026-04', true],
    ]);
  });

  it('la condición de «asiento de nómina» es la misma en código, en Prisma y en SQL', async () => {
    const todos = await prisma.journalEntry.findMany({ where: { companyId: E }, include: { lineas: true } });
    const esperado = todos.filter((a) => esAsientoDeNomina(aAsientoInforme(a))).map((a) => a.id).sort();
    expect(esperado).toHaveLength(9);
    const ids = async (where: Prisma.JournalEntryWhereInput) => (await prisma.journalEntry.findMany({ where: { AND: [{ companyId: E }, where] }, select: { id: true } })).map((a) => a.id).sort();
    const sql = async (c: Prisma.Sql) => (await prisma.$queryRaw<Array<{ id: string }>>`SELECT e.id FROM JournalEntry e WHERE e.companyId = ${E} AND ${c}`).map((a) => a.id).sort();
    const resto = todos.map((a) => a.id).filter((id) => !esperado.includes(id)).sort();
    expect(await ids(whereAsientoDeNomina())).toEqual(esperado);
    expect(await ids(whereNoAsientoDeNomina())).toEqual(resto);
    expect(await sql(sqlAsientoDeNomina())).toEqual(esperado);
    expect(await sql(Prisma.sql`NOT ${sqlAsientoDeNomina()}`)).toEqual(resto);
  });
});
