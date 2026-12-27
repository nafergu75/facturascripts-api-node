/**
 * Bloque 7, tanda E (E3): importar la contabilidad de la gestoria (libro diario y balance
 * de apertura de «Puesta en marcha») por la app REAL (login, sesion de la BD, companyScope,
 * authorize y multer). Necesita MySQL.
 *
 * Autosuficiente: crea su empresa, otra ajena y sus usuarios con sufijo aleatorio y lo
 * borra todo al acabar. Cubre el fichero bien formado (los asientos que se guardan son los
 * del fichero), el mismo fichero dos veces, reemplazar y anular, permisos, vista previa que
 * no escribe y los rechazos que no dejan nada a medias.
 *
 * Los `it.failing` son FALLOS REALES encontrados en la tanda E: describen lo correcto y
 * hoy fallan. Cuando se arregle uno, jest avisa y se le quita el `.failing`.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { randomBytes } from 'crypto';
import request from 'supertest';
import * as XLSX from 'xlsx';
import { app } from '../app';
import { prisma } from '../config/database';
import { authService } from '../services/auth.service';
import { asegurarPlanContableEmpresa } from '../services/chart-of-accounts.service';
import { hashPassword } from '../utils/password';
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

const SUF = `${Date.now()}${randomBytes(3).toString('hex')}`;
const E = `e3dia-${SUF}`;
const OTRA = `e3dia-otra-${SUF}`;
const CONTRASENA = randomBytes(18).toString('base64url');
const PERFILES = ['admin', 'contable', 'ventas', 'solo_lectura'] as const;
const correo = (quien: string) => `e3dia-${quien}-${SUF}@test.local`;
const token: Record<string, string> = {};

type Celda = string | number;
const CAB = ['Asiento', 'Fecha', 'Cuenta', 'Título', 'Concepto', 'Debe', 'Haber'];
/** Tres asientos de diciembre de 2026: 8 apuntes, 1.895,50 al debe y al haber. */
const DIARIO = (): Celda[][] => [
  [1, '05/12/2026', '623', 'Servicios de profesionales independientes', 'Asesoría de diciembre — señor Núñez', 500, ''],
  [1, '05/12/2026', '472', 'HP IVA soportado', 'Asesoría de diciembre — señor Núñez', 105, ''],
  [1, '05/12/2026', '41000001', 'Gestoría Peña', 'Asesoría de diciembre — señor Núñez', '', 605],
  [2, '12/12/2026', '43000001', 'Cliente Muñoz', 'Factura de diseño', 1210, ''],
  [2, '12/12/2026', '700', 'Ventas', 'Factura de diseño', '', 1000],
  [2, '12/12/2026', '477', 'HP IVA repercutido', 'Factura de diseño', '', 210],
  [3, '20/12/2026', '628', 'Suministros', 'Luz de diciembre', 80.5, ''],
  [3, '20/12/2026', '57200001', 'Banco', 'Luz de diciembre', '', 80.5],
];
const TOTAL = 1895.5;

