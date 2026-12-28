/**
 * D22 (R2-FUGA-3): el diario de una gestoría puede llevar una 642 por trabajador (6420001 «Seg.
 * Social Fulano»), dentro de la nómina o en un asiento propio (642 a 476). De ella se saca el sueldo.
 * A quien tiene Contabilidad en lectura y NO Nóminas (solo_lectura) le llega fundida en '642', y el
 * asiento propio va en el grupo de nóminas de su mes. Con la app real. Necesita MySQL. Datos inventados.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { randomBytes } from 'crypto';
import request from 'supertest';
import { app } from '../app';
import { prisma } from '../config/database';
import { authService } from '../services/auth.service';
import { guardarSaldosComparativo } from '../services/puestaEnMarcha/puestaEnMarcha.service';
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
const asiento = (fecha: string, descripcion: string, lineas: Linea[], origen = 'HISTORICO') =>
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
async function ver(perfil: Perfil, ruta: string) {
  const r = await request(app).get(`/companies/${E}${ruta}`).set('Authorization', `Bearer ${token[perfil]}`);
  expect([ruta, r.status]).toEqual([ruta, 200]);
  return r.body.data ?? r.body;
}

const INF = '/informes-contables';
/** Lo que señala a una persona: su subcuenta, su nombre o su importe (del mes o del año). */
const RASTRO = /642000[12]|Fulano|Mengana|(?<!\d)611[.,]11|(?<!\d)1[.]?222[.,]22|(?<!\d)455[.,]55|(?<!\d)911[.,]1/;

