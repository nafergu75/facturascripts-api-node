/**
 * D22 en Contabilidad > Movimientos (GET /informes-contables/apuntes): quien tiene Contabilidad en
 * lectura y NO Nóminas (solo_lectura) recibe las nóminas agrupadas por mes, ni la búsqueda ni los
 * importes le dejan sondear una nómina, las páginas cuadran y los totales son los del contable.
 * Con la app real (token, permisos de la BD). Necesita MySQL. Datos inventados.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { randomBytes } from 'crypto';
import request from 'supertest';
import * as XLSX from 'xlsx';
import { app } from '../app';
import { prisma } from '../config/database';
import { authService } from '../services/auth.service';
import { hashPassword } from '../utils/password';
import { MAX_DESCARGA, type Apunte } from '../services/apuntesContables.service';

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
      lineas: {
        create: lineas.filter(([, debe, haber]) => debe || haber).map(([accountCode, debe, haber, accountName]) => ({
          accountCode, debe, haber, accountName: accountName ?? accountCode, companyId: E, referencia: accountName ? `REF ${accountCode}` : null,
        })),
      },
    },
  });
const nomina = (fecha: string, sub: string, bruto: number, ss: number, irpf: number, extra = {}) =>
  asiento(
    fecha,
    `Nómina ${fecha.slice(5, 7)}/${fecha.slice(0, 4)} - trabajador ${sub}`,
    [['640000', bruto, 0], ['642000', ss, 0], ['476000', 0, ss], ['475101', 0, irpf], [sub, 0, Math.round((bruto - irpf) * 100) / 100, `Remuneraciones pendientes - trabajador ${sub}`]],
    { origen: 'NOMINA', invoiceType: 'NOMINA', invoiceId: `nom-${++n}`, numero: `NOM-${n}`, ...extra },
  );

const pedir = (perfil: Perfil, q: string) => request(app).get(`/companies/${E}/informes-contables/apuntes?${q}`).set('Authorization', `Bearer ${token[perfil]}`);
interface Listado {
  totales: { apuntes: number; debe: number; haber: number; diferencia: number; enBorrador: number; deCierre: number };
  pagina: number;
  paginas: number;
  apuntes: Apunte[];
}
async function ver(perfil: Perfil, q: string): Promise<Listado> {
  const r = await pedir(perfil, q.includes('porPagina=') ? q : `${q}&porPagina=200`);
  expect([q, r.status]).toEqual([q, 200]);
  return r.body.data;
}
async function celdas(perfil: Perfil, q: string): Promise<unknown[][]> {
  const r = await pedir(perfil, `${q}&formato=xlsx`)
    .buffer(true)
    .parse(((res: NodeJS.ReadableStream, cb: (e: Error | null, b: Buffer) => void) => {
      const trozos: Buffer[] = [];
      res.on('data', (c: Buffer) => trozos.push(c));
      res.on('end', () => cb(null, Buffer.concat(trozos)));
    }) as never);
  expect([q, r.status]).toEqual([q, 200]);
  const libro = XLSX.read(r.body, { type: 'buffer' });
  return libro.SheetNames.flatMap((h) => XLSX.utils.sheet_to_json<unknown[]>(libro.Sheets[h], { header: 1 }));
}

/** Nada de una persona: ni su subcuenta, ni su asiento, ni su nombre, ni un importe suyo. */
const RASTROS = [/46[05]0\d/, /trabajador 465/i, /NOM-\d/, /Fulano/, /1873[.,]45/, /987[.,]65/, /1686[.,]1\b/, /1176[.,]1\b/];
const rastrosEn = (texto: string) => RASTROS.filter((r) => r.test(texto)).map(String);

const PERIODOS = ['ejercicio=2026', 'ejercicio=2026&trimestre=1', 'ejercicio=2026&mes=3', 'ejercicio=2026&mes=4', 'ejercicio=2026&trimestre=2', 'ejercicio=2025', 'desde=2025-12-01&hasta=2026-04-30'];
const importes = ({ debe, haber, diferencia, deCierre }: Listado['totales']) => ({ debe, haber, diferencia, conCierre: deCierre > 0 });

