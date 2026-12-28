/**
 * D22 con la app real (token, permisos de la BD): listado y detalle de asientos (Motor contable)
 * para quien tiene Contabilidad en lectura y NO Nóminas (solo_lectura), al lado de lo que ve el
 * contable. Necesita MySQL. Datos inventados.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { randomBytes } from 'crypto';
import request from 'supertest';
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
const ids: Record<string, string> = {};

type Linea = [cuenta: string, debe: number, haber: number, nombre?: string];
let n = 0;
async function asiento(clave: string, fecha: string, descripcion: string, lineas: Linea[], extra: { origen?: string; invoiceType?: string; invoiceId?: string; estado?: string; numero?: string } = {}) {
  const a = await prisma.journalEntry.create({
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
  ids[clave] = a.id;
}
const nomina = (clave: string, fecha: string, sub: string, bruto: number, extra = {}) =>
  asiento(clave, fecha, `Nómina ${fecha.slice(5, 7)}/${fecha.slice(0, 4)} - trabajador ${sub}`, [['640000', bruto, 0], [sub, 0, bruto, `Remuneraciones pendientes - trabajador ${sub}`]], {
    origen: 'NOMINA',
    invoiceType: 'NOMINA',
    invoiceId: `nom-${++n}`,
    numero: `NOM-${n}`,
    ...extra,
  });

interface Item {
  id: string;
  numeroAsiento: string;
  descripcion: string;
  estado: string;
  fecha: string;
  numeroOrden: number | null;
  lineas: Array<{ id?: string; accountCode?: string; accountName?: string; debe: number; haber: number }>;
}
const pedir = (perfil: Perfil, ruta: string) => request(app).get(`/companies/${E}/accounting/journal-entries${ruta}`).set('Authorization', `Bearer ${token[perfil]}`);
async function ver<T>(perfil: Perfil, ruta: string): Promise<T> {
  const r = await pedir(perfil, ruta);
  expect([ruta, r.status]).toEqual([ruta, 200]);
  return r.body as T;
}
const idsDe = (items: Item[]) => items.map((a) => a.id);
const GRUPOS = ['nominas-2026-03-NOMINA-DRAFT', 'nominas-2026-04-NOMINA_PAGO-POSTED', 'nominas-2026-03-NOMINA-POSTED'];

/** Nada de una persona: ni su subcuenta, ni su número, ni su nombre, ni un importe suyo. */
const RASTROS = [/46[05]0\d/, /trabajador 465/i, /NOM-\d/, /Fulano/, /(?<!\d)1873[.,]45/, /(?<!\d)987[.,]65/, /(?<!\d)321[.,]09/];
const rastrosEn = (x: unknown) => RASTROS.filter((r) => r.test(JSON.stringify(x))).map(String);
const suma = (items: Item[], lado: 'debe' | 'haber') => items.reduce((s, a) => s + a.lineas.reduce((t, l) => t + Math.round(Number(l[lado]) * 100), 0), 0);

