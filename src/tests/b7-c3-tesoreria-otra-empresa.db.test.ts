/**
 * Bloque 7, tanda C (C3): ids de OTRA empresa en tesoreria y bancos, por la app REAL
 * (token de login, sesion de la BD, companyScope y authorize). Necesita MySQL.
 *
 * Dos empresas sembradas, A y B, y un administrador de A que NO entra en B. Una fila
 * por relacion: desde /companies/A/... se manda el id de una cuenta, un movimiento, una
 * categoria o un asiento de B. Nunca responde 2xx, nada cambia en A ni en B (foto de
 * las tablas antes y despues) y la respuesta no lleva datos de B.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { randomBytes } from 'crypto';
import request from 'supertest';
import { app } from '../app';
import { prisma } from '../config/database';
import { authService } from '../services/auth.service';
import { asegurarPlanContableEmpresa } from '../services/chart-of-accounts.service';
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
const A = `c3tes-a-${SUFIJO}`;
const B = `c3tes-b-${SUFIJO}`;
const EMAIL = `c3tes-${SUFIJO}@test.local`;
const CONTRASENA = randomBytes(18).toString('base64url');
/** Lo que solo sabe B: si sale en una respuesta a A, es una fuga. */
const SECRETO = `SECRETOB${SUFIJO}`;
const IBAN_B = 'ES7921000813610123456789';
const IBAN_A = 'ES9121000418450200051332';

let token = '';
/** Ids sembrados: los de B son los que A no debe poder tocar. */
const ids = {
  cuentaA: '',
  movA: '',
  catA: '',
  cuentaB: '',
  movB: '',
  movBDesglosado: '',
  movBConciliado: '',
  catB: '',
  asientoB: '',
};

type Metodo = 'get' | 'post' | 'put' | 'patch' | 'delete';
const pedir = (metodo: Metodo, ruta: string, cuerpo?: unknown) => {
  const r = request(app)[metodo](`/companies/${A}${ruta}`).set('Authorization', `Bearer ${token}`);
  return cuerpo === undefined ? r : r.send(cuerpo as object);
};

/** Todo lo de tesoreria de las dos empresas, para comparar antes y despues. */
async function foto(): Promise<string> {
  const empresas = { companyId: { in: [A, B] } };
  const porId = { orderBy: { id: 'asc' as const } };
  const movimientos = await prisma.bankMovement.findMany({ where: empresas, ...porId });
  return JSON.stringify({
    cuentas: await prisma.bankAccount.findMany({ where: empresas, ...porId }),
    movimientos,
    partes: await prisma.bankMovementSplit.findMany({ where: { movementId: { in: movimientos.map((m) => m.id) } }, ...porId }),
    categorias: await prisma.treasuryCategory.findMany({ where: empresas, ...porId }),
    reglas: await prisma.treasuryCategoryRule.findMany({ where: empresas, ...porId }),
    asientos: await prisma.journalEntry.findMany({ where: empresas, ...porId }),
    lineas: await prisma.journalEntryLine.findMany({ where: empresas, ...porId }),
    pagos: await prisma.invoicePayment.findMany({ where: empresas, ...porId }),
  });
}

/** La respuesta no lleva nada de B: ni su marca, ni su IBAN, ni su empresa. */
function sinDatosDeB(texto: string) {
  expect(texto).not.toContain(SECRETO);
  expect(texto).not.toContain(IBAN_B);
  expect(texto).not.toContain(B);
}

const DOS_PARTES = [{ importe: -20 }, { importe: -30 }];