describeBd('D22: apuntes contables sin permiso de Nóminas', () => {
  beforeAll(async () => {
    E = (await prisma.company.create({ data: { name: `D22 apuntes ${SUFIJO}`, fsBaseUrl: '', fsApiKeyEnc: '', isActive: true }, select: { id: true } })).id;
    proveedor = (await prisma.supplier.create({ data: { companyId: E, nombreFiscal: `Proveedor ${SUFIJO}`, nifCif: 'B12345674', subcuenta400: '4000001' }, select: { id: true } })).id;

    // 2025: una nómina del diario de la gestoría, con el nombre en el concepto.
    await asiento('2025-12-20', 'Nómina diciembre Fulano de Tal', [['640000', 1500, 0, 'Fulano de Tal'], ['4650001', 0, 1500, 'Fulano de Tal']], { origen: 'HISTORICO' });
    // 2026: la apertura con el saldo de dos trabajadores y un anticipo.
    await asiento('2026-01-01', 'Apertura ejercicio 2026', [['5720001', 9000, 0], ['4600007', 100, 0, 'Anticipo Fulano'], ['4650001', 0, 1500, 'Fulano de Tal'], ['4650002', 0, 987.65, 'Trabajador 4650002'], ['100000', 0, 6612.35]], { origen: 'APERTURA' });
    await asiento('2026-03-10', 'Compra de material', [['600000', 300, 0], ['4000001', 0, 300]]);
    await nomina('2026-03-14', '4650004', 987.65, 0, 0);
    await nomina('2026-03-31', '4650001', 2000, 600, 300);
    await nomina('2026-03-31', '4650002', 1873.45, 562.04, 187.35);
    await nomina('2026-03-31', '4650003', 1200.1, 360.03, 24);
    await nomina('2026-03-31', '4650002', 1873.45, 0, 0, { estado: 'DRAFT' });
    await nomina('2026-03-31', '4650001', 2000, 0, 0, { estado: 'PENDING_REVIEW' });
    await nomina('2026-03-31', '4650001', 2000, 0, 0, { estado: 'DRAFT' });
    await nomina('2026-03-31', '4650003', 1200.1, 0, 0, { estado: 'PENDING_REVIEW' });
    await nomina('2026-03-31', '4650002', 555.55, 0, 0, { estado: 'REVERSED' });
    await asiento('2026-04-05', 'Pago nóminas 03/2026', [['4650001', 1700, 0], ['4650002', 1686.1, 0], ['5720001', 0, 3386.1]], { origen: 'NOMINA_PAGO', invoiceType: 'NOMINA_PAGO', invoiceId: '2026-03' });
    // Sin tipo de nómina: conciliado en el banco y a mano, con el nombre en el concepto.
    await asiento('2026-04-20', 'Transferencia Fulano de Tal', [['4650004', 987.65, 0, 'Fulano de Tal'], ['5720001', 0, 987.65]], { origen: 'TESORERIA' });
    await asiento('2026-04-30', 'Anticipo Fulano de Tal', [['4600007', 150, 0, 'Anticipo Fulano'], ['5720001', 0, 150]]);
    await asiento('2026-05-08', 'Pago al proveedor', [['4000001', 300, 0], ['5720001', 0, 300]], { origen: 'TESORERIA' });
    await asiento('2026-12-31', 'Regularización ejercicio 2026', [['129000', 7307.27, 0], ['640000', 0, 6061.2], ['642000', 0, 946.07], ['600000', 0, 300]], { origen: 'REGULARIZACION' });
    await asiento('2026-12-31', 'Cierre ejercicio 2026', [['4650003', 1176.1, 0, 'Trabajador 4650003'], ['4650002', 987.65, 0, 'Trabajador 4650002'], ['5720001', 0, 2163.75]], { origen: 'CIERRE' });

    const hash = await hashPassword(CONTRASENA);
    for (const perfil of ['contable', 'solo_lectura'] as Perfil[]) {
      const email = `d22-ap-${perfil}-${SUFIJO}@test.local`;
      await prisma.user.create({ data: { email, passwordHash: hash, memberships: { create: { companyId: E, role: perfil } } } });
      token[perfil] = (await authService.login({ email, password: CONTRASENA })).token;
    }
  });

  afterAll(async () => {
    const ids = (await prisma.user.findMany({ where: { email: { endsWith: `-${SUFIJO}@test.local` } }, select: { id: true } })).map((u) => u.id);
    await prisma.auditLog.deleteMany({ where: { OR: [{ userId: { in: ids } }, { companyId: E }] } });
    await prisma.user.deleteMany({ where: { id: { in: ids } } });
    await prisma.journalEntry.deleteMany({ where: { companyId: E } });
    await prisma.supplier.deleteMany({ where: { companyId: E } });
    await prisma.company.deleteMany({ where: { id: E } });
  });

  it('ni el listado ni el Excel llevan el rastro de un trabajador (y el contable sí lo ve)', async () => {
    const conRastro: string[] = [];
    for (const p of [...PERIODOS, 'desde=2026-03-01&hasta=2026-03-20', 'desde=2026-04-10&hasta=2026-04-25']) {
      for (const q of [p, `${p}&incluirCierre=1`]) {
        const r = [...rastrosEn(JSON.stringify(await ver('solo_lectura', q))), ...rastrosEn(JSON.stringify(await celdas('solo_lectura', q)))];
        if (r.length) conRastro.push(`${q}: ${r.join(' ')}`);
      }
    }
    expect(conRastro).toEqual([]);
    expect(rastrosEn(JSON.stringify(await ver('contable', 'ejercicio=2026&incluirCierre=1')))).toHaveLength(RASTROS.length);
  });

  it('la búsqueda, la cuenta y los importes no dejan sondear una nómina', async () => {
    const encontrados: Record<string, number> = {};
    const sondeos = [
      'texto=4650001', 'texto=trabajador', 'texto=Fulano', 'texto=NOM-', 'cuenta=4650001', 'cuenta=4650', 'cuenta=4600007',
      'importeMin=1873.45&importeMax=1873.45', 'importeMin=1686.10&importeMax=1686.10', 'importeMin=987.65&importeMax=987.65', 'importeMin=1500&importeMax=1500', 'importeMin=1176.10&importeMax=1176.10',
    ];
    for (const s of sondeos) {
      const { totales, apuntes } = await ver('solo_lectura', `ejercicio=2026&incluirCierre=1&${s}`);
      if (totales.apuntes || totales.debe || totales.haber || totales.deCierre || apuntes.length) encontrados[s] = totales.apuntes;
      expect([s, (await ver('contable', `ejercicio=2026&incluirCierre=1&${s}`)).totales.apuntes > 0]).toEqual([s, true]);
    }
    expect(encontrados).toEqual({});
  });

  it.each(PERIODOS)('el Debe, el Haber y la diferencia son los del contable al céntimo (%s)', async (p) => {
    for (const extra of ['', '&incluirCierre=1', '&estado=aprobados', '&estado=borradores', '&cuenta=640', '&cuenta=465', '&cuenta=46', '&cuenta=4&incluirCierre=1', '&cuenta=572', `&tercero=${proveedor}&tipoTercero=proveedor`]) {
      const [c, l] = [await ver('contable', p + extra), await ver('solo_lectura', p + extra)];
      expect([extra, importes(l.totales)]).toEqual([extra, importes(c.totales)]);
      expect([extra, l.apuntes.length, l.apuntes.filter((a) => a.estado === 'BORRADOR').length]).toEqual([extra, l.totales.apuntes, l.totales.enBorrador]);
      const suma = (k: 'debe' | 'haber') => Math.round(l.apuntes.reduce((s, a) => s + a[k] * 100, 0)) / 100;
      expect([extra, suma('debe'), suma('haber')]).toEqual([extra, l.totales.debe, l.totales.haber]);
    }
  });

  it.each([1, 2, 3, 5, 200])('de %i en %i las páginas dan los mismos apuntes, sin repetir ni saltar', async (porPagina) => {
    const q = 'ejercicio=2026&incluirCierre=1';
    const todo = await ver('solo_lectura', q);
    expect(todo.apuntes.length).toBeGreaterThan(20);
    expect(new Set(todo.apuntes.map((a) => a.id)).size).toBe(todo.apuntes.length);
    const paginas = Math.ceil(todo.totales.apuntes / porPagina);
    const vistos: string[] = [];
    for (let pagina = 1; pagina <= paginas; pagina++) {
      const r = await ver('solo_lectura', `${q}&porPagina=${porPagina}&pagina=${pagina}`);
      expect([r.paginas, r.totales]).toEqual([paginas, todo.totales]);
      if (pagina < paginas) expect(r.apuntes).toHaveLength(porPagina);
      vistos.push(...r.apuntes.map((a) => a.id));
    }
    expect(vistos).toEqual(todo.apuntes.map((a) => a.id));
    expect((await ver('solo_lectura', `${q}&porPagina=${porPagina}&pagina=${paginas + 1}`)).apuntes).toEqual([]);
  });

  it('las nóminas van al final, por mes, una línea por cuenta; la apertura, con una sola 465', async () => {
    const { apuntes } = await ver('solo_lectura', 'ejercicio=2026');
    const resumen = (l: Apunte[]) => l.map((a) => [a.fecha, a.asiento, a.estado, a.cuenta, a.debe, a.haber]);
    expect(resumen(apuntes.slice(8))).toEqual([
      ['2026-03-31', 'NOMINAS-2026-03', 'BORRADOR', '640000', 3873.45, 0],
      ['2026-03-31', 'NOMINAS-2026-03', 'BORRADOR', '465', 0, 3873.45],
      ['2026-03-31', 'NOMINAS-2026-03', 'BORRADOR', '640000', 3200.1, 0],
      ['2026-03-31', 'NOMINAS-2026-03', 'BORRADOR', '465', 0, 3200.1],
      ['2026-03-31', 'NOMINAS-2026-03', 'APROBADO', '640000', 6061.2, 0],
      ['2026-03-31', 'NOMINAS-2026-03', 'APROBADO', '642000', 1522.07, 0],
      ['2026-03-31', 'NOMINAS-2026-03', 'APROBADO', '465', 0, 5549.85],
      ['2026-03-31', 'NOMINAS-2026-03', 'APROBADO', '475101', 0, 511.35],
      ['2026-03-31', 'NOMINAS-2026-03', 'APROBADO', '476000', 0, 1522.07],
      ['2026-04-30', 'PAGO-NOMINAS-2026-04', 'APROBADO', '460', 150, 0],
      ['2026-04-30', 'PAGO-NOMINAS-2026-04', 'APROBADO', '465', 4373.75, 0],
      ['2026-04-30', 'PAGO-NOMINAS-2026-04', 'APROBADO', '5720001', 0, 4523.75],
    ]);
    // La apertura, en su sitio, por Debe: una 460 y una 465 con la suma de sus trabajadores.
    const apertura = apuntes.slice(0, 4).map((a) => [a.concepto, a.cuenta, a.debe, a.haber]);
    expect(apertura).toEqual(expect.arrayContaining([['Apertura ejercicio 2026', '460', 100, 0], ['Apertura ejercicio 2026', '465', 0, 2487.65]]));
    expect(apuntes.find((a) => a.asiento === 'NOMINAS-2026-03' && a.estado === 'APROBADO')).toMatchObject({
      id: 'nominas-2026-03-NOMINA-POSTED:640000',
      asientoId: 'nominas-2026-03-NOMINA-POSTED',
      enlaceAsiento: '/dashboard/motor-contable/nominas-2026-03-NOMINA-POSTED',
      concepto: 'Nóminas 03/2026 (agrupadas)',
      tipoAsiento: 'NORMAL',
      referencia: null,
      documento: { tipo: 'NOMINA', texto: 'Nóminas del mes (agrupadas)', enlace: null },
      tercero: null,
    });
    expect(apuntes[apuntes.length - 1].documento).toEqual({ tipo: 'PAGO_NOMINAS', texto: 'Pago de nóminas del mes (agrupado)', enlace: null });
    expect(apuntes.every((a) => a.nombreCuenta)).toBe(true);
  });

  it('los filtros valen sobre lo agrupado', async () => {
    const cuantos = async (q: string) => (await ver('solo_lectura', `ejercicio=2026&estado=aprobados&${q}`)).apuntes.map((a) => `${a.asiento} ${a.cuenta}`);
    expect(await cuantos('texto=nominas%2003/2026')).toHaveLength(5);
    expect(await cuantos('texto=PAGO-NOMINAS')).toHaveLength(3);
    expect(await cuantos('texto=%25')).toEqual([]);
    expect(await cuantos('importeMin=6061.20&importeMax=6061.20')).toEqual(['NOMINAS-2026-03 640000']);
    expect(await cuantos('cuenta=640')).toEqual(['NOMINAS-2026-03 640000']);
  });

  it('en un mes cortado no sale nada de sus nóminas, y la fecha de inicio no lo aísla', async () => {
    const cortado = await ver('solo_lectura', 'desde=2026-03-01&hasta=2026-03-20');
    expect(cortado.apuntes.map((a) => a.concepto)).toEqual(['Compra de material', 'Compra de material']);
    expect(cortado.totales).toMatchObject({ apuntes: 2, debe: 300, haber: 300 });
    const deLa640 = async (desde: string) => (await ver('solo_lectura', `desde=${desde}&hasta=2026-03-31&cuenta=640&estado=aprobados`)).totales.debe;
    expect([await deLa640('2026-03-14'), await deLa640('2026-03-15'), await deLa640('2026-03-31')]).toEqual([6061.2, 6061.2, 6061.2]);
  });

  it('con una apertura a mitad de mes, cada apunte lleva a un asiento con el mismo importe', async () => {
    const creados = [
      await nomina('2027-03-05', '4650001', 1000, 0, 0),
      await asiento('2027-03-16', 'Apertura ejercicio 2027', [['5720001', 1000, 0], ['4650001', 0, 1000, 'Fulano de Tal']], { origen: 'APERTURA' }),
      await nomina('2027-03-31', '4650002', 2000, 0, 0),
      // Todo lo de mayo es anterior a su apertura.
      await nomina('2027-05-05', '4650001', 700, 0, 0),
      await asiento('2027-05-16', 'Apertura ejercicio 2027', [['5720001', 700, 0], ['4650001', 0, 700, 'Fulano de Tal']], { origen: 'APERTURA' }),
    ];
    try {
      const distintos: string[] = [];
      for (const mes of [3, 5]) {
        const { apuntes, totales } = await ver('solo_lectura', `ejercicio=2027&mes=${mes}`);
        expect(importes(totales)).toEqual(importes((await ver('contable', `ejercicio=2027&mes=${mes}`)).totales));
        const deNomina = apuntes.filter((a) => a.asientoId.startsWith('nominas-'));
        expect(deNomina).toHaveLength(mes === 3 ? 4 : 2);
        for (const a of deNomina) {
          const r = await request(app).get(`/companies/${E}/accounting/journal-entries/${a.asientoId}`).set('Authorization', `Bearer ${token.solo_lectura}`);
          const linea = (r.body.lineas as Array<{ accountCode: string; debe: number; haber: number }> | undefined)?.find((l) => l.accountCode === a.cuenta);
          if (linea?.debe !== a.debe || linea?.haber !== a.haber) distintos.push(`${a.asientoId} ${a.cuenta}: ${a.debe}/${a.haber} y el asiento ${r.status} ${linea?.debe}/${linea?.haber}`);
        }
      }
      expect(distintos).toEqual([]);
    } finally {
      await prisma.journalEntry.deleteMany({ where: { id: { in: creados.map((a) => a.id) } } });
    }
  });

  it('las descargas avisan, cuadran con la pantalla y respetan el tope con lo agrupado dentro', async () => {
    const q = 'ejercicio=2026';
    const [filas, l] = [await celdas('solo_lectura', q), await ver('solo_lectura', q)];
    const total = filas.find((f) => f.some((c) => String(c).startsWith('Total (')))!;
    expect(total.filter((c) => c !== undefined && c !== null && c !== '')).toEqual([`Total (${l.totales.apuntes} apuntes)`, l.totales.debe, l.totales.haber]);
    expect(filas.filter((f) => f.some((c) => /^(PAGO-)?NOMINAS-2026/.test(String(c))))).toHaveLength(12);
    expect(JSON.stringify(filas)).toContain('Las nóminas y sus pagos salen agrupados por mes');
    expect(JSON.stringify(await celdas('contable', q))).not.toContain('agrupados');
    expect((await pedir('solo_lectura', `${q}&formato=pdf`)).status).toBe(200);
    const topes = MAX_DESCARGA as { xlsx: number };
    const antes = topes.xlsx;
    try {
      topes.xlsx = l.totales.apuntes - 1;
      expect((await pedir('solo_lectura', `${q}&formato=xlsx`)).status).toBe(400);
    } finally {
      topes.xlsx = antes;
    }
  });

  it('quien tiene Nóminas lo ve todo como antes', async () => {
    const { apuntes, totales } = await ver('contable', 'ejercicio=2026&cuenta=465');
    expect(totales.apuntes).toBe(13);
    expect(apuntes.filter((a) => a.cuenta === '4650002')).toHaveLength(4);
    expect(apuntes.find((a) => a.documento?.tipo === 'NOMINA')?.documento).toEqual({ tipo: 'NOMINA', texto: 'Nómina', enlace: '/dashboard/nominas' });
  });
});
