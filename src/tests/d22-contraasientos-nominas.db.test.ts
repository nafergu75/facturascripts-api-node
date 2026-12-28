/**
 * D22 (FUGA-4): anular UNA nómina de un mes bloqueado crea un contraasiento en un mes posterior. A
 * quien tiene Contabilidad en lectura y NO Nóminas (solo_lectura) se le compensa dentro del grupo
 * de ese mes: si no, el Haber de la 640 y el Debe de la 465 serían el sueldo de esa persona. Los
 * saldos no cambian, las sumas de Debe y Haber son menores y el informe lo dice, solo entonces.
 * Con la app real y la anulación de verdad (anularNominas, revertirAsiento). Necesita MySQL.
 * Datos inventados.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { randomBytes } from 'crypto';
import request from 'supertest';
import * as XLSX from 'xlsx';
import { app } from '../app';
import { prisma } from '../config/database';
import { authService } from '../services/auth.service';
import { anularNominas } from '../services/nominas.service';
import { revertirAsiento } from '../services/nominas/tesoreria';
import { cambiarBloqueoMes } from '../services/periodos.service';
import { hashPassword } from '../utils/password';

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
let n = 0;

type Linea = [cuenta: string, debe: number, haber: number];
const asiento = (fecha: string, descripcion: string, lineas: Linea[], extra: { origen?: string; invoiceType?: string; invoiceId?: string } = {}) =>
  prisma.journalEntry.create({
    data: {
      companyId: E,
      fecha: new Date(`${fecha}T00:00:00.000Z`),
      numeroAsiento: `ORIG-${++n}`,
      descripcion,
      origen: extra.origen ?? 'AJUSTE_MANUAL',
      estado: 'POSTED',
      invoiceType: extra.invoiceType ?? null,
      invoiceId: extra.invoiceId ?? null,
      lineas: { create: lineas.map(([accountCode, debe, haber]) => ({ accountCode, debe, haber, accountName: accountCode, companyId: E })) },
    },
  });
/** Nómina contabilizada: la ficha y su asiento. Devuelve el id de la ficha. */
async function nomina(empleadoId: string, mes: number, sub: string, bruto: number, irpf: number): Promise<string> {
  const fecha = new Date(Date.UTC(2026, mes, 0)).toISOString().slice(0, 10);
  const a = await asiento(fecha, `Nómina ${mes}/2026 - trabajador ${sub}`, [['640000', bruto, 0], ['475101', 0, irpf], [sub, 0, Math.round((bruto - irpf) * 100) / 100]], { origen: 'NOMINA', invoiceType: 'NOMINA' });
  const ficha = await prisma.nomina.create({
    data: { companyId: E, empleadoId, ejercicio: 2026, mes, tipo: 'ORDINARIA', fechaDevengo: fecha, fechaPago: fecha, brutoDinerario: bruto, irpf, ssEmpresa: 0, ssTrabajador: 0, estado: 'CONTABILIZADA', asientoId: a.id },
  });
  return ficha.id;
}

const pedir = (perfil: Perfil, ruta: string) => request(app).get(`/companies/${E}${ruta}`).set('Authorization', `Bearer ${token[perfil]}`);
async function ver(perfil: Perfil, ruta: string) {
  const r = await pedir(perfil, ruta);
  expect([ruta, r.status]).toEqual([ruta, 200]);
  return r.body.data ?? r.body;
}
async function excel(perfil: Perfil, ruta: string): Promise<string> {
  const r = await pedir(perfil, `${ruta}&formato=xlsx`)
    .buffer(true)
    .parse(((res: NodeJS.ReadableStream, cb: (e: Error | null, b: Buffer) => void) => {
      const trozos: Buffer[] = [];
      res.on('data', (c: Buffer) => trozos.push(c));
      res.on('end', () => cb(null, Buffer.concat(trozos)));
    }) as never);
  expect([ruta, r.status]).toEqual([ruta, 200]);
  const libro = XLSX.read(r.body, { type: 'buffer' });
  return JSON.stringify(libro.SheetNames.flatMap((h) => XLSX.utils.sheet_to_json(libro.Sheets[h], { header: 1 })));
}

