/**
 * Bloque 7, tanda C (C3): ids de OTRA empresa en nominas y trabajadores, por la app
 * REAL (token de login, sesion de la BD, companyScope y authorize). Necesita MySQL.
 *
 * Dos empresas sembradas, A y B, y un administrador de A que NO entra en B. Una fila
 * por relacion: empleadoId, /nominas/:id, los nominaIds de contabilizar, anular, pagar
 * y anular el pago, la cuenta y el cargo del banco con que se paga, los documentos y
 * /empleados/:id. Nunca responde 2xx, nada cambia en A ni en B y la respuesta no
 * lleva datos de B.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { randomBytes } from 'crypto';
import request from 'supertest';
import { app } from '../app';
import { prisma } from '../config/database';
import { authService } from '../services/auth.service';
import { asegurarPlanContableEmpresa } from '../services/chart-of-accounts.service';
import { crearEmpleado } from '../services/empleados.service';
import { contabilizarNominas, crearNomina } from '../services/nominas.service';
import { letraNif } from '../utils/nif';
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
const A = `c3nom-a-${SUFIJO}`;
const B = `c3nom-b-${SUFIJO}`;
const EMAIL = `c3nom-${SUFIJO}@test.local`;
const CONTRASENA = randomBytes(18).toString('base64url');
/** Lo que solo sabe B: si sale en una respuesta a A, es una fuga. */
const SECRETO = `SECRETOB${SUFIJO}`;
const nif = (n: number) => `${String(n).padStart(8, '0')}${letraNif(n)}`;
const NIF_B = nif(71000002);
const IBAN_B = 'ES7921000813610123456789';

let token = '';
const ids = {
  empleadoA: '',
  nominaABorrador: '',
  nominaAContabilizada: '',
  empleadoB: '',
  nominaBBorrador: '',
  nominaBContabilizada: '',
  nominaBPagada: '',
  documentoB: '',
  cuentaB: '',
  cargoB: '',
};

type Metodo = 'get' | 'post' | 'put' | 'patch' | 'delete';
const pedir = (metodo: Metodo, ruta: string, cuerpo?: unknown) => {
  const r = request(app)[metodo](`/companies/${A}${ruta}`).set('Authorization', `Bearer ${token}`);
  return cuerpo === undefined ? r : r.send(cuerpo as object);
};

/** Todo lo de nominas de las dos empresas, para comparar antes y despues. */
async function foto(): Promise<string> {
  const empresas = { companyId: { in: [A, B] } };
  const porId = { orderBy: { id: 'asc' as const } };
  return JSON.stringify({
    empleados: await prisma.empleado.findMany({ where: empresas, ...porId }),
    nominas: await prisma.nomina.findMany({ where: empresas, ...porId }),
    seguros: await prisma.liquidacionSS.findMany({ where: empresas, ...porId }),
    documentos: await prisma.documentoArchivo.findMany({ where: empresas, ...porId }),
    cuentas: await prisma.bankAccount.findMany({ where: empresas, ...porId }),
    movimientos: await prisma.bankMovement.findMany({ where: empresas, ...porId }),
    asientos: await prisma.journalEntry.findMany({ where: empresas, ...porId }),
    lineas: await prisma.journalEntryLine.findMany({ where: empresas, ...porId }),
    plan: await prisma.chartOfAccounts.findMany({ where: empresas, ...porId }),
  });
}

function sinDatosDeB(texto: string) {
  expect(texto).not.toContain(SECRETO);
  expect(texto).not.toContain(NIF_B);
  expect(texto).not.toContain(IBAN_B);
  expect(texto).not.toContain(B);
}

const importes = { brutoDinerario: 1000, ssTrabajador: 60, irpf: 100, liquido: 840, ssEmpresa: 300 };