describeBd('D22: listado y detalle de asientos sin permiso de Nóminas', () => {
  beforeAll(async () => {
    E = (await prisma.company.create({ data: { name: `D22A ${SUFIJO}`, fsBaseUrl: '', fsApiKeyEnc: '', isActive: true }, select: { id: true } })).id;
    await asiento('apertura', '2026-01-01', 'Apertura ejercicio 2026', [['5720001', 9000, 0], ['4650001', 0, 1000, 'Fulano de Tal'], ['4650002', 0, 321.09, 'Fulano de Cual'], ['100000', 0, 7678.91]], { origen: 'APERTURA' });
    await asiento('compra', '2026-03-10', 'Compra de material', [['600000', 300, 0], ['4000001', 0, 300]]);
    await asiento('venta', '2026-05-10', 'Venta', [['4300001', 500, 0], ['700000', 0, 500]]);
    await asiento('ventaBorrador', '2026-05-11', 'Venta en borrador', [['4300001', 50, 0], ['700000', 0, 50]], { estado: 'DRAFT' });
    await nomina('finiquito', '2026-03-14', '4650004', 987.65);
    await nomina('nomina1', '2026-03-31', '4650001', 2000);
    await nomina('nomina2', '2026-03-31', '4650002', 1873.45);
    await nomina('nominaBorrador', '2026-03-31', '4650003', 1200.1, { estado: 'DRAFT' });
    await asiento('pago', '2026-04-05', 'Pago nóminas 03/2026', [['4650001', 2000, 0], ['4650002', 1000, 0], ['5720001', 0, 3000]], { origen: 'NOMINA_PAGO', invoiceType: 'NOMINA_PAGO', invoiceId: '2026-03' });
    // A mano y del banco: también son de nómina, aunque no lleven el tipo.
    await asiento('transferencia', '2026-04-20', 'Transferencia Fulano de Tal', [['4650004', 987.65, 0, 'Fulano de Tal'], ['5720001', 0, 987.65]], { origen: 'TESORERIA' });

    const hash = await hashPassword(CONTRASENA);
    for (const perfil of ['contable', 'solo_lectura'] as Perfil[]) {
      const email = `d22a-${perfil}-${SUFIJO}@test.local`;
      await prisma.user.create({ data: { email, passwordHash: hash, memberships: { create: { companyId: E, role: perfil } } } });
      token[perfil] = (await authService.login({ email, password: CONTRASENA })).token;
    }
  });

  afterAll(async () => {
    const usuarios = (await prisma.user.findMany({ where: { email: { endsWith: `-${SUFIJO}@test.local` } }, select: { id: true } })).map((u) => u.id);
    await prisma.auditLog.deleteMany({ where: { OR: [{ userId: { in: usuarios } }, { companyId: E }] } });
    await prisma.user.deleteMany({ where: { id: { in: usuarios } } });
    await prisma.journalEntry.deleteMany({ where: { companyId: E } });
    await prisma.company.deleteMany({ where: { id: E } });
  });

  it('el listado paginado: los que no son de nómina y, al final, un asiento por mes, tipo y estado', async () => {
    const r = await ver<{ items: Item[]; total: number }>('solo_lectura', '?page=1&limit=50');
    expect(idsDe(r.items)).toEqual([ids.ventaBorrador, ids.venta, ids.compra, ids.apertura, ...GRUPOS]);
    expect(r.total).toBe(7);
    expect(rastrosEn(r)).toEqual([]);
    expect(r.items.at(-1)).toMatchObject({ numeroAsiento: 'NOMINAS-2026-03', descripcion: 'Nóminas 03/2026 (agrupadas)', estado: 'POSTED', fecha: '2026-03-31T00:00:00.000Z', numeroOrden: null });
    // Como en la pantalla de siempre: en el listado, cada línea lleva solo Debe y Haber.
    for (const a of r.items) for (const l of a.lineas) expect(Object.keys(l).sort()).toEqual(['debe', 'haber']);
    const c = await ver<{ items: Item[]; total: number }>('contable', '?page=1&limit=50');
    expect(c.total).toBe(10);
    expect(rastrosEn(c).length).toBeGreaterThan(0);
    expect([suma(r.items, 'debe'), suma(r.items, 'haber')]).toEqual([suma(c.items, 'debe'), suma(c.items, 'haber')]);
  });

  it.each([1, 2, 3, 4, 5])('las páginas de %i no se solapan ni dejan huecos', async (limit) => {
    const vistos: string[] = [];
    for (let page = 1; page <= Math.ceil(7 / limit) + 1; page++) {
      const r = await ver<{ items: Item[]; total: number }>('solo_lectura', `?page=${page}&limit=${limit}`);
      expect(r.total).toBe(7);
      vistos.push(...idsDe(r.items));
    }
    expect(vistos).toEqual([ids.ventaBorrador, ids.venta, ids.compra, ids.apertura, ...GRUPOS]);
  });

  it('el listado sin paginar: por fecha, con las 465 fundidas también en la apertura', async () => {
    const r = await ver<Item[]>('solo_lectura', '');
    expect(r.map((a) => a.fecha)).toEqual([...r.map((a) => a.fecha)].sort().reverse());
    expect(idsDe(r).sort()).toEqual([ids.ventaBorrador, ids.venta, ids.compra, ids.apertura, ...GRUPOS].sort());
    expect(rastrosEn(r)).toEqual([]);
    expect(r.find((a) => a.id === ids.apertura)!.lineas.map((l) => [l.accountCode, l.debe, l.haber])).toEqual(expect.arrayContaining([['465', 0, 1321.09]]));
    expect(await ver<Item[]>('contable', '')).toHaveLength(10);
  });

  it('los filtros valen para los grupos y no aíslan una nómina', async () => {
    const lista = async (q: string) => idsDe((await ver<{ items: Item[] }>('solo_lectura', `?page=1&limit=50&${q}`)).items);
    expect(await lista('estado=DRAFT,PENDING_REVIEW')).toEqual([ids.ventaBorrador, 'nominas-2026-03-NOMINA-DRAFT']);
    expect(await lista('origen=NOMINA&estado=POSTED')).toEqual(['nominas-2026-03-NOMINA-POSTED']);
    // La transferencia suelta va dentro de «Pago de nóminas»: por su origen no se puede sacar sola.
    expect(await lista('origen=TESORERIA')).toEqual([]);
    // Un mes cortado no sale; y desde el 14 o desde el 15, el mes es el mismo.
    expect(await lista('desde=2026-03-01&hasta=2026-03-30')).toEqual([ids.compra]);
    const marzo = async (desde: string) => {
      const r = await ver<{ items: Item[] }>('solo_lectura', `?page=1&limit=50&estado=POSTED&desde=${desde}&hasta=2026-03-31`);
      return r.items.filter((a) => a.id.startsWith('nominas-')).map((a) => a.lineas.map((l) => l.debe));
    };
    expect(await marzo('2026-03-14')).toEqual([[4861.1, 0]]);
    expect(await marzo('2026-03-15')).toEqual(await marzo('2026-03-14'));
  });

  it('el detalle de una nómina responde como si no existiera; el contable la ve', async () => {
    const texto = (id: string, body: unknown) => JSON.stringify(body).split(id).join('ID');
    const inventado = await pedir('solo_lectura', '/no-existe');
    expect(inventado.status).toBe(404);
    for (const clave of ['nomina1', 'nominaBorrador', 'pago', 'transferencia']) {
      const r = await pedir('solo_lectura', `/${ids[clave]}`);
      expect([clave, r.status, texto(ids[clave], r.body)]).toEqual([clave, 404, texto('no-existe', inventado.body)]);
      expect((await pedir('contable', `/${ids[clave]}`)).status).toBe(200);
    }
  });

  it('el detalle de un asiento agrupado: líneas por cuenta y nada que tocar', async () => {
    const d = await ver<Record<string, unknown> & { asiento: Item; lineas: Item['lineas'] }>('solo_lectura', '/nominas-2026-03-NOMINA-POSTED');
    expect(d.asiento).toMatchObject({ id: 'nominas-2026-03-NOMINA-POSTED', descripcion: 'Nóminas 03/2026 (agrupadas)', estado: 'POSTED' });
    expect(d.lineas.map((l) => [l.accountCode, l.debe, l.haber])).toEqual([['640', 4861.1, 0], ['465', 0, 4861.1]]);
    expect(new Set(d.lineas.map((l) => l.id)).size).toBe(2);
    expect(d).toMatchObject({ factura: null, validaciones: { cuadrado: true, errores: [] }, esManual: false, permitidoAprobar: false, permitidoAjustar: false, permitidoEditar: false, permitidoAnular: false });
    expect(rastrosEn(d)).toEqual([]);
    for (const id of GRUPOS) await ver('solo_lectura', `/${id}`);
    // Un mes sin nóminas, un id sin estado o el del contable: no existe.
    expect((await pedir('solo_lectura', '/nominas-2026-02-NOMINA-POSTED')).status).toBe(404);
    expect((await pedir('solo_lectura', '/nominas-2026-03-NOMINA')).status).toBe(404);
    expect((await pedir('contable', '/nominas-2026-03-NOMINA-POSTED')).status).toBe(404);
  });

  it('el detalle de la apertura funde las 465; el resto de asientos no cambia', async () => {
    const d = await ver<{ asiento: Item; lineas: Item['lineas'] }>('solo_lectura', `/${ids.apertura}`);
    expect(rastrosEn(d)).toEqual([]);
    expect(d.lineas).toHaveLength(3);
    expect(d.lineas.find((l) => l.accountCode === '465')).toMatchObject({ debe: 0, haber: 1321.09 });
    expect(await ver('solo_lectura', `/${ids.compra}`)).toEqual(await ver('contable', `/${ids.compra}`));
  });

  it('una nómina anulada para corregirla no sale: su grupo sería el importe de esa persona', async () => {
    await nomina('anulada', '2026-03-31', '4650002', 1873.45, { estado: 'REVERSED' });
    try {
      const id = 'nominas-2026-03-NOMINA-REVERSED';
      const todo = await ver<{ items: Item[]; total: number }>('solo_lectura', '?page=1&limit=50');
      expect([todo.total, idsDe(todo.items).includes(id)]).toEqual([7, false]);
      expect(idsDe(await ver<Item[]>('solo_lectura', ''))).not.toContain(id);
      expect(await ver('solo_lectura', '?page=1&limit=50&estado=REVERSED')).toMatchObject({ items: [], total: 0 });
      expect((await pedir('solo_lectura', `/${id}`)).status).toBe(404);
      expect((await ver<{ total: number }>('contable', '?page=1&limit=50&estado=REVERSED')).total).toBe(1);
    } finally {
      await prisma.journalEntry.delete({ where: { id: ids.anulada } });
    }
  });

  // FUS-2: la base no lo reconocía como cierre, lo daba por nómina y desaparecía de los dos sitios.
  it.each([' Cierre ejercicio 2026', ' CIERRE EJERCICIO 2026'])('el cierre con una 465 sale en el listado aunque su concepto empiece por un espacio («%s»)', async (concepto) => {
    await asiento('cierre', '2026-12-31', concepto, [['4650001', 1500, 0, 'Fulano de Tal'], ['5720001', 0, 1500]], { origen: 'IMPORTACION' });
    try {
      const q = '?page=1&limit=50&desde=2026-12-01&hasta=2026-12-31';
      for (const perfil of ['contable', 'solo_lectura'] as Perfil[]) {
        const r = await ver<{ items: Item[]; total: number }>(perfil, q);
        expect([perfil, r.total, idsDe(r.items)]).toEqual([perfil, 1, [ids.cierre]]);
      }
      const d = await ver<{ lineas: Item['lineas'] }>('solo_lectura', `/${ids.cierre}`);
      expect(d.lineas.map((l) => l.accountCode).sort()).toEqual(['465', '5720001']);
      expect(rastrosEn(await ver('solo_lectura', q))).toEqual([]);
    } finally {
      await prisma.journalEntry.delete({ where: { id: ids.cierre } });
    }
  });

  it('con una apertura a mitad de mes, los informes y el listado llevan a los mismos asientos', async () => {
    await nomina('junio1', '2026-06-10', '4650001', 700);
    await asiento('aperturaJunio', '2026-06-15', 'Apertura ejercicio 2026', [['5720001', 700, 0], ['4650001', 0, 700]], { origen: 'APERTURA' });
    await nomina('junio2', '2026-06-30', '4650002', 800);
    try {
      const r = await ver<{ items: Item[] }>('solo_lectura', '?page=1&limit=50&desde=2026-06-01&hasta=2026-06-30');
      const grupos = r.items.filter((a) => a.id.startsWith('nominas-'));
      expect(idsDe(grupos)).toEqual(['nominas-2026-06-NOMINA-POSTED', 'nominas-2026-06-NOMINA-POSTED-hasta-2026-06-14']);
      for (const g of grupos) {
        const d = await ver<{ lineas: Item['lineas'] }>('solo_lectura', `/${g.id}`);
        expect(d.lineas.map((l) => [l.debe, l.haber])).toEqual(g.lineas.map((l) => [l.debe, l.haber]));
      }
      expect(grupos.map((g) => suma([g], 'debe'))).toEqual([80000, 70000]);
      const diario = await request(app).get(`/companies/${E}/informes-contables/diario?desde=2026-06-01&hasta=2026-06-30`).set('Authorization', `Bearer ${token.solo_lectura}`);
      const enlazados = (diario.body.data.asientos as Array<{ id: string }>).map((a) => a.id).filter((id) => id.startsWith('nominas-'));
      expect(enlazados.length).toBeGreaterThan(0);
      for (const id of enlazados) expect(idsDe(grupos)).toContain(id);
    } finally {
      await prisma.journalEntry.deleteMany({ where: { id: { in: [ids.junio1, ids.aperturaJunio, ids.junio2] } } });
    }
  });
});