function xlsx(datos: Celda[][]): Buffer {
  const libro = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(libro, XLSX.utils.aoa_to_sheet(datos), 'Diario');
  return XLSX.write(libro, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
}
const hoja = (datos: Celda[][]) => xlsx([['Libro diario 2026'], CAB, ...datos]);
const con = (f: Celda[], cambios: Record<number, Celda>) => f.map((c, i) => (i in cambios ? cambios[i] : c));
const es = (n: number) => n.toFixed(2).replace('.', ',');
const comoTexto = (f: Celda[], fmt: (n: number) => string) => f.map((c, i) => (i >= 5 && typeof c === 'number' ? fmt(c) : c));

interface Fichero {
  buffer: Buffer;
  nombre?: string;
  campos?: Record<string, string>;
}
type Ruta = 'diario' | 'diario/vista-previa' | 'apertura' | 'apertura/vista-previa';
const pedir = (ruta: Ruta, f: Fichero, quien = 'contable', empresa = E) => {
  let r = request(app).post(`/companies/${empresa}/puesta-en-marcha/${ruta}`).set('Authorization', `Bearer ${token[quien]}`);
  for (const [k, v] of Object.entries(f.campos ?? {})) r = r.field(k, v);
  return r.attach('archivo', f.buffer, f.nombre ?? 'diario.xlsx');
};
const anular = (quien = 'contable', empresa = E) => request(app).delete(`/companies/${empresa}/puesta-en-marcha/diario?ejercicio=2026`).set('Authorization', `Bearer ${token[quien]}`);

const r2 = (n: number) => Math.round(n * 100) / 100;
/** Lo que no debe moverse cuando algo se rechaza o solo se mira. */
async function foto(empresa = E) {
  const [asientos, publicados, lineas, cuentas, ejercicios, sumas] = await Promise.all([
    prisma.journalEntry.count({ where: { companyId: empresa } }),
    prisma.journalEntry.count({ where: { companyId: empresa, estado: 'POSTED' } }),
    prisma.journalEntryLine.count({ where: { entry: { companyId: empresa } } }),
    prisma.chartOfAccounts.count({ where: { companyId: empresa } }),
    prisma.fiscalYear.count({ where: { companyId: empresa } }),
    prisma.journalEntryLine.aggregate({ where: { entry: { companyId: empresa, estado: 'POSTED' } }, _sum: { debe: true, haber: true } }),
  ]);
  return { asientos, publicados, lineas, cuentas, ejercicios, debe: r2(Number(sumas._sum.debe ?? 0)), haber: r2(Number(sumas._sum.haber ?? 0)) };
}
const vivos = () => prisma.journalEntry.findMany({ where: { companyId: E, origen: 'IMPORTACION', estado: 'POSTED' }, include: { lineas: true }, orderBy: { fecha: 'asc' } });
/** Deja la empresa sin asientos ni ejercicios (para los casos que parten de cero). */
async function vaciar() {
  await prisma.journalEntryLine.deleteMany({ where: { entry: { companyId: E } } });
  await prisma.journalEntry.deleteMany({ where: { companyId: E } });
  await prisma.periodo.deleteMany({ where: { companyId: E } });
  await prisma.fiscalYear.deleteMany({ where: { companyId: E } });
}

describeBd('importar la contabilidad de la gestoria: diario y apertura (bloque 7, E3)', () => {
  beforeAll(async () => {
    for (const id of [E, OTRA]) {
      await prisma.company.create({ data: { id, name: `Empresa ${id}`, fsBaseUrl: '', fsApiKeyEnc: '', isActive: true } });
      await prisma.legalConfig.create({ data: { companyId: id, denominacion: `Empresa ${id} SL`, nif: 'B10000000' } });
      await asegurarPlanContableEmpresa(id);
    }
    const passwordHash = await hashPassword(CONTRASENA);
    for (const perfil of PERFILES) {
      await prisma.user.create({ data: { email: correo(perfil), passwordHash, memberships: { create: { companyId: E, role: perfil } } } });
    }
    await prisma.user.create({ data: { email: correo('ajeno'), passwordHash, memberships: { create: { companyId: OTRA, role: 'admin' } } } });
    await prisma.user.create({ data: { email: correo('global'), passwordHash, isGlobalAdmin: true } });
    for (const quien of [...PERFILES, 'ajeno', 'global']) token[quien] = (await authService.login({ email: correo(quien), password: CONTRASENA })).token;
  }, 120_000);

  afterAll(async () => {
    const usuarios = (await prisma.user.findMany({ where: { email: { endsWith: `-${SUF}@test.local` } }, select: { id: true } })).map((u) => u.id);
    await prisma.auditLog.deleteMany({ where: { OR: [{ userId: { in: usuarios } }, { companyId: { in: [E, OTRA] } }] } });
    await borrarEmpresas([E, OTRA]);
    await prisma.user.deleteMany({ where: { id: { in: usuarios } } });
  }, 120_000);

  const BIEN = (): Fichero => ({ buffer: hoja(DIARIO()) });

  it('la vista previa da los asientos y las cifras del fichero y no escribe nada', async () => {
    const antes = await foto();
    const res = await pedir('diario/vista-previa', BIEN());

    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ puedeConfirmar: true, ejercicio: 2026, errores: [], descuadrados: [], fueraDeEjercicio: 0 });
    expect(res.body.data.resumen).toMatchObject({ asientos: 3, apuntes: 8, debe: TOTAL, haber: TOTAL, desde: '2026-12-05', hasta: '2026-12-20' });
    expect(res.body.data.cuentasNuevas.map((c: { codigo: string }) => c.codigo).sort()).toEqual(['41000001', '43000001', '57200001']);
    expect(await foto()).toEqual(antes);
  });

  it('confirmar crea los tres asientos del fichero, cuadrados, con sus fechas, sus conceptos (tildes y eñes) y las subcuentas nuevas', async () => {
    const antes = await foto();
    const res = await pedir('diario', BIEN());

    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ asientosCreados: 3, anulados: 0, cuentasCreadas: 3 });
    const asientos = await vivos();
    expect(asientos.map((a) => [a.fecha.toISOString().slice(0, 10), a.descripcion, r2(a.lineas.reduce((s, l) => s + Number(l.debe), 0)), r2(a.lineas.reduce((s, l) => s + Number(l.haber), 0))])).toEqual([
      ['2026-12-05', 'Asesoría de diciembre — señor Núñez', 605, 605],
      ['2026-12-12', 'Factura de diseño', 1210, 1210],
      ['2026-12-20', 'Luz de diciembre', 80.5, 80.5],
    ]);
    const apuntes = asientos.flatMap((a) => a.lineas.map((l) => `${l.accountCode}:${Number(l.debe) || -Number(l.haber)}`)).sort();
    expect(apuntes).toEqual(['41000001:-605', '43000001:1210', '472:105', '477:-210', '57200001:-80.5', '623:500', '628:80.5', '700:-1000']);
    expect(await foto()).toEqual({ ...antes, asientos: 3, publicados: 3, lineas: 8, cuentas: antes.cuentas + 3, ejercicios: 1, debe: TOTAL, haber: TOTAL });
  });

  it('el mismo fichero otra vez se rechaza con 409 y lo dice; con «reemplazar» anula los tres y carga otros tres', async () => {
    const antes = await foto();
    const vista = await pedir('diario/vista-previa', BIEN());
    expect(vista.body.data).toMatchObject({ puedeConfirmar: false, errores: [expect.stringMatching(/Ya se importaron 3 asiento\(s\) del 2026/)] });
    const otra = await pedir('diario', BIEN());
    expect(otra.status).toBe(409);
    expect(otra.body.message).toMatch(/Ya se importaron 3 asiento\(s\) del 2026\. Marca "Reemplazar la importación anterior" para no duplicarlos\./);
    expect(await foto()).toEqual(antes);

    const reemplazo = await pedir('diario', { ...BIEN(), campos: { reemplazar: 'true' } });
    expect(reemplazo.status).toBe(201);
    expect(reemplazo.body.data).toMatchObject({ asientosCreados: 3, anulados: 3 });
    // Los anulados se quedan (REVERSED) y no cuentan: las sumas siguen siendo las del fichero, una sola vez.
    expect(await foto()).toEqual({ ...antes, asientos: 6, publicados: 3, lineas: 16 });
  });

  it('anular la importacion deja las sumas a cero; anular otra vez dice que no hay nada', async () => {
    const res = await anular();
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ anulados: 3 });
    expect(await foto()).toMatchObject({ publicados: 0, debe: 0, haber: 0 });

    const otra = await anular();
    expect(otra.status).toBe(400);
    expect(otra.body.message).toBe('No hay asientos importados del ejercicio 2026.');
  });

  it.each([
    ['ventas', E, 403, /No tienes permiso para esto en esta empresa/],
    ['solo_lectura', E, 403, /No tienes permiso para esto en esta empresa/],
    ['ajeno', E, 403, /El usuario no tiene acceso a esta empresa/],
    ['admin', OTRA, 403, /El usuario no tiene acceso a esta empresa/],
    ['global', `no-existe-${SUF}`, 404, /Esa empresa no existe/],
  ] as Array<[string, string, number, RegExp]>)('permisos: %s en %s no mira, no importa y no anula (%i)', async (quien, empresa, estado, aviso) => {
    const antes = [await foto(E), await foto(OTRA)];
    for (const ruta of ['diario/vista-previa', 'diario', 'apertura/vista-previa', 'apertura'] as const) {
      const res = await pedir(ruta, BIEN(), quien, empresa);
      expect({ ruta, estado: res.status, aviso: res.body?.message }).toEqual({ ruta, estado, aviso: expect.stringMatching(aviso) });
    }
    const res = await anular(quien, empresa);
    expect({ estado: res.status, aviso: res.body?.message }).toEqual({ estado, aviso: expect.stringMatching(aviso) });
    expect([await foto(E), await foto(OTRA)]).toEqual(antes);
  });

  const masUnAsiento = (cuenta: string): Celda[][] => [...DIARIO(), [4, '21/12/2026', cuenta, 'De prueba', 'Varios', 10, ''], [4, '21/12/2026', '57200001', 'Banco', 'Varios', '', 10]];
  const RECHAZOS: Array<[string, () => Fichero, number, RegExp]> = [
    ['un asiento descuadrado', () => ({ buffer: hoja(DIARIO().map((f, i) => (i === 4 ? con(f, { 6: 990 }) : f))) }), 400, /1 asiento\(s\) no cuadran \(Debe distinto de Haber\)/],
    ['un asiento de una sola linea', () => ({ buffer: hoja([...DIARIO(), [4, '21/12/2026', '628', 'Suministros', 'Sin contrapartida', 10, '']]) }), 400, /1 asiento\(s\) no cuadran/],
    ['una cuenta que no es del plan (999)', () => ({ buffer: hoja(masUnAsiento('999')) }), 400, /La cuenta 999 es de los grupos 8 o 9 \(o no es del PGC\)/],
    ['una cuenta del grupo 8', () => ({ buffer: hoja(masUnAsiento('800')) }), 400, /La cuenta 800 es de los grupos 8 o 9/],
    ['un asiento de otro ejercicio', () => ({ buffer: hoja([[0, '30/12/2025', '628', 'Suministros', 'Del año pasado', 10, ''], [0, '30/12/2025', '57200001', 'Banco', 'Del año pasado', '', 10], ...DIARIO()]) }), 400, /2 apunte\(s\) no son del ejercicio 2026/],
    ['el ejercicio indicado no es el del fichero', () => ({ buffer: hoja(DIARIO()), campos: { ejercicio: '2025' } }), 400, /8 apunte\(s\) no son del ejercicio 2025/],
    ['falta el haber de un asiento (celda vacia, como una formula sin valor)', () => ({ buffer: hoja(DIARIO().map((f, i) => (i === 2 ? con(f, { 6: '' }) : f))) }), 400, /1 asiento\(s\) no cuadran/],
    ['faltan las cabeceras', () => ({ buffer: xlsx(DIARIO()) }), 400, /No encuentro la fila de títulos/],
    ['falta la columna «Haber»', () => ({ buffer: xlsx([CAB.slice(0, 6), ...DIARIO().map((f) => f.slice(0, 6))]) }), 400, /No encuentro la fila de títulos/],
    ['la hoja vacia', () => ({ buffer: xlsx([]) }), 400, /No encuentro la fila de títulos/],
    ['todas las fechas en texto', () => ({ buffer: hoja(DIARIO().map((f) => con(f, { 1: '5 de diciembre de 2026' }))) }), 400, /No he encontrado ningún apunte \(fecha, cuenta e importe\) en el fichero/],
    ['un PDF con nombre de Excel', () => ({ buffer: Buffer.from('%PDF-1.4\n%%EOF\n') }), 400, /El fichero dice ser un Excel pero no lo es/],
    ['un PDF', () => ({ buffer: Buffer.from('%PDF-1.4\n%%EOF\n'), nombre: 'diario.pdf' }), 400, /El fichero tiene que ser un Excel \(\.xlsx, \.xls\) o un CSV/],
    ['un fichero de 0 bytes', () => ({ buffer: Buffer.alloc(0) }), 400, /El fichero está vacío/],
    ['un fichero de 5 MB', () => ({ buffer: Buffer.alloc(5 * 1024 * 1024, 65) }), 413, /El fichero pesa demasiado: el máximo son 4 MB por fichero/],
  ];
  it.each(RECHAZOS)('se rechaza y no queda nada a medias: %s', async (_nombre, fichero, estado, aviso) => {
    const antes = await foto();
    const vista = await pedir('diario/vista-previa', fichero());
    // La vista previa nunca da por bueno lo que luego se rechaza.
    expect(vista.status >= 400 || vista.body?.data?.necesitaMapeo === true || vista.body?.data?.puedeConfirmar === false).toBe(true);
    expect(await foto()).toEqual(antes);

    const res = await pedir('diario', fichero());
    expect({ estado: res.status, aviso: res.body?.message }).toEqual({ estado, aviso: expect.stringMatching(aviso) });
    expect(await foto()).toEqual(antes);
  });

  it('con el mes bloqueado no se importa nada y dice que mes es', async () => {
    const periodo = (estado: string) =>
      request(app).put(`/companies/${E}/periodos/12/estado?ejercicio=2026`).set('Authorization', `Bearer ${token.admin}`).send({ estado, confirmar: true });
    expect((await periodo('bloqueado')).status).toBe(200);
    const antes = await foto();

    const vista = await pedir('diario/vista-previa', BIEN());
    expect(vista.body.data.puedeConfirmar).toBe(false);
    const res = await pedir('diario', BIEN());
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/El mes 12\/2026 está bloqueado o cerrado/);
    expect(await foto()).toEqual(antes);

    expect((await periodo('abierto')).status).toBe(200);
  });

  it.each([
    ['con coma decimal y punto de miles («1.210,00»)', (n: number) => n.toLocaleString('de-DE', { minimumFractionDigits: 2 })],
    ['con punto decimal («1210.00»)', (n: number) => n.toFixed(2)],
    ['con punto decimal y coma de miles («1,210.00»)', (n: number) => n.toLocaleString('en-US', { minimumFractionDigits: 2 })],
  ] as Array<[string, (n: number) => string]>)('importes en texto %s: se guardan las cifras del fichero', async (_nombre, fmt) => {
    await vaciar();
    const res = await pedir('diario', { buffer: hoja(DIARIO().map((f) => comoTexto(f, fmt))) });
    expect(res.status).toBe(201);
    expect(await foto()).toMatchObject({ publicados: 3, lineas: 8, debe: TOTAL, haber: TOTAL });
  });

  it('las fechas como numero de serie de Excel o en AAAA-MM-DD dan los mismos dias', async () => {
    const serie = (f: Celda[]) => {
      const [d, m, a] = String(f[1]).split('/').map(Number);
      return con(f, { 1: Math.round(Date.UTC(a, m - 1, d) / 86400000 + 25569) });
    };
    const iso = (f: Celda[]) => con(f, { 1: String(f[1]).split('/').reverse().join('-') });
    for (const cambio of [serie, iso]) {
      await vaciar();
      const res = await pedir('diario', { buffer: hoja(DIARIO().map(cambio)) });
      expect(res.status).toBe(201);
      expect((await vivos()).map((a) => a.fecha.toISOString().slice(0, 10))).toEqual(['2026-12-05', '2026-12-12', '2026-12-20']);
    }
  });

  it('balance de apertura: se guarda cuadrado, el mismo fichero otra vez da 409 y uno descuadrado no entra', async () => {
    await vaciar();
    const CABB = ['Cuenta', 'Descripción', 'Saldo deudor', 'Saldo acreedor'];
    const balance = (datos: Celda[][]): Fichero => ({ buffer: xlsx([['Balance de sumas y saldos a 31/12/2025'], CABB, ...datos]), nombre: 'balance.xlsx', campos: { ejercicio: '2026' } });
    const bien = balance([['100', 'Capital social', 0, 3000], ['57200001', 'Banco', 2500, 0], ['43000001', 'Cliente Ñandú, S.L.', 1210, 0], ['41000001', 'Acreedor', 0, 710]]);

    const antes = await foto();
    const vista = await pedir('apertura/vista-previa', bien);
    expect(vista.status).toBe(200);
    expect(vista.body.data).toMatchObject({ puedeConfirmar: true, totales: { deudor: 3710, acreedor: 3710, cuadra: true } });
    expect(await foto()).toEqual(antes);

    const res = await pedir('apertura', bien);
    expect(res.status).toBe(201);
    const apertura = await prisma.journalEntry.findMany({ where: { companyId: E, origen: 'APERTURA', estado: 'POSTED' }, include: { lineas: true } });
    expect(apertura).toHaveLength(1);
    expect(apertura[0].fecha.toISOString().slice(0, 10)).toBe('2026-01-01');
    expect(await foto()).toMatchObject({ publicados: 1, lineas: 4, debe: 3710, haber: 3710 });

    const despues = await foto();
    const otra = await pedir('apertura', bien);
    expect(otra.status).toBe(409);
    expect(otra.body.message).toMatch(/Ya hay un asiento de apertura del ejercicio 2026/);
    const descuadrado = await pedir('apertura', { ...balance([['100', 'Capital social', 0, 3000], ['57200001', 'Banco', 2500, 0]]), campos: { ejercicio: '2026', reemplazar: 'true' } });
    expect(descuadrado.status).toBe(400);
    expect(descuadrado.body.message).toMatch(/El balance no cuadra/);
    expect(await foto()).toEqual(despues);
  });

  // ---------------------------------------------------------------- FALLOS REALES

  // B7-E3-02 (arreglado): las filas cuya fecha no se entiende («12/20/2026», «20 de diciembre
  // de 2026», «31/02/2026») se saltaban sin apuntarlas en ningun sitio y, si eran todas las
  // de un asiento, el asiento desaparecia. Ahora salen en «filas descartadas» con su motivo,
  // la vista previa no deja confirmar y la importacion se rechaza entera.
  it.each(['12/20/2026', '31/02/2026', '20 de diciembre de 2026'])('un asiento con la fecha ilegible (%s) no desaparece en silencio: la vista no deja confirmar y no se importa nada', async (fecha) => {
    await vaciar();
    const antes = await foto();
    const fichero = { buffer: hoja(DIARIO().map((f) => (f[0] === 3 ? con(f, { 1: fecha }) : f))) };
    const vista = await pedir('diario/vista-previa', fichero);
    const d = vista.body.data;
    expect(d.puedeConfirmar).toBe(false);
    expect(d.errores.join(' ')).toMatch(/Hay 2 apuntes con una fecha que no se entiende/);
    expect(d.errores.join(' ')).toContain(`fila 9: «${fecha}»`);
    expect(d.lectura.filasDescartadas).toEqual([
      { fila: 9, motivo: `Fecha ilegible: «${fecha}»` },
      { fila: 10, motivo: `Fecha ilegible: «${fecha}»` },
    ]);

    const res = await pedir('diario', fichero);
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/fecha que no se entiende/);
    expect(await foto()).toEqual(antes);
  });

  // FALLO REAL: con los asientos 1 y 3 en «605,00» y el 2 en «1210.00», el separador se
  // decide por mayoria (coma) y a los importes con punto se les quita el punto como si
  // fuera de miles: el asiento 2 se guarda por 121.000,00 en vez de 1.210,00. Cuadra
  // (todo va multiplicado por 100), asi que entra sin error ni aviso.
  it('importes mezclados (unos asientos con coma y otro con punto): no se guarda nada multiplicado por 100', async () => {
    await vaciar();
    const datos = DIARIO().map((f) => comoTexto(f, f[0] === 2 ? (n) => n.toFixed(2) : es));
    const res = await pedir('diario', { buffer: hoja(datos) });
    const sumas = await foto();
    // O se rechaza el fichero, o las sumas son las del fichero.
    expect(res.status === 400 || (res.status === 201 && sumas.debe === TOTAL)).toBe(true);
  });

  // B7-E3-03 (arreglado): un .xlsx cortado (empieza por «PK», asi que pasa la comprobacion
  // de tipo) hacia saltar la lectura del libro y respondia 500 «Error interno del servidor».
  // Ahora es un 400 que dice que el fichero esta dañado y que hacer, y no escribe nada.
  it.each([
    ['un .xlsx cortado (ZIP truncado)', () => BIEN().buffer.subarray(0, 300)],
    ['un .xlsx con el final machacado', () => Buffer.concat([BIEN().buffer.subarray(0, 2000), Buffer.alloc(3000, 7)])],
    ['un .xls antiguo cortado', () => Buffer.concat([Buffer.from('d0cf11e0a1b11ae1', 'hex'), Buffer.alloc(600, 1)])],
  ] as Array<[string, () => Buffer]>)('un Excel dañado se rechaza con 400 y dice que hacer, no con 500: %s', async (_nombre, roto) => {
    const antes = await foto();
    const vista = await pedir('diario/vista-previa', { buffer: roto() });
    const res = await pedir('diario', { buffer: roto() });
    expect([vista.status, res.status]).toEqual([400, 400]);
    for (const r of [vista, res]) expect(r.body.message).toBe('El fichero está dañado o no es un Excel válido: ábrelo y vuelve a guardarlo.');
    expect(await foto()).toEqual(antes);
  });

  // B7-E3-06 (arreglado): un importe que no cabe en la columna (1e15) pasaba la vista previa
  // con «puedeConfirmar» y al confirmar respondia 500 «La base de datos ha dado un error
  // inesperado…». Ahora hay un tope en la lectura: es un error del fichero en la vista (400
  // al confirmar) y dice la fila.
  it('un importe que no cabe (1e15) es un error del fichero (400), no un 500 de la base de datos', async () => {
    await vaciar();
    const antes = await foto();
    const fichero = { buffer: hoja([...DIARIO(), [4, '21/12/2026', '628', 'Suministros', 'Gigante', 1e15, ''], [4, '21/12/2026', '57200001', 'Banco', 'Gigante', '', 1e15]]) };
    const vista = await pedir('diario/vista-previa', fichero);
    const res = await pedir('diario', fichero);
    expect({ vistaPuede: vista.body?.data?.puedeConfirmar, estado: res.status }).toEqual({ vistaPuede: false, estado: 400 });
    expect(vista.body.data.errores.join(' ')).toMatch(/Hay 2 filas con un importe que no se puede guardar \(la primera, fila 11: el importe «1000000000000000» es demasiado grande \(el máximo es 99\.999\.999\.999,99 €\)\)/);
    expect(vista.body.data.lectura.filasDescartadas.map((d: { fila: number }) => d.fila)).toEqual([11, 12]);
    expect(await foto()).toEqual(antes);
  });

  it('el mayor importe que se admite (99.999.999.999,99) se guarda al centimo', async () => {
    await vaciar();
    const res = await pedir('diario', { buffer: hoja([[1, '05/12/2026', '628', 'Suministros', 'Tope', 99999999999.99, ''], [1, '05/12/2026', '57200001', 'Banco', 'Tope', '', 99999999999.99]]) });
    expect(res.status).toBe(201);
    expect(await foto()).toMatchObject({ publicados: 1, lineas: 2, debe: 99999999999.99, haber: 99999999999.99 });
  });

  // B7-E3-04 (arreglado): un CSV guardado desde Excel en Windows (Windows-1252) se leia como
  // UTF-8 y los conceptos quedaban como «Asesor�a de diciembre  se�or N��ez». Ahora se
  // lee como UTF-8 y, si no lo es, como Windows-1252.
  // Windows-1252 de verdad: la raya (—) es el byte 0x97, que en Latin-1 no es un caracter.
  const win1252 = (t: string) => Buffer.from([...t].map((c) => (c === '—' ? 0x97 : c.charCodeAt(0))));
  it.each([
    ['Windows-1252', win1252],
    ['UTF-8', (t: string) => Buffer.from(t, 'utf8')],
  ] as Array<[string, (t: string) => Buffer]>)('un CSV en %s guarda los conceptos con sus tildes, sus eñes y su raya', async (_nombre, codificar) => {
    await vaciar();
    const csv = [CAB, ...DIARIO().map((f) => comoTexto(f, es))].map((l) => l.join(';')).join('\r\n');
    const res = await pedir('diario', { buffer: codificar(csv), nombre: 'diario.csv' });
    expect(res.status).toBe(201);
    const asientos = await vivos();
    expect(asientos.map((a) => a.descripcion)).toEqual(['Asesoría de diciembre — señor Núñez', 'Factura de diseño', 'Luz de diciembre']);
    expect(await foto()).toMatchObject({ publicados: 3, lineas: 8, debe: TOTAL, haber: TOTAL });
  });

  // B7-E3-05 (arreglado): el ejercicio se deducia de las fechas del fichero sin pasar por la
  // regla comun de años (de 1990 al año siguiente). Un diario con fechas «05/12/85» o de 2031
  // se daba por bueno, creaba el ejercicio 1985 o 2031 y dejaba asientos contabilizados en el.
  it.each([
    ['1985 (año de dos cifras: «05/12/85»)', 1985, (f: Celda[]) => con(f, { 1: String(f[1]).replace('2026', '85') })],
    ['2031', 2031, (f: Celda[]) => con(f, { 1: String(f[1]).replace('2026', '2031') })],
  ] as Array<[string, number, (f: Celda[]) => Celda[]]>)('un diario con fechas de %s no se importa ni abre ese ejercicio', async (_nombre, anio, cambio) => {
    await vaciar();
    const antes = await foto();
    const fichero = { buffer: hoja(DIARIO().map(cambio)) };
    const vista = await pedir('diario/vista-previa', fichero);
    const res = await pedir('diario', fichero);
    expect({ vistaPuede: vista.body?.data?.puedeConfirmar ?? false, estado: res.status }).toEqual({ vistaPuede: false, estado: 400 });
    expect(res.body.message).toMatch(new RegExp(`El diario es del año ${anio}, que no se puede importar \\(tiene que estar entre 1990 y \\d{4}\\)`));
    expect(await foto()).toEqual(antes);
  });

  it('un balance de apertura del ejercicio 2031 (indicado, o por su fecha) no se importa ni abre ese ejercicio', async () => {
    await vaciar();
    const antes = await foto();
    const buffer = xlsx([['Balance'], ['Cuenta', 'Descripción', 'Saldo deudor', 'Saldo acreedor'], ['100', 'Capital social', 0, 3000], ['57200001', 'Banco', 3000, 0]]);
    for (const campos of [{ ejercicio: '2031' }, { fecha: '2031-01-01' }] as Array<Record<string, string>>) {
      const vista = await pedir('apertura/vista-previa', { buffer, nombre: 'balance.xlsx', campos });
      const res = await pedir('apertura', { buffer, nombre: 'balance.xlsx', campos });
      expect({ campos, vista: vista.status, estado: res.status }).toEqual({ campos, vista: 400, estado: 400 });
      expect(res.body.message).toMatch(/entre 1990 y \d{4}/);
    }
    expect(await foto()).toEqual(antes);
  });
});
