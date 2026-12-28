/**
 * D22: el diario de una gestoría puede llevar una 640 y una 641 por trabajador (6400001 «Sueldo
 * Fulano»). A quien tiene Contabilidad en lectura y NO Nóminas (solo_lectura) le llegan fundidas en
 * '640' y '641', como la 465 y la 460: en informes, apuntes y asientos, también en la
 * regularización (que en los apuntes se funde en SQL) y al filtrar por cuenta. Con la app real.
 * Necesita MySQL. Datos inventados.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { randomBytes } from 'crypto';
import request from 'supertest';
import * as XLSX from 'xlsx';
import { app } from '../app';
import { prisma } from '../config/database';
import { authService } from '../services/auth.service';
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
let n = 0;

type Linea = [cuenta: string, debe: number, haber: number, nombre?: string];
const asiento = (fecha: string, descripcion: string, origen: string, lineas: Linea[]) =>
  prisma.journalEntry.create({
    data: {
      companyId: E,
      fecha: new Date(`${fecha}T00:00:00.000Z`),
      numeroAsiento: `GES-${++n}`,
      descripcion,
      origen,
      estado: 'POSTED',
      lineas: { create: lineas.map(([accountCode, debe, haber, nombre]) => ({ accountCode, debe, haber, accountName: nombre ?? accountCode, companyId: E })) },
    },
  });

const pedir = (perfil: Perfil, ruta: string) => request(app).get(`/companies/${E}${ruta}`).set('Authorization', `Bearer ${token[perfil]}`);
async function ver(perfil: Perfil, ruta: string) {
  const r = await pedir(perfil, ruta);
  expect([ruta, r.status]).toEqual([ruta, 200]);
  return r.body.data ?? r.body;
}
const losDos = async (ruta: string) => [await ver('contable', ruta), await ver('solo_lectura', ruta)];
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

const INF = '/informes-contables';
/** Lo que señala a una persona: su subcuenta, su nombre o su importe. */
const RASTRO = /64[01]000\d|46500\d\d|Fulano|(?<!\d)1873[.,]45|(?<!\d)444[.,]4/;