// nombre | metodo | ruta | cuerpo | estado esperado | aviso esperado
type Fila = [string, Metodo, () => string, (() => unknown) | undefined, number, RegExp];
const RELACIONES: Fila[] = [
  // Trabajadores.
  ['trabajador de B: verlo', 'get', () => `/empleados/${ids.empleadoB}`, undefined, 404, /Trabajador no encontrado/],
  ['trabajador de B: cambiarlo', 'put', () => `/empleados/${ids.empleadoB}`, () => ({ nombre: 'Cambiado desde A' }), 404, /Trabajador no encontrado/],
  ['trabajador de B: darlo de baja', 'post', () => `/empleados/${ids.empleadoB}/baja`, () => ({ fechaBaja: '2026-06-30' }), 404, /Trabajador no encontrado/],
  ['trabajador de B: borrarlo', 'delete', () => `/empleados/${ids.empleadoB}`, undefined, 404, /Trabajador no encontrado/],
  ['trabajador de B: hacerle una nomina en A (empleadoId)', 'post', () => '/nominas', () => ({ empleadoId: ids.empleadoB, ejercicio: 2026, mes: 5, ...importes }), 400, /El trabajador no existe en esta empresa/],
  // Nominas por id.
  ['nomina de B: verla', 'get', () => `/nominas/${ids.nominaBBorrador}`, undefined, 404, /Nómina no encontrada/],
  ['nomina de B: cambiarla', 'put', () => `/nominas/${ids.nominaBBorrador}`, () => ({ observaciones: 'Cambiada desde A' }), 404, /Nómina no encontrada/],
  ['nomina de B: borrarla', 'delete', () => `/nominas/${ids.nominaBBorrador}`, undefined, 404, /Nómina no encontrada/],
  // nominaIds.
  ['nominaIds de B: contabilizar', 'post', () => '/nominas/periodos/2026/4/contabilizar', () => ({ nominaIds: [ids.nominaBBorrador] }), 400, /1 nómina\(s\) que no son de .* en esta empresa/],
  ['nominaIds de A y de B mezcladas: contabilizar (ni la de A)', 'post', () => '/nominas/periodos/2026/4/contabilizar', () => ({ nominaIds: [ids.nominaABorrador, ids.nominaBBorrador] }), 400, /1 nómina\(s\) que no son de .* en esta empresa/],
  ['nominaIds de B: anular la contabilizacion', 'post', () => '/nominas/periodos/2026/3/anular', () => ({ nominaIds: [ids.nominaBContabilizada] }), 400, /Alguna de las nóminas indicadas no es de .* en esta empresa/],
  ['nominaIds de B: anular y dejar anulada una en borrador', 'post', () => '/nominas/periodos/2026/4/anular', () => ({ nominaIds: [ids.nominaBBorrador], dejarAnuladas: true }), 400, /Alguna de las nóminas indicadas no es de .* en esta empresa/],
  ['nominaIds de B: pagar', 'post', () => '/nominas/periodos/2026/3/pago', () => ({ nominaIds: [ids.nominaBContabilizada], caja: true }), 400, /1 nómina\(s\) que no son de .* en esta empresa/],
  ['nominaIds de B: anular el pago', 'post', () => '/nominas/periodos/2026/2/pago/anular', () => ({ nominaIds: [ids.nominaBPagada] }), 400, /Alguna de las nóminas indicadas no es de .* en esta empresa/],
  // Medio de pago de B para pagar lo de A.
  ['cuenta bancaria de B: pagar con ella las nominas de A', 'post', () => '/nominas/periodos/2026/3/pago', () => ({ cuentaBancariaId: ids.cuentaB, fecha: '2026-03-31' }), 400, /La cuenta bancaria no existe en esta empresa/],
  ['cargo del banco de B: pagar con el las nominas de A', 'post', () => '/nominas/periodos/2026/3/pago', () => ({ movimientoId: ids.cargoB }), 404, /Movimiento bancario no encontrado/],
  ['cuenta bancaria de B: pagar con ella los seguros sociales de A', 'post', () => '/nominas/seguros-sociales/2026/3/pago', () => ({ cuentaBancariaId: ids.cuentaB, fecha: '2026-04-30' }), 400, /La cuenta bancaria no existe en esta empresa/],
  ['cargo del banco de B: pagar con el los seguros sociales de A', 'post', () => '/nominas/seguros-sociales/2026/3/pago', () => ({ movimientoId: ids.cargoB }), 404, /Movimiento bancario no encontrado/],
  ['cuenta bancaria de B: pagar con ella el 111 de A', 'post', () => '/nominas/retenciones/2026/1T/pago', () => ({ cuentaBancariaId: ids.cuentaB, fecha: '2026-04-20' }), 400, /La cuenta bancaria no existe en esta empresa/],
  ['cargo del banco de B: pagar con el el 111 de A', 'post', () => '/nominas/retenciones/2026/1T/pago', () => ({ movimientoId: ids.cargoB }), 404, /Movimiento bancario no encontrado/],
  ['cargo del banco de B: sugerencias de pago de nominas', 'get', () => `/nominas/conciliacion/sugerencias?movimientoId=${ids.cargoB}`, undefined, 404, /Movimiento bancario no encontrado/],
  // Documentos.
  ['documento de nominas de B: descargarlo', 'get', () => `/nominas/documentos/${ids.documentoB}/descargar`, undefined, 404, /Documento no encontrado/],
  ['documento de nominas de B: anularlo', 'delete', () => `/nominas/documentos/${ids.documentoB}`, undefined, 404, /Documento no encontrado/],
];