// nombre | metodo | ruta | cuerpo | estado esperado | aviso esperado
type Fila = [string, Metodo, () => string, (() => unknown) | undefined, number, RegExp];
const RELACIONES: Fila[] = [
  ['cuenta bancaria de B: cambiar su subcuenta 572', 'put', () => `/treasury/bank-accounts/${ids.cuentaB}/subcuenta`, () => ({ subcuentaCodigo: '5720009' }), 404, /Cuenta bancaria no encontrada/],
  ['cuenta bancaria de B: listar sus movimientos', 'get', () => `/treasury/bank-accounts/${ids.cuentaB}/movements`, undefined, 404, /Cuenta bancaria no encontrada/],
  ['cuenta bancaria de B: subirle un extracto', 'post', () => `/treasury/bank-accounts/${ids.cuentaB}/statements`, () => ({ contenidoCSV: 'fecha;importe;concepto\n2026-03-01;10,00;Colado desde A' }), 404, /Cuenta bancaria no encontrada/],
  ['cuenta bancaria de B: importarle un CSV (bancos)', 'post', () => `/bancos/cuentas/${ids.cuentaB}/importar-csv`, () => ({ csv: 'fecha;importe;concepto\n2026-03-01;10,00;Colado desde A' }), 400, /Cuenta bancaria no encontrada/],
  ['cuenta bancaria de B: su extracto', 'get', () => `/extractos/cuentas/${ids.cuentaB}/extracto`, undefined, 404, /Cuenta bancaria no encontrada/],
  ['cuenta bancaria de B: su extracto en CSV', 'get', () => `/extractos/cuentas/${ids.cuentaB}/extracto.csv`, undefined, 404, /Cuenta bancaria no encontrada/],
  ['cuenta bancaria de B: revision contra la contabilidad', 'get', () => `/extractos/cuentas/${ids.cuentaB}/revision?ejercicio=2026`, undefined, 404, /Cuenta bancaria no encontrada/],
  ['movimiento de B: conciliarlo contra una cuenta (tesoreria)', 'post', () => `/treasury/movements/${ids.movB}/reconcile`, () => ({ tipoOrigen: 'cuenta', origenId: '629' }), 400, /Movimiento bancario no encontrado/],
  ['movimiento de B: conciliarlo contra una cuenta (bancos)', 'post', () => `/bancos/movimientos/${ids.movB}/conciliar-cuenta`, () => ({ subcuenta: '629' }), 400, /Movimiento bancario no encontrado/],
  ['movimiento de B: conciliarlo con un asiento de B', 'post', () => `/treasury/movements/${ids.movB}/reconcile`, () => ({ tipoOrigen: 'asiento', origenId: ids.asientoB }), 404, /Movimiento bancario no encontrado/],
  ['asiento de B: conciliar con el un movimiento de A', 'post', () => `/treasury/movements/${ids.movA}/reconcile`, () => ({ tipoOrigen: 'asiento', origenId: ids.asientoB }), 404, /Asiento no encontrado/],
  ['movimiento de B: sus propuestas de conciliacion', 'get', () => `/treasury/movements/${ids.movB}/propuestas`, undefined, 404, /Movimiento bancario no encontrado/],
  ['movimiento conciliado de B: deshacer (tesoreria)', 'post', () => `/treasury/movements/${ids.movBConciliado}/unreconcile`, () => ({}), 404, /Movimiento bancario no encontrado/],
  ['movimiento conciliado de B: deshacer (bancos)', 'post', () => `/bancos/movimientos/${ids.movBConciliado}/desconciliar-cuenta`, () => ({}), 400, /Movimiento bancario no encontrado/],
  ['categoria de B como madre de una nueva de A', 'post', () => '/treasury/categorias', () => ({ nombre: 'Hija colada', tipo: 'GASTO', parentId: ids.catB }), 404, /Categoría no encontrada/],
  ['categoria de B: cambiarla', 'patch', () => `/treasury/categorias/${ids.catB}`, () => ({ nombre: 'Cambiada desde A', activa: false }), 404, /Categoría no encontrada/],
  ['categoria de B: borrarla', 'delete', () => `/treasury/categorias/${ids.catB}`, undefined, 404, /Categoría no encontrada/],
  ['movimiento de B: ponerle una categoria de A', 'put', () => `/treasury/movimientos/${ids.movB}/categoria`, () => ({ categoriaId: ids.catA }), 404, /Movimiento no encontrado/],
  ['categoria de B: ponersela a un movimiento de A', 'put', () => `/treasury/movimientos/${ids.movA}/categoria`, () => ({ categoriaId: ids.catB }), 404, /Categoría no encontrada/],
  ['movimiento de B: aplicar su categoria a los parecidos', 'post', () => `/treasury/movimientos/${ids.movB}/similares`, () => ({ recordar: true }), 404, /Movimiento no encontrado/],
  ['movimiento de B: marcarlo como ignorado', 'put', () => `/treasury/movimientos/${ids.movB}/ignorado`, () => ({ ignorado: true }), 404, /Movimiento no encontrado/],
  ['movimiento de B: desglosarlo', 'put', () => `/treasury/movimientos/${ids.movB}/desglose`, () => ({ partes: DOS_PARTES }), 404, /Movimiento no encontrado/],
  ['categoria de B: en una parte del desglose de un movimiento de A', 'put', () => `/treasury/movimientos/${ids.movA}/desglose`, () => ({ partes: [{ importe: -20, categoriaId: ids.catB }, { importe: -30 }] }), 404, /Categoría no encontrada/],
  ['movimiento desglosado de B: deshacer su desglose', 'delete', () => `/treasury/movimientos/${ids.movBDesglosado}/desglose`, undefined, 404, /Movimiento no encontrado/],
];