/** Los importes de lo anulado: la nómina (bruto, IRPF y líquido), el pago de una persona y el suplido. */
const ANULADO = /(?<!\d)(1873[.,]45|187[.,]35|1686[.,]1\b|700[.,]01|33[.,]33)/;
const NOTA = 'nóminas o pagos anulados con un contraasiento';
const JUNIO = 'desde=2026-06-01&hasta=2026-06-30';
const INF = '/informes-contables';
const cent = (x: number) => Math.round(x * 100);

describeBd('D22: contraasientos de nómina sin permiso de Nóminas', () => {
  beforeAll(async () => {
    E = (await prisma.company.create({ data: { name: `D22 contra ${SUFIJO}`, fsBaseUrl: '', fsApiKeyEnc: '', isActive: true }, select: { id: true } })).id;
    proveedor = (await prisma.supplier.create({ data: { companyId: E, nombreFiscal: `Gestoría ${SUFIJO}`, nifCif: 'B12345674', subcuenta410: '4100001' }, select: { id: true } })).id;
    for (const codigo of ['640000', '475101', '4650001', '4650002', '4650003', '5720001', '600000', '4000001', '4100001']) {
      await prisma.chartOfAccounts.create({ data: { companyId: E, codigo, nombre: `Cuenta ${codigo}`, grupo: Number(codigo[0]), nivel: codigo.length, naturaleza: 'PASIVO', tipoUso: 'BALANCE', esBasePGC: false } });
    }
    const personas: string[] = [];
    for (const i of [1, 2, 3]) personas.push((await prisma.empleado.create({ data: { companyId: E, nif: `0000000${i}X`, nombre: `Fulano ${i}` } })).id);
    const pago = await asiento('2026-04-05', 'Pago nóminas 03/2026', [['4650002', 700.01, 0], ['5720001', 0, 700.01]], { origen: 'NOMINA_PAGO', invoiceType: 'NOMINA_PAGO', invoiceId: '2026-03' });
    // Un sueldo apuntado a mano por la cuenta de la gestoría (un proveedor).
    const suplido = await asiento('2026-04-06', 'Paga por la gestoría', [['640000', 33.33, 0], ['4100001', 0, 33.33]]);
    // Otros del mismo mes: si no, el saldo inicial de junio sería ya el importe de uno solo.
    await asiento('2026-04-05', 'Pago nóminas 03/2026', [['4650001', 410, 0], ['5720001', 0, 410]], { origen: 'NOMINA_PAGO', invoiceType: 'NOMINA_PAGO', invoiceId: '2026-03' });
    await asiento('2026-04-07', 'Paga por la gestoría', [['640000', 55, 0], ['4100001', 0, 55]]);
    await nomina(personas[0], 5, '4650001', 2000, 300);
    const corregir = await nomina(personas[1], 5, '4650002', 1873.45, 187.35);
    await nomina(personas[0], 6, '4650001', 2100, 310);
    await nomina(personas[1], 6, '4650002', 1900.5, 190.05);
    await nomina(personas[2], 6, '4650003', 1400, 28);
    await asiento('2026-06-05', 'Pago nóminas 05/2026', [['4650001', 1700, 0], ['4650003', 1500, 0], ['5720001', 0, 3200]], { origen: 'NOMINA_PAGO', invoiceType: 'NOMINA_PAGO', invoiceId: '2026-05' });
    await asiento('2026-06-07', 'Paga por la gestoría', [['640000', 90, 0], ['4100001', 0, 90]]);
    await asiento('2026-06-08', 'Compra de material', [['600000', 300, 0], ['4000001', 0, 300]]);

    const hash = await hashPassword(CONTRASENA);
    let userId = '';
    for (const perfil of ['contable', 'solo_lectura'] as Perfil[]) {
      const email = `d22-co-${perfil}-${SUFIJO}@test.local`;
      userId = (await prisma.user.create({ data: { email, passwordHash: hash, memberships: { create: { companyId: E, role: perfil } } } })).id;
      token[perfil] = (await authService.login({ email, password: CONTRASENA })).token;
    }
    // Abril y mayo, bloqueados: lo de esos meses se anula con contraasientos de junio.
    await cambiarBloqueoMes(E, 2026, 4, 'bloqueado', { confirmar: true, userId });
    await cambiarBloqueoMes(E, 2026, 5, 'bloqueado', { confirmar: true, userId });
    const r = await anularNominas(E, 2026, 5, { nominaIds: [corregir], fecha: '2026-06-10', userId });
    expect(r.contraasientos).toHaveLength(1);
    for (const [id, origen, invoiceType] of [[pago.id, 'NOMINA_PAGO', 'NOMINA_PAGO'], [suplido.id, 'AJUSTE_MANUAL', 'MANUAL_ANULACION']]) {
      const c = await prisma.$transaction((tx) =>
        revertirAsiento(tx, E, id, { abierto: false, fechaAnulacion: '2026-06-12', origen, invoiceType, invoiceId: id, userId, motivo: 'Equivocado' }),
      );
      expect(c.contraasiento).not.toBeNull();
    }
  });

  afterAll(async () => {
    const ids = (await prisma.user.findMany({ where: { email: { endsWith: `-${SUFIJO}@test.local` } }, select: { id: true } })).map((u) => u.id);
    await prisma.auditLog.deleteMany({ where: { OR: [{ userId: { in: ids } }, { companyId: E }] } });
    await prisma.user.deleteMany({ where: { id: { in: ids } } });
    await prisma.nomina.deleteMany({ where: { companyId: E } });
    await prisma.empleado.deleteMany({ where: { companyId: E } });
    await prisma.journalEntry.deleteMany({ where: { companyId: E } });
    await prisma.chartOfAccounts.deleteMany({ where: { companyId: E } });
    await prisma.supplier.deleteMany({ where: { companyId: E } });
    await prisma.company.deleteMany({ where: { id: E } });
  });

  it('ninguna pantalla deja aislado el importe de la persona anulada (y el contable lo ve)', async () => {
    const conFuga: string[] = [];
    for (const ruta of [
      `${INF}/sumas-saldos?${JUNIO}`,
      `${INF}/sumas-saldos?${JUNIO}&nivel=3`,
      `${INF}/mayor?${JUNIO}&cuentaDesde=1&cuentaHasta=9`,
      `${INF}/diario?${JUNIO}`,
      `${INF}/apuntes?${JUNIO}`,
      '/accounting/journal-entries?page=1&limit=50&desde=2026-06-01&hasta=2026-06-30',
    ]) {
      if (ANULADO.test(JSON.stringify(await ver('solo_lectura', ruta)))) conFuga.push(ruta);
      expect([ruta, ANULADO.test(JSON.stringify(await ver('contable', ruta)))]).toEqual([ruta, true]);
    }
    for (const tipo of ['NOMINA', 'NOMINA_PAGO']) {
      const ruta = `/accounting/journal-entries/nominas-2026-06-${tipo}-POSTED`;
      if (ANULADO.test(JSON.stringify(await ver('solo_lectura', ruta)))) conFuga.push(ruta);
    }
    expect(conFuga).toEqual([]);
    for (const x of ['1873.45', '700.01']) expect([x, (await ver('solo_lectura', `${INF}/apuntes?${JUNIO}&importeMin=${x}&importeMax=${x}`)).totales.apuntes]).toEqual([x, 0]);
  });

  it('los informes, los apuntes, el listado y el detalle dan lo mismo entre sí', async () => {
    type L = { cuenta: string; debe: number; haber: number };
    const orden = (ls: L[]) => ls.map((l) => [l.cuenta, l.debe, l.haber]).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
    const diario = (await ver('solo_lectura', `${INF}/diario?${JUNIO}`)).asientos as Array<{ id: string; lineas: L[] }>;
    const { apuntes } = await ver('solo_lectura', `${INF}/apuntes?${JUNIO}`);
    const { items } = await ver('solo_lectura', '/accounting/journal-entries?page=1&limit=50&desde=2026-06-01&hasta=2026-06-30');
    const mayor = (await ver('solo_lectura', `${INF}/mayor?${JUNIO}&cuentaDesde=1&cuentaHasta=9`)).cuentas as Array<{ cuenta: string; movimientos: Array<{ asientoId: string; debe: number; haber: number }> }>;
    // Nóminas: 5.400,50 + 90 - 1.873,45 - 33,33. Pagos: 3.200 - 700,01.
    for (const [tipo, neto] of [['NOMINA', 358372], ['NOMINA_PAGO', 249999]] as const) {
      const id = `nominas-2026-06-${tipo}-POSTED`;
      const esperado = orden(diario.find((a) => a.id === id)!.lineas);
      expect([tipo, esperado.reduce((s, x) => s + cent(Number(x[1])), 0), esperado.reduce((s, x) => s + cent(Number(x[2])), 0)]).toEqual([tipo, neto, neto]);
      expect(orden(apuntes.filter((a: { asientoId: string }) => a.asientoId === id))).toEqual(esperado);
      const { lineas } = await ver('solo_lectura', `/accounting/journal-entries/${id}`);
      expect(orden(lineas.map((l: { accountCode: string; debe: number; haber: number }) => ({ ...l, cuenta: l.accountCode })))).toEqual(esperado);
      const enLista = items.find((a: { id: string }) => a.id === id).lineas as L[];
      expect(enLista.map((l) => `${l.debe}/${l.haber}`).sort()).toEqual(esperado.map((x) => `${x[1]}/${x[2]}`).sort());
      expect(orden(mayor.flatMap((c) => c.movimientos.filter((m) => m.asientoId === id).map((m) => ({ ...m, cuenta: c.cuenta }))))).toEqual(esperado);
    }
  });

  it('los saldos y el resultado son los del contable; el Debe y el Haber, menores en lo mismo', async () => {
    for (const p of [JUNIO, 'ejercicio=2026']) {
      const [c, l] = [await ver('contable', `${INF}/sumas-saldos?${p}`), await ver('solo_lectura', `${INF}/sumas-saldos?${p}`)];
      const saldos = (t: Record<string, number>) => [t.saldoInicial, t.saldoDeudor, t.saldoAcreedor];
      expect(saldos(l.totales)).toEqual(saldos(c.totales));
      expect(l.cuadra).toBe(true);
      // Se van las dos columnas: 2 x (1.873,45 + 700,01 + 33,33).
      expect([cent(c.totales.debe) - cent(l.totales.debe), cent(c.totales.haber) - cent(l.totales.haber)]).toEqual([521358, 521358]);
      const [ac, al] = [await ver('contable', `${INF}/apuntes?${p}`), await ver('solo_lectura', `${INF}/apuntes?${p}`)];
      expect([al.totales.diferencia, al.totales.debe]).toEqual([ac.totales.diferencia, l.totales.debe]);
      const [gc, gl] = [await ver('contable', `${INF}/perdidas-ganancias?${p}`), await ver('solo_lectura', `${INF}/perdidas-ganancias?${p}`)];
      expect(gl.actual).toEqual(gc.actual);
      const [bc, bl] = [await ver('contable', `${INF}/balance?${p}`), await ver('solo_lectura', `${INF}/balance?${p}`)];
      expect(bl.balance).toEqual(bc.balance);
      const [tc, tl] = [await ver('contable', `${INF}/terceros/proveedores?${p}`), await ver('solo_lectura', `${INF}/terceros/proveedores?${p}`)];
      expect(tl.totales.saldoFinal).toBe(tc.totales.saldoFinal);
    }
  });

  // R2-FUGA-2: el panel quitaba la nómina anulada de su mes y el informe la resta en el de la
  // anulación: la diferencia entre los dos era el coste de esa persona.
  it('el panel cuenta lo mismo que los informes: restándolos no sale la nómina anulada', async () => {
    const P = '/movements/stats';
    const personal = async (perfil: Perfil, mes: number) => {
      const q = `anio=2026&mes=${mes}`;
      const resumen = await ver(perfil, `${P}/summary?${q}`);
      const [porMes] = (await ver(perfil, `${P}/by-month?${q}`)) as Array<{ gastoPersonal: number; expense: number }>;
      const categoria = ((await ver(perfil, `${P}/by-category?${q}`)) as Array<{ clave: string; expense: number }>).find((c) => c.clave === 'personal');
      const proveedor = ((await ver(perfil, `${P}/gastos-por-proveedor?${q}`)) as Array<{ id: string | null; total: number }>).find((x) => x.id === null);
      // Las cuatro tarjetas dicen lo mismo.
      expect([porMes.gastoPersonal, porMes.expense, categoria?.expense, proveedor?.total]).toEqual([resumen.gastoPersonal, resumen.totalExpense, resumen.gastoPersonal, resumen.gastoPersonal]);
      return resumen.gastoPersonal as number;
    };
    const informe = async (mes: '05' | '06', fin: number) => {
      const r = await ver('solo_lectura', `${INF}/perdidas-ganancias?desde=2026-${mes}-01&hasta=2026-${mes}-${fin}`);
      return Math.abs((r.actual.partidas as Array<{ codigo: string; importe: number }>).find((x) => x.codigo === '6')!.importe);
    };
    const [mayo, junio] = [await personal('solo_lectura', 5), await personal('solo_lectura', 6)];
    // En junio, además, el informe lleva los sueldos apuntados a mano: 90 - 33,33.
    expect([cent((await informe('05', 31)) - mayo), cent((await informe('06', 30)) - junio)]).toEqual([0, 5667]);
    expect([mayo, junio]).toEqual([3873.45, 3527.05]);
    // En el año, las dos se compensan; y con Nóminas, cada mes como siempre.
    const delAnio = async (perfil: Perfil) => (await ver(perfil, `${P}/summary?anio=2026`)).gastoPersonal;
    expect([await delAnio('solo_lectura'), await delAnio('contable')]).toEqual([7400.5, 7400.5]);
    expect([await personal('contable', 5), await personal('contable', 6)]).toEqual([2000, 5400.5]);
  });

  it('la nota sale solo cuando ha pasado, en las cuentas que se piden y a quien se le compensa', async () => {
    const notas = async (perfil: Perfil, ruta: string) => ((await ver(perfil, `${INF}${ruta}`)).tabla.notas as string[]).join(' ');
    const todas = '&cuentaDesde=1&cuentaHasta=9';
    for (const ruta of [`/sumas-saldos?${JUNIO}`, `/mayor?${JUNIO}${todas}`, `/mayor?${JUNIO}&cuenta=572`, `/diario?${JUNIO}`, `/terceros/proveedores?${JUNIO}`, `/terceros/proveedores/${proveedor}?${JUNIO}`]) {
      expect([ruta, await notas('solo_lectura', ruta)]).toEqual([ruta, expect.stringContaining(NOTA)]);
      expect([ruta, await notas('contable', ruta)]).toEqual([ruta, expect.not.stringContaining(NOTA)]);
    }
    // Ni en otro mes (junio solo cuenta en el saldo inicial de julio), ni en otra cuenta, ni donde no hay Debe y Haber.
    const mayo = 'desde=2026-05-01&hasta=2026-05-31';
    const julio = 'desde=2026-07-01&hasta=2026-07-31';
    for (const ruta of [
      `/sumas-saldos?${mayo}`,
      `/diario?${mayo}`,
      `/sumas-saldos?${julio}`,
      `/mayor?${julio}${todas}`,
      `/mayor?${JUNIO}&cuenta=600`,
      `/sumas-saldos?${JUNIO}&cuenta=400`,
      `/perdidas-ganancias?${JUNIO}`,
      `/balance?${JUNIO}`,
      `/terceros/proveedores?${julio}`,
    ]) {
      expect([ruta, await notas('solo_lectura', ruta)]).toEqual([ruta, expect.not.stringContaining(NOTA)]);
    }
    expect(await excel('solo_lectura', `${INF}/apuntes?${JUNIO}`)).toContain(NOTA);
    expect(await excel('contable', `${INF}/apuntes?${JUNIO}`)).not.toContain(NOTA);
    expect(await excel('solo_lectura', `${INF}/apuntes?${JUNIO}&cuenta=600`)).not.toContain(NOTA);
    expect(await excel('solo_lectura', `${INF}/apuntes?${mayo}`)).not.toContain(NOTA);
  });
});