describeBd('nominas y trabajadores: ids de otra empresa (bloque 7, C3)', () => {
  beforeAll(async () => {
    for (const id of [A, B]) {
      await prisma.company.create({ data: { id, name: `Empresa ${id}`, fsBaseUrl: '', fsApiKeyEnc: '', isActive: true } });
      await prisma.legalConfig.create({ data: { companyId: id, denominacion: `Empresa ${id} SL`, nif: 'B10000000' } });
      await asegurarPlanContableEmpresa(id);
    }
    const nomina = async (companyId: string, empleadoId: string, mes: number) => (await crearNomina(companyId, { empleadoId, ejercicio: 2026, mes, ...importes })).id;

    // A: un trabajador, una nomina contabilizada en marzo (para llegar al medio de pago) y otra en borrador en abril.
    ids.empleadoA = (await crearEmpleado(A, { nif: nif(71000001), nombre: 'Ana', apellidos: 'De A' })).id;
    ids.nominaAContabilizada = await nomina(A, ids.empleadoA, 3);
    await contabilizarNominas(A, 2026, 3);
    ids.nominaABorrador = await nomina(A, ids.empleadoA, 4);
    // La fila de los seguros sociales de marzo ya existe: pagar la crea si falta, y la foto lo notaria.
    await prisma.liquidacionSS.create({ data: { companyId: A, ejercicio: 2026, mes: 3, tipo: 'NORMAL', fechaCargoPrevista: '2026-04-30' } as never });

    // B: lo que A no debe poder tocar ni ver.
    ids.empleadoB = (await crearEmpleado(B, { nif: NIF_B, nombre: `Berta ${SECRETO}`, apellidos: 'De B' })).id;
    ids.nominaBPagada = await nomina(B, ids.empleadoB, 2);
    await contabilizarNominas(B, 2026, 2);
    await prisma.nomina.update({ where: { id: ids.nominaBPagada }, data: { estado: 'PAGADA', asientoPagoId: `pago-${SUFIJO}` } });
    ids.nominaBContabilizada = await nomina(B, ids.empleadoB, 3);
    await contabilizarNominas(B, 2026, 3);
    ids.nominaBBorrador = await nomina(B, ids.empleadoB, 4);
    ids.documentoB = (
      await prisma.documentoArchivo.create({
        data: { companyId: B, tipo: 'nomina', fecha: '2026-03-31', mes: 3, trimestre: 1, anio: 2026, archivoNombre: `nomina-${SECRETO}.pdf`, archivoTipo: 'application/pdf', archivoTamanio: 10, archivoPath: `nominas/${B}/x.pdf`, archivoHash: SECRETO, nominaId: ids.nominaBContabilizada, estado: 'activo' },
      })
    ).id;
    ids.cuentaB = (await prisma.bankAccount.create({ data: { companyId: B, iban: IBAN_B, bancoNombre: `Banco ${SECRETO}`, subcuentaCodigo: '5720001' } })).id;
    ids.cargoB = (await prisma.bankMovement.create({ data: { companyId: B, cuentaBancariaId: ids.cuentaB, fecha: '2026-03-31', importe: -840, concepto: `Nominas ${SECRETO}`, origen: 'csv' } })).id;

    await prisma.user.create({ data: { email: EMAIL, passwordHash: await hashPassword(CONTRASENA), memberships: { create: { companyId: A, role: 'admin' } } } });
    token = (await authService.login({ email: EMAIL, password: CONTRASENA })).token;
  });

  afterAll(async () => {
    const empresas = { companyId: { in: [A, B] } };
    const usuarios = (await prisma.user.findMany({ where: { email: EMAIL }, select: { id: true } })).map((u) => u.id);
    await prisma.auditLog.deleteMany({ where: { OR: [{ userId: { in: usuarios } }, empresas] } });
    await prisma.user.deleteMany({ where: { id: { in: usuarios } } });
    await prisma.documentoArchivo.deleteMany({ where: empresas });
    await prisma.liquidacionSS.deleteMany({ where: empresas });
    await prisma.nomina.deleteMany({ where: empresas });
    await prisma.empleado.deleteMany({ where: empresas });
    await prisma.bankMovement.deleteMany({ where: empresas });
    await prisma.bankAccount.deleteMany({ where: empresas });
    await prisma.journalEntry.deleteMany({ where: empresas });
    await prisma.chartOfAccounts.deleteMany({ where: empresas });
    await prisma.legalConfig.deleteMany({ where: empresas });
    await prisma.company.deleteMany({ where: { id: { in: [A, B] } } });
  });

  it('el administrador de A entra en A, ve a su trabajador, y no entra en B', async () => {
    const propio = await pedir('get', `/empleados/${ids.empleadoA}`);
    expect(propio.status).toBe(200);
    expect(propio.body.data).toMatchObject({ id: ids.empleadoA, nombre: 'Ana' });
    const enB = await request(app).get(`/companies/${B}/empleados/${ids.empleadoB}`).set('Authorization', `Bearer ${token}`);
    expect(enB.status).toBe(403);
    expect(enB.text).not.toContain(SECRETO);
  });

  it('lo sembrado esta como hace falta: A con una nomina contabilizada y otra en borrador; B con las tres', async () => {
    const estado = async (id: string) => (await prisma.nomina.findUniqueOrThrow({ where: { id } })).estado;
    expect([await estado(ids.nominaAContabilizada), await estado(ids.nominaABorrador)]).toEqual(['CONTABILIZADA', 'BORRADOR']);
    expect([await estado(ids.nominaBPagada), await estado(ids.nominaBContabilizada), await estado(ids.nominaBBorrador)]).toEqual(['PAGADA', 'CONTABILIZADA', 'BORRADOR']);
  });

  it.each(RELACIONES)('%s', async (_nombre, metodo, ruta, cuerpo, estado, aviso) => {
    const antes = await foto();
    const res = await pedir(metodo, ruta(), cuerpo?.());

    expect({ estado: res.status, aviso: res.body?.message ?? res.body?.error }).toEqual({ estado, aviso: expect.stringMatching(aviso) });
    sinDatosDeB(res.text);
    expect(await foto()).toBe(antes);
  });

  it('nomina de B: enlazarle un PDF subido desde A (nominaId)', async () => {
    const antes = await foto();
    const res = await request(app)
      .post(`/companies/${A}/nominas/periodos/2026/4/documentos`)
      .set('Authorization', `Bearer ${token}`)
      .field('tipo', 'nomina')
      .field('nominaId', ids.nominaBBorrador)
      .attach('archivo', Buffer.from('%PDF-1.4\n1 0 obj\n<< >>\nendobj\ntrailer\n<< >>\n%%EOF\n'), { filename: 'recibo.pdf', contentType: 'application/pdf' });

    expect({ estado: res.status, aviso: res.body?.message }).toEqual({ estado: 404, aviso: expect.stringMatching(/Nómina no encontrada/) });
    sinDatosDeB(res.text);
    expect(await foto()).toBe(antes);
  });

  describe('filtros con un id de B: responden, pero vacios', () => {
    it('la vista previa de asientos con nominaIds de B no trae ninguno (y sin el filtro trae el de A)', async () => {
      const antes = await foto();
      const ajena = await pedir('get', `/nominas/periodos/2026/4/asiento-preview?nominaIds=${ids.nominaBBorrador}`);
      expect(ajena.status).toBe(200);
      expect(ajena.body.data.asientos).toEqual([]);
      sinDatosDeB(ajena.text);
      const propia = await pedir('get', `/nominas/periodos/2026/4/asiento-preview?nominaIds=${ids.nominaABorrador}`);
      expect(propia.body.data.asientos).toHaveLength(1);
      expect(await foto()).toBe(antes);
    });

    it('los listados de A (nominas, trabajadores, documentos, periodo) no traen nada de B', async () => {
      for (const ruta of ['/nominas?ejercicio=2026', '/empleados', '/nominas/documentos?ejercicio=2026', '/nominas/periodos/2026/3', '/nominas/periodos/2026/3/documentos', '/nominas/informes/coste?ejercicio=2026&agrupar=empleado']) {
        const res = await pedir('get', ruta);
        expect({ ruta, estado: res.status }).toEqual({ ruta, estado: 200 });
        sinDatosDeB(res.text);
        for (const id of [ids.empleadoB, ids.nominaBBorrador, ids.nominaBContabilizada, ids.nominaBPagada, ids.documentoB]) expect(res.text).not.toContain(id);
      }
    });
  });
});