describeBd('D22: una 640 y una 641 por trabajador, sin permiso de Nóminas', () => {
  beforeAll(async () => {
    E = (await prisma.company.create({ data: { name: `D22 640 ${SUFIJO}`, fsBaseUrl: '', fsApiKeyEnc: '', isActive: true }, select: { id: true } })).id;
    await asiento('2026-03-31', 'Nóminas marzo', 'HISTORICO', [
      ['6400001', 1873.45, 0, 'Sueldo Fulano Uno'],
      ['6400002', 1200.1, 0, 'Sueldo Fulano Dos'],
      ['4650001', 0, 1873.45, 'Fulano Uno'],
      ['4650002', 0, 1200.1, 'Fulano Dos'],
    ]);
    await asiento('2026-04-30', 'Finiquitos', 'HISTORICO', [
      ['6410001', 444.4, 0, 'Indemnización Fulano Uno'],
      ['6410002', 800, 0, 'Indemnización Fulano Dos'],
      ['5720001', 0, 1244.4],
    ]);
    await asiento('2026-05-08', 'Compra de material', 'HISTORICO', [['6000000', 300, 0], ['4000000', 0, 300]]);
    await asiento('2026-12-31', 'Regularización ejercicio 2026', 'HISTORICO_REGULARIZACION', [
      ['1290000', 4617.95, 0],
      ['6400001', 0, 1873.45, 'Sueldo Fulano Uno'],
      ['6400002', 0, 1200.1, 'Sueldo Fulano Dos'],
      ['6410001', 0, 444.4, 'Indemnización Fulano Uno'],
      ['6410002', 0, 800, 'Indemnización Fulano Dos'],
      ['6000000', 0, 300],
    ]);
    const hash = await hashPassword(CONTRASENA);
    for (const perfil of ['contable', 'solo_lectura'] as Perfil[]) {
      const email = `d22-64-${perfil}-${SUFIJO}@test.local`;
      await prisma.user.create({ data: { email, passwordHash: hash, memberships: { create: { companyId: E, role: perfil } } } });
      token[perfil] = (await authService.login({ email, password: CONTRASENA })).token;
    }
  });

  afterAll(async () => {
    const ids = (await prisma.user.findMany({ where: { email: { endsWith: `-${SUFIJO}@test.local` } }, select: { id: true } })).map((u) => u.id);
    await prisma.auditLog.deleteMany({ where: { OR: [{ userId: { in: ids } }, { companyId: E }] } });
    await prisma.user.deleteMany({ where: { id: { in: ids } } });
    await prisma.journalEntry.deleteMany({ where: { companyId: E } });
    await prisma.company.deleteMany({ where: { id: E } });
  });

  it('ninguna pantalla enseña la subcuenta, el nombre ni el importe de una persona', async () => {
    const conRastro: string[] = [];
    for (const ruta of [
      `${INF}/sumas-saldos?ejercicio=2026`,
      `${INF}/sumas-saldos?ejercicio=2026&nivel=4`,
      `${INF}/mayor?ejercicio=2026&cuentaDesde=1&cuentaHasta=9`,
      `${INF}/diario?ejercicio=2026`,
      `${INF}/diario?ejercicio=2026&incluirCierre=1`,
      `${INF}/apuntes?ejercicio=2026`,
      `${INF}/apuntes?ejercicio=2026&incluirCierre=1`,
      '/accounting/journal-entries?page=1&limit=50',
      '/accounting/journal-entries/nominas-2026-03-NOMINA-POSTED',
    ]) {
      if (RASTRO.test(JSON.stringify(await ver('solo_lectura', ruta)))) conRastro.push(ruta);
    }
    expect(conRastro).toEqual([]);
    expect(JSON.stringify(await ver('contable', `${INF}/sumas-saldos?ejercicio=2026`))).toMatch(RASTRO);
  });

  it('los apuntes de la regularización llevan una 640 y una 641, con el nombre oficial y los mismos totales', async () => {
    const q = `${INF}/apuntes?ejercicio=2026&incluirCierre=1`;
    const [c, l] = await losDos(q);
    const deRegularizacion = l.apuntes.filter((a: { tipoAsiento: string }) => a.tipoAsiento === 'REGULARIZACION');
    expect(deRegularizacion.map((a: { cuenta: string; debe: number; haber: number }) => [a.cuenta, a.debe, a.haber]).sort()).toEqual([
      ['1290000', 4617.95, 0], ['6000000', 0, 300], ['640', 0, 3073.55], ['641', 0, 1244.4],
    ]);
    const nombre = (cuenta: string) => deRegularizacion.find((a: { cuenta: string }) => a.cuenta === cuenta).nombreCuenta;
    expect([nombre('640'), nombre('641')]).toEqual([expect.stringMatching(/sueldos/i), expect.stringMatching(/indemnizaciones/i)]);
    expect([l.totales.debe, l.totales.haber, l.totales.diferencia]).toEqual([c.totales.debe, c.totales.haber, c.totales.diferencia]);
  });

  it.each(['cuenta=64', 'cuenta=640', 'cuenta=641', 'cuentaDesde=6400000&cuentaHasta=6409999', 'cuentaDesde=640&cuentaHasta=641', 'cuentaDesde=60000000&cuentaHasta=69999999'])(
    'un filtro que coge enteras la 640 o la 641 suma lo mismo que al contable (%s)',
    async (filtro) => {
      const p = `ejercicio=2026&${filtro}`;
      const [sc, sl] = await losDos(`${INF}/sumas-saldos?${p}`);
      expect(sc.totales.debe).toBeGreaterThan(0);
      expect(sl.totales).toEqual(sc.totales);
      const [mc, ml] = await losDos(`${INF}/mayor?${p}`);
      const debe = (m: { cuentas: Array<{ totalDebe: number }> }) => Math.round(m.cuentas.reduce((s, x) => s + x.totalDebe * 100, 0));
      expect(debe(ml)).toBe(debe(mc));
      expect([...sl.tabla.notas, ...ml.tabla.notas].join(' ')).not.toContain('solo una parte');
      if (filtro.startsWith('cuenta=')) {
        const [ac, al] = await losDos(`${INF}/apuntes?${p}`);
        expect(al.totales.debe).toBe(ac.totales.debe);
      }
    },
  );

  it.each([
    ['cuenta=6400001', '640'],
    ['cuenta=6410002', '641'],
    ['cuentaDesde=6400002&cuentaHasta=6409999', '640'],
    ['cuentaDesde=6400000&cuentaHasta=6410001', '641'],
  ])('con solo una parte de la cuenta no sale y se dice (%s)', async (filtro, grupo) => {
    for (const informe of ['sumas-saldos', 'mayor']) {
      const r = await ver('solo_lectura', `${INF}/${informe}?ejercicio=2026&${filtro}`);
      expect([informe, ((r.filas ?? r.cuentas) as Array<{ cuenta: string }>).filter((x) => x.cuenta.startsWith(grupo))]).toEqual([informe, []]);
      expect([informe, r.tabla.notas.join(' ')]).toEqual([informe, expect.stringContaining(`solo una parte de la cuenta ${grupo}`)]);
    }
    if (filtro.startsWith('cuenta=')) {
      const ruta = `${INF}/apuntes?ejercicio=2026&incluirCierre=1&${filtro}`;
      expect((await ver('solo_lectura', ruta)).totales.apuntes).toBe(0);
      expect((await ver('contable', ruta)).totales.apuntes).toBe(2);
      expect(await excel('solo_lectura', ruta)).toContain(`solo una parte de la cuenta ${grupo}`);
      expect(await excel('contable', ruta)).not.toContain('solo una parte');
    }
  });

  it('el resultado y el balance son los del contable', async () => {
    const [gc, gl] = await losDos(`${INF}/perdidas-ganancias?ejercicio=2026`);
    expect(gl.actual).toEqual(gc.actual);
    const [bc, bl] = await losDos(`${INF}/balance?ejercicio=2026`);
    expect(bl.balance).toEqual(bc.balance);
  });
});