describeBd('tesoreria y bancos: ids de otra empresa (bloque 7, C3)', () => {
  beforeAll(async () => {
    for (const id of [A, B]) {
      await prisma.company.create({ data: { id, name: `Empresa ${id}`, fsBaseUrl: '', fsApiKeyEnc: '', isActive: true } });
      await asegurarPlanContableEmpresa(id);
    }
    const mov = (companyId: string, cuentaBancariaId: string, concepto: string, extra: Record<string, unknown> = {}) =>
      prisma.bankMovement.create({ data: { companyId, cuentaBancariaId, fecha: '2026-03-10', importe: -50, concepto, origen: 'csv', ...extra }, select: { id: true } });

    ids.cuentaA = (await prisma.bankAccount.create({ data: { companyId: A, iban: IBAN_A, bancoNombre: 'Banco de A', subcuentaCodigo: '5720001' } })).id;
    ids.catA = (await prisma.treasuryCategory.create({ data: { companyId: A, tipo: 'GASTO', nombre: 'Gastos de A', color: '#64748b' } })).id;
    ids.movA = (await mov(A, ids.cuentaA, 'Pago de A')).id;

    ids.cuentaB = (await prisma.bankAccount.create({ data: { companyId: B, iban: IBAN_B, bancoNombre: `Banco ${SECRETO}`, subcuentaCodigo: '5720001' } })).id;
    ids.catB = (await prisma.treasuryCategory.create({ data: { companyId: B, tipo: 'GASTO', nombre: `Categoria ${SECRETO}`, color: '#64748b' } })).id;
    ids.movB = (await mov(B, ids.cuentaB, `Pago ${SECRETO}`, { categoriaId: ids.catB })).id;
    // Otro igual sin categoria: es el «parecido» que /similares cambiaria si la empresa no se mirase.
    await mov(B, ids.cuentaB, `Pago ${SECRETO}`);
    ids.movBDesglosado = (await mov(B, ids.cuentaB, `Desglosado ${SECRETO}`)).id;
    await prisma.bankMovementSplit.createMany({
      data: [
        { movementId: ids.movBDesglosado, importe: -20, categoriaId: ids.catB },
        { movementId: ids.movBDesglosado, importe: -30 },
      ],
    });
    ids.asientoB = (
      await prisma.journalEntry.create({
        data: {
          companyId: B,
          fecha: new Date('2026-03-10T00:00:00Z'),
          numeroAsiento: `AJUSTE-${SUFIJO}`,
          descripcion: `Asiento ${SECRETO}`,
          origen: 'AJUSTE_MANUAL',
          estado: 'POSTED',
          lineas: {
            create: [
              { companyId: B, accountCode: '629', accountName: 'Otros servicios', debe: 50, haber: 0 },
              { companyId: B, accountCode: '5720001', accountName: 'Banco', debe: 0, haber: 50 },
            ],
          },
        },
      })
    ).id;
    ids.movBConciliado = (await mov(B, ids.cuentaB, `Conciliado ${SECRETO}`, { conciliado: true, referencia: `asiento:${ids.asientoB}` })).id;

    await prisma.user.create({ data: { email: EMAIL, passwordHash: await hashPassword(CONTRASENA), memberships: { create: { companyId: A, role: 'admin' } } } });
    token = (await authService.login({ email: EMAIL, password: CONTRASENA })).token;
  });

  afterAll(async () => {
    const empresas = { companyId: { in: [A, B] } };
    const usuarios = (await prisma.user.findMany({ where: { email: EMAIL }, select: { id: true } })).map((u) => u.id);
    await prisma.auditLog.deleteMany({ where: { OR: [{ userId: { in: usuarios } }, empresas] } });
    await prisma.user.deleteMany({ where: { id: { in: usuarios } } });
    await prisma.treasuryCategoryRule.deleteMany({ where: empresas });
    await prisma.bankMovement.deleteMany({ where: empresas });
    await prisma.treasuryCategory.deleteMany({ where: empresas });
    await prisma.bankAccount.deleteMany({ where: empresas });
    await prisma.journalEntry.deleteMany({ where: empresas });
    await prisma.chartOfAccounts.deleteMany({ where: empresas });
    await prisma.company.deleteMany({ where: { id: { in: [A, B] } } });
  });

  it('el administrador de A entra en A y no en B (si no, las filas de abajo no probarian nada)', async () => {
    const enA = await pedir('get', '/treasury/bank-accounts');
    expect(enA.status).toBe(200);
    expect(JSON.stringify(enA.body)).toContain(ids.cuentaA);
    const enB = await request(app).get(`/companies/${B}/treasury/bank-accounts`).set('Authorization', `Bearer ${token}`);
    expect(enB.status).toBe(403);
    sinDatosDeB(enB.text.replace(B, ''));
  });

  it.each(RELACIONES)('%s', async (_nombre, metodo, ruta, cuerpo, estado, aviso) => {
    const antes = await foto();
    const res = await pedir(metodo, ruta(), cuerpo?.());

    expect({ estado: res.status, aviso: res.body?.message ?? res.body?.error }).toEqual({ estado, aviso: expect.stringMatching(aviso) });
    sinDatosDeB(res.text);
    expect(await foto()).toBe(antes);
  });

  describe('filtros con un id de B: responden, pero vacios', () => {
    // Aqui el 200 es lo correcto: el filtro se suma al de la empresa y no encuentra nada.
    it.each([
      ['movimientos de tesoreria por cuenta de B', () => `/treasury/movimientos?cuentaId=${ids.cuentaB}`, 'items'],
      ['movimientos de tesoreria por categoria de B', () => `/treasury/movimientos?categoriaId=${ids.catB}`, 'items'],
      ['movimientos de tesoreria: ignorados por cuenta de B', () => `/treasury/movimientos?estado=ignorados&cuentaId=${ids.cuentaB}`, 'items'],
      ['movimientos de bancos por cuenta de B', () => `/bancos/movimientos?cuentaId=${ids.cuentaB}`, ''],
    ] as Array<[string, () => string, string]>)('%s', async (_nombre, ruta, campo) => {
      const antes = await foto();
      const res = await pedir('get', ruta());

      expect(res.status).toBe(200);
      expect(campo ? res.body.data[campo] : res.body.data).toEqual([]);
      sinDatosDeB(res.text);
      expect(await foto()).toBe(antes);
    });

    it('sin el filtro, A ve su movimiento (el filtro vacio de arriba no es una lista siempre vacia)', async () => {
      const res = await pedir('get', `/treasury/movimientos?cuentaId=${ids.cuentaA}`);
      expect(res.body.data.items.map((m: { id: string }) => m.id)).toEqual([ids.movA]);
      const bancos = await pedir('get', `/bancos/movimientos?cuentaId=${ids.cuentaA}`);
      expect(bancos.body.data.map((m: { id: string }) => m.id)).toEqual([ids.movA]);
    });
  });
});
