/**
 * Bloque 7, tanda E, E2: cuentas anuales y Registro Mercantil con la app REAL (token,
 * sesion leida de la base, empresa del recurso y authorize). Necesita MySQL.
 *
 * Crea dos sociedades con sufijo aleatorio, un ejercicio 2025 con cuatro asientos y sus
 * usuarios; al terminar lo borra todo (tambien los PDF que deja en storage/). No depende
 * de ninguna copia de datos.
 *
 * Recorre: borrador con el ejercicio abierto, cierre por la API, borrador solo por la
 * memoria, forzar «lista» (quien puede y que queda en AuditLog), balance y PyG contra el
 * mayor, XBRL, versiones al regenerar y empresas cruzadas.
 *
 * Los cuatro fallos reales de la tanda E (B7-E1-02/E2-F1, F2, F3 y F4) estan arreglados:
 * sus tests eran `it.failing` y ahora son tests normales.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { randomBytes } from 'crypto';
import { promises as fsp } from 'fs';
import request from 'supertest';
import { XMLParser, XMLValidator } from 'fast-xml-parser';
import { app } from '../app';
import { prisma } from '../config/database';
import { authService, huellaContrasena } from '../services/auth.service';
import { hashPassword } from '../utils/password';
import { hoyEspana } from '../utils/fechas';
import { validarNifEspanol } from '../utils/nif';
import { borrarEmpresas } from './b7-c1-limpieza';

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
const NIF_A = 'A58818501';
const NIF_B = 'B12345674';
const EJ = 2025;
/** D36: por qué se da por buena la memoria incompleta al marcarla como lista. */
const MOTIVO_FORZAR = 'Sociedad sin participaciones propias: ese dato no aplica.';
/** Un ejercicio que siempre acaba en el futuro (para la fecha de presentacion). */
const EJ_FUTURO = new Date().getUTCFullYear() + 1;

type Rol = 'admin' | 'contable' | 'ventas' | 'solo_lectura';
const tokens: Record<string, string> = {};
const usuarios: Record<string, string> = {};
let A = '';
let B = '';
let fyA = '';
let fyB = '';
let fyFuturo = '';

const como = (quien: string) => ({
  get: (ruta: string) => request(app).get(ruta).set('Authorization', `Bearer ${tokens[quien]}`),
  post: (ruta: string, body: object = {}) => request(app).post(ruta).set('Authorization', `Bearer ${tokens[quien]}`).send(body),
  put: (ruta: string, body: object = {}) => request(app).put(ruta).set('Authorization', `Bearer ${tokens[quien]}`).send(body),
  delete: (ruta: string) => request(app).delete(ruta).set('Authorization', `Bearer ${tokens[quien]}`),
});

async function usuario(nombre: string, companyId: string, role: Rol) {
  const u = await prisma.user.create({
    data: { email: `${nombre}-${SUFIJO}@test.local`, passwordHash: await hashPassword(CONTRASENA), memberships: { create: { companyId, role } } },
    select: { id: true, email: true, passwordHash: true },
  });
  usuarios[nombre] = u.id;
  tokens[nombre] = authService.generateToken({ userId: u.id, email: u.email, roles: [], companies: [], esAdminGlobal: false, huellaContrasena: huellaContrasena(u.passwordHash) });
}

let n = 0;
async function asiento(companyId: string, fecha: string, lineas: Array<[string, number, number]>, origen = 'AJUSTE_MANUAL') {
  n += 1;
  await prisma.journalEntry.create({
    data: {
      companyId,
      fecha: new Date(`${fecha}T00:00:00Z`),
      numeroAsiento: `E2-${SUFIJO}-${n}`,
      descripcion: `Asiento de prueba ${n}`,
      origen,
      estado: 'POSTED',
      lineas: { create: lineas.map(([accountCode, debe, haber]) => ({ companyId, accountCode, accountName: `Cuenta ${accountCode}`, debe, haber })) },
    },
  });
}

/** Saldo deudor (debe - haber) de las cuentas que empiezan asi, en asientos POSTED del ejercicio sin regularizacion ni cierre. */
async function saldoMayor(companyId: string, prefijo: string): Promise<number> {
  const f = await prisma.$queryRaw<Array<{ s: unknown }>>`
    SELECT COALESCE(SUM(l.debe) - SUM(l.haber), 0) AS s
    FROM JournalEntryLine l JOIN JournalEntry e ON e.id = l.entryId
    WHERE e.companyId = ${companyId} AND e.estado = 'POSTED' AND e.origen NOT IN ('REGULARIZACION','CIERRE')
      AND e.fecha >= ${`${EJ}-01-01`} AND e.fecha < ${`${EJ + 1}-01-01`} AND l.accountCode LIKE ${`${prefijo}%`}`;
  return Math.round(Number(f[0].s) * 100) / 100;
}