describeBd('D22: una 642 por trabajador, sin permiso de Nóminas', () => {
  beforeAll(async () => {
    E = (await prisma.company.create({ data: { name: `D22 642 ${SUFIJO}`, fsBaseUrl: '', fsApiKeyEnc: '', isActive: true }, select: { id: true } })).id;
    for (const [codigo, nombre] of [['642', 'Seguridad Social a cargo de la empresa'], ['6420001', 'Seg. Social Fulano Uno'], ['6420002', 'Seg. Social Mengana Dos'], ['4760000', 'Seguridad Social'], ['6000000', 'Compras']]) {
      await prisma.chartOfAccounts.create({ data: { companyId: E, codigo, nombre, grupo: Number(codigo[0]), nivel: codigo.length, naturaleza: 'PASIVO', tipoUso: 'BALANCE', esBasePGC: false } });
    }
    // Febrero: dentro de la nómina. Marzo: la Seguridad Social, en un asiento por persona.
    await asiento('2026-02-28', 'Nóminas febrero', [
      ['6400000', 3500, 0], ['6420001', 611.11, 0, 'Seg. Social Fulano Uno'], ['6420002', 455.55, 0, 'Seg. Social Mengana Dos'], ['4760000', 0, 1066.66], ['4650000', 0, 3500],
    ]);
    await asiento('2026-03-31', 'SS empresa Fulano Uno', [['6420001', 611.11, 0, 'Seg. Social Fulano Uno'], ['4760000', 0, 611.11]]);
    await asiento('2026-03-31', 'SS empresa Mengana Dos', [['6420002', 455.55, 0, 'Seg. Social Mengana Dos'], ['4760000', 0, 455.55]]);
    await asiento('2026-03-10', 'Compra de material', [['6000000', 300, 0], ['4000000', 0, 300]]);
    await asiento('2026-12-31', 'Regularización ejercicio 2026', [
      ['1290000', 5933.32, 0], ['6400000', 0, 3500], ['6420001', 0, 1222.22, 'Seg. Social Fulano Uno'], ['6420002', 0, 911.1, 'Seg. Social Mengana Dos'], ['6000000', 0, 300],
    ], 'HISTORICO_REGULARIZACION');
    await guardarSaldosComparativo(E, 2025, [{ codigo: '6420001', nombre: 'SS Fulano Uno', saldo: 611.11 }, { codigo: '6420002', nombre: 'SS Mengana Dos', saldo: 455.55 }] as never, 'todo' as never, 'Prueba');
    const hash = await hashPassword(CONTRASENA);
    for (const perfil of ['contable', 'solo_lectura'] as Perfil[]) {
      const email = `d22-642-${perfil}-${SUFIJO}@test.local`;
      await prisma.user.create({ data: { email, passwordHash: hash, memberships: { create: { companyId: E, role: perfil } } } });
      token[perfil] = (await authService.login({ email, password: CONTRASENA })).token;
    }
  });

  afterAll(async () => {
    const ids = (await prisma.user.findMany({ where: { email: { endsWith: `-${SUFIJO}@test.local` } }, select: { id: true } })).map((u) => u.id);
    await prisma.auditLog.deleteMany({ where: { OR: [{ userId: { in: ids } }, { companyId: E }] } });
    await prisma.user.deleteMany({ where: { id: { in: ids } } });
    await prisma.priorYearData.deleteMany({ where: { companyId: E } });
    await prisma.journalEntry.deleteMany({ where: { companyId: E } });
    await prisma.chartOfAccounts.deleteMany({ where: { companyId: E } });
    await prisma.company.deleteMany({ where: { id: E } });
  });

  it('ninguna pantalla enseña la subcuenta, el nombre ni el importe de una persona (y el contable los ve)', async () => {
    const conRastro: string[] = [];
    const sinControl: string[] = [];
    for (const ruta of [
      `${INF}/sumas-saldos?desde=2026-02-01&hasta=2026-02-28`,
      `${INF}/sumas-saldos?ejercicio=2026`,
      `${INF}/mayor?desde=2026-01-01&hasta=2026-03-31&cuenta=642`,
      `${INF}/diario?desde=2026-03-01&hasta=2026-03-31`,
      `${INF}/diario?ejercicio=2026&incluirCierre=1`,
      `${INF}/apuntes?ejercicio=2026&incluirCierre=1`,
      '/accounting/journal-entries?page=1&limit=50',
      '/accounting/closures/prior-years',
    ]) {
      if (RASTRO.test(JSON.stringify(await ver('solo_lectura', ruta)))) conRastro.push(ruta);
      if (!RASTRO.test(JSON.stringify(await ver('contable', ruta)))) sinControl.push(ruta);
    }
    expect([conRastro, sinControl]).toEqual([[], []]);
    for (const mes of ['02', '03']) {
      expect(JSON.stringify(await ver('solo_lectura', `/accounting/journal-entries/nominas-2026-${mes}-NOMINA-POSTED`))).not.toMatch(RASTRO);
    }
  });

  it('la 642 sale en una sola cuenta, con el nombre oficial y los mismos totales', async () => {
    for (const ruta of [`${INF}/sumas-saldos?ejercicio=2026`, `${INF}/sumas-saldos?ejercicio=2026&cuenta=642`, `${INF}/apuntes?ejercicio=2026&cuenta=642&incluirCierre=1`]) {
      const [c, l] = [await ver('contable', ruta), await ver('solo_lectura', ruta)];
      expect([ruta, l.totales.debe, l.totales.haber]).toEqual([ruta, c.totales.debe, c.totales.haber]);
    }
    const { filas } = await ver('solo_lectura', `${INF}/sumas-saldos?ejercicio=2026&cuenta=642`);
    expect(filas).toEqual([expect.objectContaining({ cuenta: '642', nombre: expect.stringMatching(/seguridad social/i), debe: 2133.32 })]);
    const [gc, gl] = [await ver('contable', `${INF}/perdidas-ganancias?ejercicio=2026`), await ver('solo_lectura', `${INF}/perdidas-ganancias?ejercicio=2026`)];
    expect(gl.actual).toEqual(gc.actual);
  });

  // El pago a la Seguridad Social que crea la app es un total de la empresa. Si el recibo (RLC) no coincide
  // al céntimo con lo previsto, la diferencia va a la 642: no por eso es un asiento de nómina.
  it('el pago de los seguros sociales con unos céntimos de diferencia sale suelto, con su fecha, y también su anulación', async () => {
    const pago = (fecha: string, descripcion: string, lineas: Linea[]) =>
      prisma.journalEntry.create({
        data: {
          companyId: E, fecha: new Date(`${fecha}T00:00:00.000Z`), numeroAsiento: `SS-${++n}`, descripcion, origen: 'SEG_SOCIAL', invoiceType: 'SEG_SOCIAL', invoiceId: '2026-03-NORMAL', estado: 'POSTED',
          lineas: { create: lineas.map(([accountCode, debe, haber]) => ({ accountCode, debe, haber, accountName: accountCode, companyId: E })) },
        },
      });
    const { id } = await pago('2026-04-20', 'Seguros sociales 03/2026', [['4760000', 1066.66, 0], ['6420000', 0.37, 0], ['5720000', 0, 1067.03]]);
    await pago('2026-05-10', 'Anulación Seguros sociales 03/2026', [['5720000', 1067.03, 0], ['6420000', 0, 0.37], ['4760000', 0, 1066.66]]);
    for (const [desde, hasta] of [['2026-04-01', '2026-04-25'], ['2026-04-01', '2026-04-30'], ['2026-05-01', '2026-05-15']]) {
      for (const ruta of [`${INF}/mayor?cuenta=572&desde=${desde}&hasta=${hasta}`, `${INF}/sumas-saldos?cuenta=572&desde=${desde}&hasta=${hasta}`, `${INF}/apuntes?cuenta=572&desde=${desde}&hasta=${hasta}`]) {
        const [c, l] = [await ver('contable', ruta), await ver('solo_lectura', ruta)];
        const nucleo = (r: { cuentas?: unknown; filas?: unknown; apuntes?: unknown }) => r.cuentas ?? r.apuntes ?? r.filas;
        expect([ruta, nucleo(l)]).toEqual([ruta, nucleo(c)]);
      }
    }
    const [lc, ll] = [await ver('contable', '/accounting/journal-entries?page=1&limit=50&origen=SEG_SOCIAL'), await ver('solo_lectura', '/accounting/journal-entries?page=1&limit=50&origen=SEG_SOCIAL')];
    expect([lc.total, ll.total]).toEqual([2, 2]);
    await ver('solo_lectura', `/accounting/journal-entries/${id}`);
    // Y la 642 sigue en una sola cuenta también aquí.
    expect(JSON.stringify(await ver('solo_lectura', `${INF}/diario?desde=2026-04-01&hasta=2026-04-25`))).not.toMatch(/6420000/);
  });
});
