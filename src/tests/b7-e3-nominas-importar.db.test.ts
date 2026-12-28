/**
 * Bloque 7, tanda E (E3): importar nominas desde Excel por la app REAL (login, sesion de
 * la BD, companyScope, authorize y multer). Necesita MySQL.
 *
 * Autosuficiente: crea su empresa, otra ajena y sus usuarios con sufijo aleatorio y lo
 * borra todo al acabar. Cubre el fichero bien formado (las cifras que se guardan son las
 * del fichero), el mismo fichero dos veces, contabilizar, permisos, vista previa que no
 * escribe y los rechazos que no dejan nada a medias.
 *
 * Los tests marcados B7-E3-NN son los fallos reales de la tanda E, ya arreglados: cada uno
 * cuenta lo que pasaba y fija lo correcto.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { randomBytes } from 'crypto';
import request from 'supertest';
import * as XLSX from 'xlsx';
import { app } from '../app';
import { prisma } from '../config/database';
import { authService } from '../services/auth.service';
import { asegurarPlanContableEmpresa } from '../services/chart-of-accounts.service';
import { letraNif } from '../utils/nif';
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
const E = `e3nom-${SUF}`;
const OTRA = `e3nom-otra-${SUF}`;
const CONTRASENA = randomBytes(18).toString('base64url');
const PERFILES = ['admin', 'contable', 'ventas', 'solo_lectura'] as const;
const correo = (quien: string) => `e3nom-${quien}-${SUF}@test.local`;
const token: Record<string, string> = {};

const nif = (n: number) => `${String(n).padStart(8, '0')}${letraNif(n)}`;
const BASE = 30000000 + Math.floor(Math.random() * 9000000);
const NIFS = [nif(BASE + 1), nif(BASE + 2), nif(BASE + 3)];

const CAB = ['Trabajador', 'Apellidos', 'NIF', 'Mes', 'Tipo', 'Total devengado', 'SS trabajador', 'IRPF', 'Líquido a percibir', 'SS empresa'];
type Celda = string | number;
/** Tres nominas de un mes: bruto 4.750,00; SS 301,63; IRPF 540,00; liquido 3.908,37; SS de la empresa 1.425,00. */
const filas = (mes: string, tipo = 'Mensual'): Celda[][] => [
  ['Lucía', 'Núñez Ibáñez', NIFS[0], mes, tipo, 1800, 114.3, 270, 1415.7, 540],
  ['Marcos', 'Peña Muñoz', NIFS[1], mes, tipo, 1750, 111.13, 210, 1428.87, 525],
  ['Begoña', 'Ordóñez Güell', NIFS[2], mes, tipo, 1200, 76.2, 60, 1063.8, 360],
];
const TOTAL = { bruto: 4750, ss: 301.63, irpf: 540, liquido: 3908.37, ssEmpresa: 1425 };