type Partida = { codigo?: string; importe: number };
type Estados = {
  balance: { activoNoCorriente: Partida[]; activoCorriente: Partida[]; patrimonioNeto: Partida[]; pasivoNoCorriente: Partida[]; pasivoCorriente: Partida[]; totalActivo: number; totalPatrimonioNetoYPasivo: number; descuadre?: number };
  pyg: { resultadoEjercicio: number; importeNetoCifraNegocios: number };
};
type Datos = { estados: Estados; bloqueos: string[]; bloqueosNoForzables: string[]; xbrl: string | null; forzadaLista?: { userId: string; fecha: string; bloqueos: string[] } };
const fila = (id: string) => prisma.annualAccounts.findUniqueOrThrow({ where: { id } });
const datosDe = async (id: string) => (await fila(id)).dataJson as unknown as Datos;
const generar = (quien: string, fy: string) => como(quien).post(`/fiscal-years/${fy}/annual-accounts/generate`, { modelo: 'PYME' });

const v: Record<string, string> = {};
const guardado: Record<string, { status: number; body: any }> = {};

describeBd('cuentas anuales con la app real (bloque 7, tanda E, E2)', () => {
  beforeAll(async () => {
    expect(validarNifEspanol(NIF_A).valido && validarNifEspanol(NIF_B).valido).toBe(true);
    A = (await prisma.company.create({ data: { name: `E2 Sociedad A ${SUFIJO}`, fsBaseUrl: '', fsApiKeyEnc: '', isActive: true }, select: { id: true } })).id;
    B = (await prisma.company.create({ data: { name: `E2 Sociedad B ${SUFIJO}`, fsBaseUrl: '', fsApiKeyEnc: '', isActive: true }, select: { id: true } })).id;
    await prisma.legalConfig.create({ data: { companyId: A, pais: 'ES', tipoSociedad: 'SL', denominacion: `E2 Sociedad A ${SUFIJO} SL`, nif: NIF_A } as never });
    await prisma.legalConfig.create({ data: { companyId: B, pais: 'ES', tipoSociedad: 'SL', denominacion: `E2 Sociedad B ${SUFIJO} SL`, nif: NIF_B } as never });
    fyA = (await prisma.fiscalYear.create({ data: { companyId: A, label: String(EJ), fechaInicio: `${EJ}-01-01`, fechaFin: `${EJ}-12-31`, estado: 'OPEN' } })).id;
    fyB = (await prisma.fiscalYear.create({ data: { companyId: B, label: String(EJ), fechaInicio: `${EJ}-01-01`, fechaFin: `${EJ}-12-31`, estado: 'OPEN' } })).id;
    fyFuturo = (await prisma.fiscalYear.create({ data: { companyId: B, label: String(EJ_FUTURO), fechaInicio: `${EJ_FUTURO}-01-01`, fechaFin: `${EJ_FUTURO}-12-31`, estado: 'OPEN' } })).id;

    // Sociedad A, 2025: capital 3.000; venta 1.000 + IVA; gasto 200; cobro de 605. Resultado 800.
    await asiento(A, `${EJ}-01-10`, [['572', 3000, 0], ['100', 0, 3000]]);
    await asiento(A, `${EJ}-03-15`, [['430', 1210, 0], ['700', 0, 1000], ['477', 0, 210]]);
    await asiento(A, `${EJ}-05-20`, [['628', 200, 0], ['410', 0, 200]]);
    await asiento(A, `${EJ}-06-01`, [['572', 605, 0], ['430', 0, 605]]);
    // Sociedad B: otras cifras, para ver que no se cuelan en las de A.
    await asiento(B, `${EJ}-02-01`, [['572', 7777, 0], ['100', 0, 7777]]);

    await usuario('admin', A, 'admin');
    await usuario('contable', A, 'contable');
    await usuario('ventas', A, 'ventas');
    await usuario('lectura', A, 'solo_lectura');
    await usuario('adminB', B, 'admin');
  }, 60_000);

  afterAll(async () => {
    const ids = Object.values(usuarios);
    await prisma.auditLog.deleteMany({ where: { OR: [{ userId: { in: ids } }, { companyId: { in: [A, B].filter(Boolean) } }] } });
    await prisma.user.deleteMany({ where: { id: { in: ids } } });
    await borrarEmpresas([A, B].filter(Boolean));
    for (const id of [A, B].filter(Boolean)) await fsp.rm(`storage/registro-mercantil/${id}`, { recursive: true, force: true });
  }, 60_000);

  describe('a) y b) borrador y paso a «lista»', () => {
    it('quien no tiene Contabilidad no genera ni lista; el de solo lectura lista pero no genera', async () => {
      expect((await generar('ventas', fyA)).status).toBe(403);
      expect((await generar('lectura', fyA)).status).toBe(403);
      expect((await como('ventas').get(`/fiscal-years/${fyA}/annual-accounts`)).status).toBe(403);
      expect((await como('lectura').get(`/fiscal-years/${fyA}/annual-accounts`)).status).toBe(200);
      expect(await prisma.annualAccounts.count({ where: { fiscalYearId: fyA } })).toBe(0);
    });

    it('con el ejercicio abierto sale en borrador, y eso no lo fuerza ni el administrador', async () => {
      const r = await generar('contable', fyA);
      expect(r.status).toBe(201);
      expect(r.body.data.status).toBe('DRAFT');
      expect(r.body.data.bloqueos[0]).toBe(`El ejercicio ${EJ} está abierto: cierra el ejercicio y genera una versión nueva para presentarla.`);
      v.abierto = r.body.data.accountId;
      expect((await datosDe(v.abierto)).bloqueosNoForzables).toHaveLength(1);

      const f = await como('admin').post(`/annual-accounts/${v.abierto}/forzar-lista`, { confirmo: true });
      expect(f.status).toBe(409);
      expect(f.body.message).toMatch(/no está cerrado/);
      // Un borrador no se anota como presentado.
      expect((await como('contable').post(`/annual-accounts/${v.abierto}/filing`, {})).status).toBe(400);
      expect((await fila(v.abierto)).status).toBe('DRAFT');
    });

    it('el ejercicio lo cierra el administrador de la empresa por Cierre y traspaso de saldos', async () => {
      expect((await como('contable').post(`/companies/${A}/periodos/cierre?ejercicio=${EJ}`)).status).toBe(403);
      // La ruta antigua del Registro Mercantil ya no cierra.
      expect((await como('admin').post(`/fiscal-years/${fyA}/close`)).status).toBe(409);
      // D10: este ejercicio lleva avisos (IVA en la 477, Impuesto sobre Sociedades): se cierra confirmándolos.
      const avisosConfirmados = (await como('admin').get(`/companies/${A}/periodos/cierre?ejercicio=${EJ}`)).body.data.avisosAConfirmar;
      const c = await como('admin').post(`/companies/${A}/periodos/cierre?ejercicio=${EJ}`, { confirmoAvisos: true, avisosConfirmados });
      expect(c.status).toBe(200);
      expect(c.body.data.resultadoEjercicio).toBe(800);
    });

    it('cerrado, el borrador es solo por la memoria incompleta', async () => {
      const r = await generar('contable', fyA);
      expect(r.status).toBe(201);
      expect(r.body.data).toMatchObject({ version: 2, status: 'DRAFT' });
      expect(r.body.data.bloqueos).toHaveLength(1);
      expect(r.body.data.bloqueos[0]).toMatch(/^La memoria tiene \d+ dato\(s\) pendiente\(s\)/);
      v.memoria = r.body.data.accountId;
      expect((await datosDe(v.memoria)).bloqueosNoForzables).toEqual([]);
    });
  });

  describe('d) balance y PyG contra el libro mayor', () => {
    it('activo = patrimonio neto + pasivo, y el resultado es el de la 129', async () => {
      const e = (await datosDe(v.memoria)).estados;
      const suma = (l: Partida[]) => Math.round(l.reduce((t, p) => t + p.importe, 0) * 100) / 100;
      const pnYPasivo = Math.round((suma(e.balance.patrimonioNeto) + suma(e.balance.pasivoNoCorriente) + suma(e.balance.pasivoCorriente)) * 100) / 100;
      expect(e.balance.totalActivo).toBe(4210);
      expect(pnYPasivo).toBe(e.balance.totalActivo);
      expect(e.balance.totalPatrimonioNetoYPasivo).toBe(e.balance.totalActivo);
      expect(e.balance.descuadre).toBe(0);

      const reg = await prisma.$queryRaw<Array<{ s: unknown }>>`
        SELECT SUM(l.haber) - SUM(l.debe) AS s FROM JournalEntryLine l JOIN JournalEntry e ON e.id = l.entryId
        WHERE e.companyId = ${A} AND e.estado = 'POSTED' AND e.origen = 'REGULARIZACION' AND l.accountCode LIKE '129%'`;
      expect(Number(reg[0].s)).toBe(800);
      expect(e.pyg.resultadoEjercicio).toBe(800);
      expect(e.balance.patrimonioNeto.find((p) => p.codigo === 'A1.VII')?.importe).toBe(800);
    });

    it('las partidas coinciden con los saldos del mayor (asientos contabilizados)', async () => {
      const e = (await datosDe(v.memoria)).estados;
      const p = (c: string) => [...e.balance.activoCorriente, ...e.balance.patrimonioNeto, ...e.balance.pasivoCorriente].find((x) => x.codigo === c)?.importe;
      expect(p('B.VII')).toBe(await saldoMayor(A, '57'));
      expect(p('B.III.1')).toBe(await saldoMayor(A, '43'));
      expect(p('A1.I')).toBe(-(await saldoMayor(A, '10')));
      expect(p('D.IV.2')).toBe(-((await saldoMayor(A, '41')) + (await saldoMayor(A, '47'))));
      expect(e.pyg.importeNetoCifraNegocios).toBe(-(await saldoMayor(A, '70')));
      expect(e.pyg.resultadoEjercicio).toBe(-((await saldoMayor(A, '6')) + (await saldoMayor(A, '7'))));
      // Nada de la otra sociedad.
      expect(e.balance.totalActivo).not.toBe(7777);
    });
  });

  describe('e) XBRL de un borrador (D11)', () => {
    it('de un borrador no se descarga: 409 con su mensaje y sin rastro de descarga; el PDF sí', async () => {
      expect((await fila(v.memoria)).status).toBe('DRAFT');
      expect((await datosDe(v.memoria)).xbrl).toEqual(expect.stringContaining('<xbrli:xbrl'));
      for (const quien of ['lectura', 'contable', 'admin']) {
        const r = await como(quien).get(`/annual-accounts/${v.memoria}/xbrl`);
        expect(r.status).toBe(409);
        expect(r.body.message).toBe('Estas cuentas están en borrador: el fichero XBRL se descarga cuando estén listas para presentar.');
        expect(r.text).not.toContain('xbrli');
      }
      expect(await prisma.auditLog.count({ where: { companyId: A, action: 'DOWNLOAD_ANNUAL_ACCOUNTS_XBRL' } })).toBe(0);
      expect((await como('lectura').get(`/annual-accounts/${v.memoria}/download`)).status).toBe(200);
    });

    it('G5-R3: el listado de versiones tampoco devuelve el XML del borrador, solo si lo tiene', async () => {
      for (const quien of ['lectura', 'contable', 'admin']) {
        const r = await como(quien).get(`/fiscal-years/${fyA}/annual-accounts`);
        expect(r.status).toBe(200);
        const c = (r.body.data as Array<{ id: string; status: string; dataJson: Record<string, unknown> }>).find((x) => x.id === v.memoria)!;
        expect(c.status).toBe('DRAFT');
        expect(r.text).not.toContain('xbrli:xbrl');
        expect(c.dataJson).toMatchObject({ xbrl: null, tieneXbrl: true });
        // Lo demás de la versión sigue saliendo: la pantalla enseña los bloqueos.
        expect(c.dataJson.bloqueos).toEqual((await datosDe(v.memoria)).bloqueos);
      }
      // Lo guardado no cambia.
      expect((await datosDe(v.memoria)).xbrl).toEqual(expect.stringContaining('<xbrli:xbrl'));
    });
  });

  describe('c) forzar «lista» con la memoria incompleta', () => {
    it('contable, ventas y solo lectura reciben 403; el administrador de otra empresa, 404', async () => {
      for (const q of ['contable', 'ventas', 'lectura']) {
        expect((await como(q).post(`/annual-accounts/${v.memoria}/forzar-lista`, { confirmo: true })).status).toBe(403);
      }
      expect((await como('adminB').post(`/annual-accounts/${v.memoria}/forzar-lista`, { confirmo: true })).status).toBe(404);
      expect((await fila(v.memoria)).status).toBe('DRAFT');
      expect(await prisma.auditLog.count({ where: { companyId: A, action: 'FORCE_READY_ANNUAL_ACCOUNTS' } })).toBe(0);
    });

    it('sin la confirmación explícita (confirmo: true) no pasa: 400', async () => {
      for (const body of [{}, { confirmo: 'true' }, { confirmo: 1 }, { motivo: 'La reviso yo' }]) {
        const r = await como('admin').post(`/annual-accounts/${v.memoria}/forzar-lista`, body);
        expect(r.status).toBe(400);
        expect(r.body.details).toEqual({ campo: 'confirmo' });
      }
      expect((await fila(v.memoria)).status).toBe('DRAFT');
    });

    it('el administrador de la empresa la marca como lista y AuditLog guarda quién, cuándo y qué asumió', async () => {
      const antes = Date.now() - 1000;
      const hashBorrador = (await fila(v.memoria)).hash;
      // D36: con la memoria incompleta, sin motivo no pasa (400 en el campo motivo) y no queda nada anotado.
      const sinMotivo = await como('admin').post(`/annual-accounts/${v.memoria}/forzar-lista`, { confirmo: true });
      expect([sinMotivo.status, sinMotivo.body.details]).toEqual([400, { campo: 'motivo' }]);
      expect((await fila(v.memoria)).status).toBe('DRAFT');
      expect(await prisma.auditLog.count({ where: { companyId: A, action: 'FORCE_READY_ANNUAL_ACCOUNTS' } })).toBe(0);
      const r = await como('admin').post(`/annual-accounts/${v.memoria}/forzar-lista`, { confirmo: true, motivo: MOTIVO_FORZAR });
      expect(r.status).toBe(200);
      expect(r.body.data.status).toBe('READY');

      const c = await fila(v.memoria);
      const d = c.dataJson as unknown as Datos;
      expect(c.status).toBe('READY');
      // El PDF se rehace sin la portada «BORRADOR: NO PRESENTAR».
      expect(c.hash).not.toBe(hashBorrador);
      expect(d.forzadaLista).toMatchObject({ userId: usuarios.admin, bloqueos: d.bloqueos, motivo: MOTIVO_FORZAR });
      expect(Date.parse(d.forzadaLista!.fecha)).toBeGreaterThanOrEqual(antes);

      const logs = await prisma.auditLog.findMany({ where: { companyId: A, action: 'FORCE_READY_ANNUAL_ACCOUNTS', resourceId: v.memoria } });
      expect(logs).toHaveLength(1);
      expect(logs[0].userId).toBe(usuarios.admin);
      expect(logs[0].resourceType).toBe('ANNUAL_ACCOUNTS');
      expect(logs[0].timestamp.getTime()).toBeGreaterThanOrEqual(antes);
      const meta = (typeof logs[0].meta === 'string' ? JSON.parse(logs[0].meta) : logs[0].meta) as { version: number; bloqueosAsumidos: string[]; motivo?: string };
      expect(meta.version).toBe(2);
      expect(meta.motivo).toBe(MOTIVO_FORZAR);
      expect(meta.bloqueosAsumidos).toEqual(d.bloqueos);
      expect(meta.bloqueosAsumidos[0]).toMatch(/^La memoria tiene/);

      // Ya no está en borrador: no se fuerza dos veces ni se apunta otra vez en la auditoría.
      expect((await como('admin').post(`/annual-accounts/${v.memoria}/forzar-lista`, { confirmo: true })).status).toBe(409);
      expect(await prisma.auditLog.count({ where: { companyId: A, action: 'FORCE_READY_ANNUAL_ACCOUNTS' } })).toBe(1);
    });
  });

  describe('e) XBRL, ya marcada como lista (D11: de un borrador no se descarga)', () => {
    it('es XML bien formado, con el NIF y las fechas del ejercicio, y sus importes son los del balance', async () => {
      const r = await como('lectura').get(`/annual-accounts/${v.memoria}/xbrl`);
      expect(r.status).toBe(200);
      expect(r.headers['content-type']).toMatch(/application\/xml/);
      expect(XMLValidator.validate(r.text)).toBe(true);
      const raiz = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@' }).parse(r.text)['xbrli:xbrl'];
      const ctx: Record<string, Record<string, any>> = Object.fromEntries((raiz['xbrli:context'] as Array<Record<string, any>>).map((c) => [c['@id'], c]));
      expect(Object.keys(ctx).sort()).toEqual([`Y${EJ - 1}_Balance`, `Y${EJ - 1}_PYG`, `Y${EJ}_Balance`, `Y${EJ}_PYG`]);
      for (const c of Object.values(ctx)) expect(c['xbrli:entity']['xbrli:identifier']['#text']).toBe(NIF_A);
      expect(ctx[`Y${EJ}_Balance`]['xbrli:period']).toEqual({ 'xbrli:instant': `${EJ}-12-31` });
      expect(ctx[`Y${EJ}_PYG`]['xbrli:period']).toEqual({ 'xbrli:startDate': `${EJ}-01-01`, 'xbrli:endDate': `${EJ}-12-31` });
      expect(ctx[`Y${EJ - 1}_Balance`]['xbrli:period']).toEqual({ 'xbrli:instant': `${EJ - 1}-12-31` });

      const hecho = (el: string, c: string) => {
        const h = raiz[`pgc-07-c-bs:${el}`];
        return Number((Array.isArray(h) ? h : [h]).find((x: Record<string, unknown>) => x['@contextRef'] === c)['#text']);
      };
      const e = (await datosDe(v.memoria)).estados;
      expect(hecho('TotalActivo', `Y${EJ}_Balance`)).toBe(e.balance.totalActivo);
      expect(hecho('PatrimonioNetoPasivoTotal', `Y${EJ}_Balance`)).toBe(e.balance.totalPatrimonioNetoYPasivo);
      expect(hecho('ActivoCorrienteEfectivoOtrosActivosLiquidosEquivalentes', `Y${EJ}_Balance`)).toBe(3605);
      expect(hecho('PatrimonioNetoFondosPropiosCapital', `Y${EJ}_Balance`)).toBe(3000);
      expect(hecho('PerdidasGananciasOperacionesContinuadasImporteNetoCifraNegocios', `Y${EJ}_PYG`)).toBe(1000);
      expect(hecho('PerdidasGananciasResultadoEjercicio', `Y${EJ}_PYG`)).toBe(800);
      expect(hecho('BalanceSituacionVariable', `Y${EJ}_Balance`)).toBe(0);
      expect(hecho('TotalActivo', `Y${EJ - 1}_Balance`)).toBe(0);

      // Ni el NIF, ni el id, ni las cifras de la otra sociedad.
      expect(r.text).not.toContain(NIF_B);
      expect(r.text).not.toContain(B);
      expect(r.text).not.toContain('7777');
    });

    it('quien no tiene Contabilidad no lo descarga', async () => {
      expect((await como('ventas').get(`/annual-accounts/${v.memoria}/xbrl`)).status).toBe(403);
      expect((await como('ventas').get(`/annual-accounts/${v.memoria}/download`)).status).toBe(403);
    });
  });

  describe('f) regenerar y empresas cruzadas', () => {
    it('regenerar crea una versión nueva: una sola es la última y la anterior conserva su estado y su fichero', async () => {
      const anterior = await fila(v.memoria);
      const r = await generar('contable', fyA);
      expect(r.status).toBe(201);
      expect(r.body.data.version).toBe(3);
      v.tercera = r.body.data.accountId;

      const todas = await prisma.annualAccounts.findMany({ where: { fiscalYearId: fyA }, orderBy: { version: 'asc' } });
      expect(todas.map((c) => [c.version, c.status, c.isLatestVersion])).toEqual([
        [1, 'DRAFT', false],
        [2, 'READY', false],
        [3, 'DRAFT', true],
      ]);
      expect(new Set(todas.map((c) => c.filePath)).size).toBe(3);
      const ahora = await fila(v.memoria);
      expect([ahora.hash, ahora.filePath]).toEqual([anterior.hash, anterior.filePath]);
      // Mismos asientos, mismas cifras.
      expect((await datosDe(v.tercera)).estados).toEqual((await datosDe(v.memoria)).estados);

      // La lista que ya no es la última no se anota como presentada.
      const f = await como('contable').post(`/annual-accounts/${v.memoria}/filing`, {});
      expect(f.status).toBe(409);
      expect(f.body.message).toMatch(/hay una más reciente/);
    });

    it('no hay vuelta de «lista» a borrador: ni por la resolución ni por otra ruta', async () => {
      expect((await como('admin').post(`/annual-accounts/${v.memoria}/resolution`, { status: 'DRAFT' })).status).toBe(400);
      expect((await como('admin').post(`/annual-accounts/${v.memoria}/resolution`, { status: 'APROBADO' })).status).toBe(400);
      expect((await como('admin').delete(`/annual-accounts/${v.memoria}`)).status).toBe(404);
      expect((await fila(v.memoria)).status).toBe('READY');
    });

    it('una empresa no ve ni toca las cuentas de la otra: 404 en todas las rutas', async () => {
      const deB = (await generar('adminB', fyB)).body.data.accountId as string;
      const cruces: Array<[string, string, string]> = [
        ['contable', deB, fyB],
        ['admin', deB, fyB],
        ['adminB', v.tercera, fyA],
      ];
      for (const [quien, id, fy] of cruces) {
        expect((await como(quien).get(`/fiscal-years/${fy}/annual-accounts`)).status).toBe(404);
        expect((await como(quien).get(`/fiscal-years/${fy}/memoria`)).status).toBe(404);
        expect((await como(quien).put(`/fiscal-years/${fy}/memoria`, { plantillaMedia: 1 })).status).toBe(404);
        expect((await generar(quien, fy)).status).toBe(404);
        expect((await como(quien).get(`/annual-accounts/${id}/download`)).status).toBe(404);
        expect((await como(quien).get(`/annual-accounts/${id}/xbrl`)).status).toBe(404);
        expect((await como(quien).post(`/annual-accounts/${id}/filing`, {})).status).toBe(404);
        expect((await como(quien).post(`/annual-accounts/${id}/forzar-lista`, { confirmo: true })).status).toBe(404);
        expect((await como(quien).post(`/annual-accounts/${id}/resolution`, { status: 'APROBADO' })).status).toBe(404);
      }
      expect(await prisma.annualAccounts.count({ where: { fiscalYearId: fyB } })).toBe(1);
      expect(await prisma.annualAccounts.count({ where: { fiscalYearId: fyA } })).toBe(3);
      v.deB = deB;
    });

    // B7-E2-F3: el 404 de un id de OTRA empresa decia «Recurso no encontrado.» y el de un id que no existe,
    // «Cuentas anuales no encontradas.» (lo lanzaba el cargador antes de llegar a la ruta). El texto delataba
    // que el id existe, que es justo lo que el 404 queria evitar (AUTZB-10). Ahora dicen lo mismo.
    it('el 404 de un id de otra empresa es igual que el de un id que no existe', async () => {
      const ajeno = await como('contable').get(`/annual-accounts/${v.deB}/xbrl`);
      const inventado = await como('contable').get(`/annual-accounts/no-existe-${SUFIJO}/xbrl`);
      expect([ajeno.status, inventado.status]).toEqual([404, 404]);
      expect(ajeno.body).toEqual(inventado.body);
      expect(JSON.stringify(inventado.body)).toContain('Recurso no encontrado.');
      // Lo mismo con el ejercicio (mismo cargador de la ruta).
      const fyAjeno = await como('contable').get(`/fiscal-years/${fyB}/annual-accounts`);
      const fyInventado = await como('contable').get(`/fiscal-years/no-existe-${SUFIJO}/annual-accounts`);
      expect([fyAjeno.status, fyInventado.status]).toEqual([404, 404]);
      expect(fyAjeno.body).toEqual(fyInventado.body);
    });
  });

  describe('g) memoria', () => {
    it('solo lectura la ve y no la cambia; Contabilidad la guarda y solo quedan los campos conocidos', async () => {
      expect((await como('lectura').get(`/fiscal-years/${fyA}/memoria`)).status).toBe(200);
      expect((await como('lectura').put(`/fiscal-years/${fyA}/memoria`, { plantillaMedia: 2 })).status).toBe(403);
      const r = await como('contable').put(`/fiscal-years/${fyA}/memoria`, { plantillaMedia: -3, campoRaro: 'x', hechosPosteriores: 'No los hay' });
      expect(r.status).toBe(200);
      expect(r.body.data.notas).toMatchObject({ plantillaMedia: null, hechosPosteriores: 'No los hay' });
      expect(r.body.data.notas).not.toHaveProperty('campoRaro');
      expect(r.body.data.memoria.notas).toHaveLength(12);
    });

    // B7-E2-F4, arreglado. Era: con Tomo, Folio y Hoja rellenos en los datos de la sociedad, la memoria
    // seguía dando por pendiente «datos registrales (tomo, folio, hoja)»: memoria.service.ts (nota 1) solo mira
    // el texto libre `datosRegistrales` y no usaba registroTomo/registroFolio/registroHoja/registroInscripcion,
    // que es lo que se pide a una sociedad española en Datos de la empresa.
    it('prepara: la sociedad tiene tomo, folio, hoja e inscripción', async () => {
      await prisma.legalConfig.update({
        where: { companyId: A },
        data: { registroMercantilProvincia: 'Valencia', registroTomo: '1234', registroFolio: '56', registroHoja: 'V-99999', registroInscripcion: '1' },
      });
      guardado.memoria = await como('contable').get(`/fiscal-years/${fyA}/memoria`);
      expect(guardado.memoria.status).toBe(200);
    });
    // B7-E2-F4: la memoria solo miraba el texto libre de datos registrales y pedia otra vez un dato que
    // la sociedad ya tenia por campos. Ahora, si falta el texto libre, usa tomo, folio, hoja e inscripcion.
    it('con tomo, folio y hoja en los datos de la sociedad, los datos registrales no salen pendientes', async () => {
      expect(guardado.memoria.body.data.pendientes).not.toContain('datos registrales (tomo, folio, hoja)');
      const nota1 = (guardado.memoria.body.data.memoria.notas as Array<{ numero: string; parrafos: string[] }>).find((x) => x.numero === '1')!;
      expect(nota1.parrafos.join(' ')).toContain('Figura inscrita en el Registro Mercantil de Valencia, Tomo 1234, Folio 56, Hoja V-99999, Inscripción 1.');
      // Sin la hoja vuelve a salir pendiente: con el dato a medias no se da por bueno.
      await prisma.legalConfig.update({ where: { companyId: A }, data: { registroHoja: '' } });
      const sinHoja = await como('contable').get(`/fiscal-years/${fyA}/memoria`);
      expect(sinHoja.body.data.pendientes).toContain('datos registrales (tomo, folio, hoja)');
      await prisma.legalConfig.update({ where: { companyId: A }, data: { registroHoja: 'V-99999' } });
    });

    it('con la memoria completa pasa a «lista» sin forzar', async () => {
      await prisma.legalConfig.update({
        where: { companyId: A },
        data: { fechaConstitucion: '2020-01-02', actividad: 'el comercio al por mayor de azulejos', datosRegistrales: 'Tomo 1234, folio 56, hoja V-99999, inscripción 1', domicilioSocial: 'Calle Inventada 1', codigoPostal: '46001', municipio: 'Valencia', provincia: 'Valencia' },
      });
      const m = await como('contable').put(`/fiscal-years/${fyA}/memoria`, {
        plantillaMedia: 2,
        periodoMedioPago: 28,
        capitalTitulos: '3.000 participaciones de 1 euro',
        remuneracionAdministradores: 'Ninguna',
        partesVinculadas: 'No las hay',
        hechosPosteriores: 'No los hay',
      });
      expect(m.body.data.pendientes).toEqual([]);
      const r = await generar('contable', fyA);
      expect(r.body.data).toMatchObject({ version: 4, status: 'READY', bloqueos: [] });
      v.lista = r.body.data.accountId;
      expect((await datosDe(v.lista)).forzadaLista).toBeUndefined();
      // Lo que ya está lista no se fuerza.
      expect((await como('admin').post(`/annual-accounts/${v.lista}/forzar-lista`, { confirmo: true })).status).toBe(409);
    });
  });

  describe('presentación en el Registro', () => {
    // B7-E1-02 (= E2-F1), arreglado. Era: una versión «lista» no se entera de que el ejercicio se reabre. Se deshace
    // el cierre, se apunta un gasto, se vuelve a cerrar, y la versión de antes sigue en READY y como última:
    // se anota como presentada con cifras que ya no son las del libro (resultado 800 frente a 700). Al
    // deshacer el cierre los libros generados sí pasan a OBSOLETO (cierreEjercicio.service.ts,
    // deshacerCierreEjercicio); las cuentas anuales no.
    it('prepara: se deshace el cierre, se apunta un gasto de 100 y se vuelve a cerrar', async () => {
      expect((await como('admin').delete(`/companies/${A}/periodos/cierre?ejercicio=${EJ}`)).status).toBe(200);
      // Con el cierre deshecho, ni la lista se anota como presentada.
      expect((await como('contable').post(`/annual-accounts/${v.lista}/filing`, {})).status).toBe(409);
      await asiento(A, `${EJ}-12-20`, [['628', 100, 0], ['410', 0, 100]]);
      // D10: este ejercicio lleva avisos (IVA en la 477, Impuesto sobre Sociedades): se cierra confirmándolos.
      const avisosConfirmados = (await como('admin').get(`/companies/${A}/periodos/cierre?ejercicio=${EJ}`)).body.data.avisosAConfirmar;
      const c = await como('admin').post(`/companies/${A}/periodos/cierre?ejercicio=${EJ}`, { confirmoAvisos: true, avisosConfirmados });
      expect(c.status).toBe(200);
      expect(c.body.data.resultadoEjercicio).toBe(700);
      // B7-E1-02: al deshacer el cierre volvió a borrador (antes seguía READY y como última).
      const c4 = await fila(v.lista);
      expect([c4.status, c4.isLatestVersion]).toEqual(['DRAFT', true]);
      expect((await datosDe(v.lista)).bloqueosNoForzables.join(' ')).toMatch(/Se deshizo el cierre del ejercicio/);
      expect((await datosDe(v.lista)).estados.pyg.resultadoEjercicio).toBe(800);
      guardado.desfasada = await como('contable').post(`/annual-accounts/${v.lista}/filing`, { filedAt: `${EJ + 1}-07-10` });
    });
    it('tras reabrir, apuntar y volver a cerrar, la versión lista de antes no se anota como presentada', async () => {
      expect(guardado.desfasada.status).toBe(409);
      expect((await fila(v.lista)).status).not.toBe('FILED');
    });
    it('una versión nueva, generada tras el cierre vigente, sí se anota como presentada', async () => {
      const r = await generar('contable', fyA);
      expect(r.body.data).toMatchObject({ status: 'READY', bloqueos: [] });
      const p = await como('contable').post(`/annual-accounts/${r.body.data.accountId}/filing`, { filedAt: `${EJ + 1}-07-10` });
      expect([p.status, p.body.data?.status]).toEqual([200, 'FILED']);
      expect((await datosDe(r.body.data.accountId)).estados.pyg.resultadoEjercicio).toBe(700);
    });

    // B7-E2-F2, arreglado. Era: la regla «la presentación no puede ser anterior al cierre del ejercicio»
    // (presentacionRegistro.ts, comprobarFechaPresentacion) solo se mira si llega filedAt. Sin fecha, el
    // servicio pone la de hoy sin comprobarla: con un ejercicio cerrado antes de su último día, queda
    // presentada con una fecha anterior al fin del ejercicio.
    it('prepara: un ejercicio que acaba el año que viene, con su cierre y unas cuentas listas', async () => {
      await prisma.journalEntry.create({
        data: { companyId: B, fecha: new Date(`${EJ_FUTURO}-12-31T00:00:00Z`), numeroAsiento: `E2-CIE-${SUFIJO}`, descripcion: 'Cierre', origen: 'CIERRE', estado: 'POSTED' },
      });
      const c = await prisma.annualAccounts.create({
        data: { companyId: B, fiscalYearId: fyFuturo, filePath: 'x.pdf', hash: 'h', status: 'READY', version: 1, isLatestVersion: true, dataJson: { bloqueos: [] } },
      });
      // Con fecha, la regla se aplica.
      const hoy = new Date().toISOString().slice(0, 10);
      const conFecha = await como('adminB').post(`/annual-accounts/${c.id}/filing`, { filedAt: hoy });
      expect(conFecha.status).toBe(400);
      expect(conFecha.body.message).toMatch(/no puede ser anterior al cierre del ejercicio/);
      guardado.sinFecha = await como('adminB').post(`/annual-accounts/${c.id}/filing`, {});
    });
    it('sin fecha tampoco se anota una presentación anterior al fin del ejercicio', async () => {
      expect(guardado.sinFecha.status).toBe(400);
      expect(guardado.sinFecha.body.message).toMatch(/no puede ser anterior al cierre del ejercicio/);
      expect(await prisma.annualAccounts.count({ where: { fiscalYearId: fyFuturo, status: 'FILED' } })).toBe(0);
    });
    it('sin fecha, con el ejercicio ya terminado, se anota la de hoy', async () => {
      const r = await generar('contable', fyA);
      expect(r.body.data.status).toBe('READY');
      const p = await como('contable').post(`/annual-accounts/${r.body.data.accountId}/filing`, {});
      expect([p.status, p.body.data?.status]).toEqual([200, 'FILED']);
      // La de hoy en España: con la UTC fallaba a partir de las 23:00 (22:00 en verano).
      expect(String(p.body.data.filedAt).slice(0, 10)).toBe(hoyEspana());
    });
  });
});