function xlsx(datos: Celda[][]): Buffer {
  const libro = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(libro, XLSX.utils.aoa_to_sheet(datos), 'Nóminas');
  return XLSX.write(libro, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
}
const hoja = (datos: Celda[][]) => xlsx([['Nóminas'], [], CAB, ...datos]);
const es = (n: number) => n.toFixed(2).replace('.', ',');
const comoTexto = (f: Celda[], fmt: (n: number) => string) => f.map((c, i) => (i >= 5 && typeof c === 'number' ? fmt(c) : c));

interface Fichero {
  buffer: Buffer;
  nombre?: string;
  campos?: Record<string, string>;
}
const pedir = (ruta: 'importar' | 'importar/vista-previa', f: Fichero, quien = 'contable', empresa = E) => {
  let r = request(app).post(`/companies/${empresa}/nominas/${ruta}`).set('Authorization', `Bearer ${token[quien]}`);
  for (const [k, v] of Object.entries(f.campos ?? {})) r = r.field(k, v);
  return r.attach('archivo', f.buffer, f.nombre ?? 'nominas.xlsx');
};

const r2 = (n: number) => Math.round(n * 100) / 100;
/** Lo que no debe moverse cuando algo se rechaza o solo se mira. */
async function foto(empresa = E) {
  const [nominas, empleados, asientos, lineas, cuentas] = await Promise.all([
    prisma.nomina.count({ where: { companyId: empresa } }),
    prisma.empleado.count({ where: { companyId: empresa } }),
    prisma.journalEntry.count({ where: { companyId: empresa } }),
    prisma.journalEntryLine.count({ where: { entry: { companyId: empresa } } }),
    prisma.chartOfAccounts.count({ where: { companyId: empresa } }),
  ]);
  return { nominas, empleados, asientos, lineas, cuentas };
}
async function delMes(mes: number, ejercicio = 2026) {
  const ns = await prisma.nomina.findMany({ where: { companyId: E, ejercicio, mes }, include: { empleado: true }, orderBy: { empleado: { nif: 'asc' } } });
  const suma = (campo: 'brutoDinerario' | 'ssTrabajador' | 'irpf' | 'liquido' | 'ssEmpresa') => r2(ns.reduce((s, n) => s + Number(n[campo]), 0));
  return { n: ns.length, bruto: suma('brutoDinerario'), ss: suma('ssTrabajador'), irpf: suma('irpf'), liquido: suma('liquido'), ssEmpresa: suma('ssEmpresa'), filas: ns };
}

describeBd('importar nominas desde Excel (bloque 7, E3)', () => {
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

  const BIEN = (): Fichero => ({ buffer: xlsx([['Nóminas de octubre'], [], CAB, ...filas('10/2026'), ['TOTAL', '', '', '', '', TOTAL.bruto, TOTAL.ss, TOTAL.irpf, TOTAL.liquido, TOTAL.ssEmpresa]]) });

  it('la vista previa da las cifras del fichero y no escribe nada', async () => {
    const antes = await foto();
    const res = await pedir('importar/vista-previa', BIEN());

    expect(res.status).toBe(200);
    expect(res.body.data.puedeConfirmar).toBe(true);
    expect(res.body.data.resumen).toMatchObject({ filas: 3, validas: 3, conErrores: 0, empleadosNuevos: 3 });
    expect(res.body.data.resumen.totales).toMatchObject({ nominas: 3, brutoDinerario: TOTAL.bruto, ssTrabajador: TOTAL.ss, irpf: TOTAL.irpf, liquido: TOTAL.liquido, ssEmpresa: TOTAL.ssEmpresa });
    expect(await foto()).toEqual(antes);
  });

  it('importar guarda las cifras del fichero, da de alta a los trabajadores nuevos (con tildes y eñes) y no crea asientos', async () => {
    const antes = await foto();
    const res = await pedir('importar', BIEN());

    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ nominasCreadas: 3, nominasSustituidas: 0, empleadosCreados: 3 });
    const mes = await delMes(10);
    expect(mes).toMatchObject({ n: 3, ...TOTAL });
    expect(mes.filas.map((n) => n.estado)).toEqual(['BORRADOR', 'BORRADOR', 'BORRADOR']);
    expect(mes.filas.map((n) => `${n.empleado.nombre} ${n.empleado.apellidos}`).sort()).toEqual(['Begoña Ordóñez Güell', 'Lucía Núñez Ibáñez', 'Marcos Peña Muñoz']);
    expect(await foto()).toEqual({ ...antes, nominas: antes.nominas + 3, empleados: antes.empleados + 3 });
  });

  it('el mismo fichero otra vez no duplica: sustituye las tres y lo dice', async () => {
    const antes = await foto();
    const idsAntes = (await delMes(10)).filas.map((n) => n.id);
    const res = await pedir('importar', BIEN());

    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ nominasCreadas: 0, nominasSustituidas: 3, empleadosCreados: 0 });
    const mes = await delMes(10);
    expect(mes).toMatchObject({ n: 3, ...TOTAL });
    expect(mes.filas.map((n) => n.id)).toEqual(idsAntes);
    expect(await foto()).toEqual(antes);
  });

  it('importar y contabilizar crea un asiento cuadrado por nomina; repetirlo se rechaza sin tocar nada', async () => {
    const res = await pedir('importar', { ...BIEN(), campos: { contabilizar: 'true' } });
    expect(res.status).toBe(201);

    const mes = await delMes(10);
    expect(mes.filas.map((n) => n.estado)).toEqual(['CONTABILIZADA', 'CONTABILIZADA', 'CONTABILIZADA']);
    const asientos = await prisma.journalEntry.findMany({ where: { id: { in: mes.filas.map((n) => n.asientoId as string) } }, include: { lineas: true } });
    expect(asientos).toHaveLength(3);
    for (const a of asientos) {
      expect(a.estado).toBe('POSTED');
      expect(a.fecha.toISOString().slice(0, 10)).toBe('2026-10-31');
      expect(r2(a.lineas.reduce((s, l) => s + Number(l.debe), 0))).toBe(r2(a.lineas.reduce((s, l) => s + Number(l.haber), 0)));
    }
    // Debe de los tres asientos = bruto + Seguridad Social de la empresa.
    expect(r2(asientos.flatMap((a) => a.lineas).reduce((s, l) => s + Number(l.debe), 0))).toBe(r2(TOTAL.bruto + TOTAL.ssEmpresa));

    const antes = await foto();
    const otra = await pedir('importar', { ...BIEN(), campos: { contabilizar: 'true' } });
    expect(otra.status).toBe(400);
    expect(otra.body.message).toMatch(/ya está contabilizada/);
    expect(await foto()).toEqual(antes);
  });

  it.each([
    ['ventas', E, 403, /No tienes permiso para esto en esta empresa/],
    ['solo_lectura', E, 403, /No tienes permiso para esto en esta empresa/],
    ['ajeno', E, 403, /El usuario no tiene acceso a esta empresa/],
    ['admin', OTRA, 403, /El usuario no tiene acceso a esta empresa/],
    ['global', `no-existe-${SUF}`, 404, /Esa empresa no existe/],
  ] as Array<[string, string, number, RegExp]>)('permisos: %s en %s no mira ni importa (%i)', async (quien, empresa, estado, aviso) => {
    const antes = [await foto(E), await foto(OTRA)];
    const fichero = { buffer: hoja(filas('09/2026')) };
    for (const ruta of ['importar/vista-previa', 'importar'] as const) {
      const res = await pedir(ruta, fichero, quien, empresa);
      expect({ ruta, estado: res.status, aviso: res.body?.message }).toEqual({ ruta, estado, aviso: expect.stringMatching(aviso) });
    }
    expect([await foto(E), await foto(OTRA)]).toEqual(antes);
  });

  const con = (cambios: Record<number, Celda>, n = 0) => filas('09/2026').map((f, i) => (i === n ? f.map((c, j) => (j in cambios ? cambios[j] : c)) : f));
  const RECHAZOS: Array<[string, () => Fichero, RegExp]> = [
    ['una nomina que no cuadra', () => ({ buffer: hoja(con({ 8: 1500 })) }), /La nómina no cuadra: el líquido es 1\.500,00 € y devengado menos deducciones da 1\.415,70 €/],
    ['un NIF con la letra mal', () => ({ buffer: hoja(con({ 2: `${NIFS[0].slice(0, 8)}${NIFS[0].endsWith('A') ? 'B' : 'A'}` })) }), /La letra del NIF .* no es correcta/],
    ['el NIF de una sociedad', () => ({ buffer: hoja(con({ 2: 'B10000000' })) }), /es el NIF de una sociedad, no de una persona/],
    ['un mes escrito a la americana (12/31/2026)', () => ({ buffer: hoja(con({ 3: '12/31/2026' })) }), /No entiendo el mes .*12\/31\/2026/],
    ['un importe que no es un numero', () => ({ buffer: hoja(con({ 5: 'mil ochocientos' })) }), /mil ochocientos.* no es un importe/],
    ['un liquido negativo', () => ({ buffer: hoja(con({ 5: 100, 8: -284.3 })) }), /El líquido a percibir es negativo/],
    ['la misma nomina dos veces en el fichero', () => ({ buffer: hoja([...filas('09/2026'), filas('09/2026')[0]]) }), /Está repetida/],
    ['faltan las cabeceras', () => ({ buffer: xlsx(filas('09/2026')) }), /No encuentro la fila de títulos del fichero de nóminas/],
    ['la hoja vacia', () => ({ buffer: xlsx([]) }), /No encuentro la fila de títulos del fichero de nóminas/],
    ['un PDF con nombre de Excel', () => ({ buffer: Buffer.from('%PDF-1.4\n%%EOF\n') }), /El fichero dice ser un Excel pero no lo es/],
    ['un PDF', () => ({ buffer: Buffer.from('%PDF-1.4\n%%EOF\n'), nombre: 'nominas.pdf' }), /El fichero tiene que ser un Excel \(\.xlsx, \.xls\) o un CSV/],
    ['un fichero de 0 bytes', () => ({ buffer: Buffer.alloc(0) }), /El fichero está vacío/],
    ['un mes que no es el indicado al importar', () => ({ buffer: hoja(filas('09/2026')), campos: { ejercicio: '2026', mes: '8' } }), /El mes de la fila \(09\/2026\) no es el indicado al importar \(08\/2026\)/],
  ];
  it.each(RECHAZOS)('se rechaza con 400 y no queda nada a medias: %s', async (_nombre, fichero, aviso) => {
    const antes = await foto();
    const vista = await pedir('importar/vista-previa', fichero());
    // La vista previa nunca da por bueno lo que luego se rechaza.
    expect(vista.status === 400 || vista.body?.data?.necesitaMapeo === true || vista.body?.data?.puedeConfirmar === false).toBe(true);
    expect(await foto()).toEqual(antes);

    const res = await pedir('importar', fichero());
    const texto = JSON.stringify(res.body);
    expect({ estado: res.status, aviso: texto }).toEqual({ estado: 400, aviso: expect.stringMatching(aviso) });
    expect(await foto()).toEqual(antes);
  });

  it('importes en texto con coma («1.800,00») o con punto («1800.00») dan las mismas cifras', async () => {
    for (const [mes, fmt] of [['08/2026', es], ['07/2026', (n: number) => n.toFixed(2)]] as Array<[string, (n: number) => string]>) {
      const res = await pedir('importar', { buffer: hoja(filas(mes).map((f) => comoTexto(f, fmt))) });
      expect(res.status).toBe(201);
      expect(await delMes(Number(mes.slice(0, 2)))).toMatchObject({ n: 3, ...TOTAL });
    }
  });

  // D28: el tope de la subida directa baja a 4 MB (lo que deja pasar el alojamiento).
  it('un fichero de mas de 4 MB se rechaza con 413', async () => {
    const antes = await foto();
    const res = await pedir('importar', { buffer: Buffer.alloc(5 * 1024 * 1024, 65) });
    expect(res.status).toBe(413);
    expect(await foto()).toEqual(antes);
  });

  it('el alta a mano no admite una nomina de 2099 (la referencia para el fallo de mas abajo)', async () => {
    const empleado = await prisma.empleado.findFirstOrThrow({ where: { companyId: E } });
    const res = await request(app)
      .post(`/companies/${E}/nominas`)
      .set('Authorization', `Bearer ${token.contable}`)
      .send({ empleadoId: empleado.id, ejercicio: 2099, mes: 1, brutoDinerario: 1000, ssTrabajador: 60, irpf: 100, liquido: 840, ssEmpresa: 300 });
    expect(res.status).toBe(400);
  });

  // ---------------------------------------------------------------- FALLOS REALES

  // FALLO REAL: con dos filas en «1.800,00» y una en «1200.00», el separador se decide por
  // mayoria (coma) y a la fila con punto se le quita el punto como si fuera de miles: se
  // guarda un bruto de 120.000,00 en vez de 1.200,00, sin error ni aviso, y la nomina
  // «cuadra» porque todos sus importes van multiplicados por 100.
  it('importes mezclados (unas filas con coma y otra con punto): no se guarda nada multiplicado por 100', async () => {
    const datos = filas('06/2026').map((f, i) => comoTexto(f, i === 2 ? (n) => n.toFixed(2) : es));
    const res = await pedir('importar', { buffer: hoja(datos) });
    const guardado = (await delMes(6)).filas.find((n) => n.empleado.nif === NIFS[2]);
    // O se rechaza el fichero, o la nomina de Begoña queda con su bruto de 1.200,00.
    expect(res.status === 400 || (res.status === 201 && Number(guardado?.brutoDinerario) === 1200)).toBe(true);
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
    const vista = await pedir('importar/vista-previa', { buffer: roto() });
    const res = await pedir('importar', { buffer: roto() });
    expect([vista.status, res.status]).toEqual([400, 400]);
    for (const r of [vista, res]) expect(r.body.message).toBe('El fichero está dañado o no es un Excel válido: ábrelo y vuelve a guardarlo.');
    expect(await foto()).toEqual(antes);
  });

  // B7-E3-06 (arreglado): un importe que no cabe en la columna (1e15) pasaba la vista previa
  // con «puedeConfirmar» y al importar respondia 500 «La base de datos ha dado un error
  // inesperado…». Ahora hay un tope en la lectura y es un error de la fila (400).
  it('un importe que no cabe (1e15) es un error de la fila (400), no un 500 de la base de datos', async () => {
    const antes = await foto();
    const datos = filas('05/2026').map((f, i) => (i === 0 ? f.map((c, j) => (j === 5 || j === 8 ? 1e15 : j === 6 || j === 7 ? 0 : c)) : f));
    const vista = await pedir('importar/vista-previa', { buffer: hoja(datos) });
    const res = await pedir('importar', { buffer: hoja(datos) });
    expect({ vistaPuede: vista.body?.data?.puedeConfirmar, estado: res.status }).toEqual({ vistaPuede: false, estado: 400 });
    expect(vista.body.data.filas[0].errores.join(' ')).toMatch(/El importe «1000000000000000» es demasiado grande \(el máximo es 99\.999\.999\.999,99 €\) \(Bruto/);
    expect(await foto()).toEqual(antes);
  });

  it('lo mismo con las filas ya revisadas en pantalla (JSON): 400 con el motivo, no 500', async () => {
    const antes = await foto();
    const fila = { nif: NIFS[0], nombre: 'Lucía', apellidos: 'Núñez Ibáñez', ejercicio: 2026, mes: 5, tipo: 'ORDINARIA', brutoDinerario: 1e15, ssTrabajador: 0, irpf: 0, liquido: 1e15, ssEmpresa: 0 };
    const res = await request(app).post(`/companies/${E}/nominas/importar`).set('Authorization', `Bearer ${token.contable}`).send({ filas: [fila] });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toMatch(/es demasiado grande \(el máximo es 99\.999\.999\.999,99 €\)/);
    expect(await foto()).toEqual(antes);
  });

  // B7-E3-04 (arreglado): un CSV guardado desde Excel en Windows (Windows-1252) se leia como
  // UTF-8 y el trabajador nuevo quedaba como «Bego�a Ord��ez», sin aviso. Ahora se lee
  // como UTF-8 y, si no lo es, como Windows-1252: el nombre se guarda igual en los dos casos.
  it.each([
    ['Windows-1252', 'latin1', 4, '04/2026'],
    ['UTF-8', 'utf8', 5, '03/2026'],
    ['UTF-8 con BOM', 'bom', 6, '02/2026'],
  ] as Array<[string, 'latin1' | 'utf8' | 'bom', number, string]>)('un CSV en %s guarda los nombres con sus tildes y sus eñes', async (_nombre, codificacion, n, mes) => {
    const nuevo = nif(BASE + n);
    const csv = [CAB, ['Begoña', 'Ordóñez Peña', nuevo, mes, 'Mensual', '1200,00', '76,20', '60,00', '1063,80', '360,00']].map((l) => l.join(';')).join('\r\n');
    const buffer = codificacion === 'bom' ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(csv, 'utf8')]) : Buffer.from(csv, codificacion);
    const res = await pedir('importar', { buffer, nombre: 'nominas.csv' });
    expect(res.status).toBe(201);
    const guardado = await prisma.empleado.findFirst({ where: { companyId: E, nif: nuevo } });
    expect(`${guardado?.nombre} ${guardado?.apellidos}`).toBe('Begoña Ordóñez Peña');
  });

  // B7-E3-07 (arreglado): la ruta de nominas admitia 10 MB, pero el 413 decia «el máximo son
  // 4 MB por fichero» (el texto comun a las demas subidas). Ahora dice el limite de esta ruta,
  // en la vista previa y al importar. D28: el limite pasa a 4 MB y 3,5 MB siguen entrando.
  it('el aviso de fichero demasiado grande dice el limite de esta ruta (4 MB, D28)', async () => {
    for (const ruta of ['importar/vista-previa', 'importar'] as const) {
      const res = await pedir(ruta, { buffer: Buffer.alloc(5 * 1024 * 1024, 65) });
      expect(res.status).toBe(413);
      expect(res.body.message).toBe('El fichero pesa demasiado: el máximo son 4 MB por fichero. Divídelo (por ejemplo, un fichero por mes) y súbelo por partes.');
    }
    // 3,5 MB pasan el limite de la subida: lo que falla despues es el contenido, no el peso.
    const pasa = await pedir('importar/vista-previa', { buffer: Buffer.alloc(3.5 * 1024 * 1024, 65), nombre: 'nominas.csv' });
    expect(pasa.status).not.toBe(413);
  });

  // B7-E3-05 (arreglado): el fichero podia traer nominas de un año que el resto de la
  // aplicacion no admite (2099; el alta a mano lo rechaza, ver arriba). Con «contabilizar»
  // creaba el ejercicio y un asiento contabilizado con fecha 31/12/2099, sin aviso.
  it('una nomina de 2099 en el fichero se rechaza igual que en el alta a mano', async () => {
    const antes = await foto();
    const fichero = () => ({ buffer: hoja([filas('12/2099')[0]]), campos: { contabilizar: 'true' } });
    const vista = await pedir('importar/vista-previa', fichero());
    expect(vista.body.data.puedeConfirmar).toBe(false);
    expect(vista.body.data.filas[0].errores.join(' ')).toMatch(/La nómina es de 12\/2099 y ese año no se puede importar \(tiene que estar entre 1990 y \d{4}\)/);
    const res = await pedir('importar', fichero());
    expect(res.status).toBe(400);
    expect(await foto()).toEqual(antes);
  });
});
