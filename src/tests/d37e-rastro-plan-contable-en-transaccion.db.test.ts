/**
 * D37 (plan contable): el rastro de crear, cambiar y desactivar una subcuenta (por sus
 * tres puertas: plan de cuentas, plan contable de la empresa y cuenta por línea) y el de
 * cambiar las reglas contables o la longitud de las subcuentas se graba DENTRO de la
 * transacción de la operación. Antes lo escribía el controlador, después y aparte: si
 * esa escritura fallaba, la cuenta quedaba creada o cambiada sin rastro de quién lo hizo.
 *
 *  A) si el rastro no se puede grabar, la operación se deshace entera;
 *  B) en el caso normal queda UNA sola fila por operación, con la acción y el detalle de siempre.
 *
 * INICIALIZAR_PLAN_CONTABLE va igual cuando se pide por su ruta y crea o corrige algo; completar el
 * plan base al listar (o desde un proceso interno) sigue sin dejar rastro.
 *
 * Por la ruta HTTP real. Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, jest } from '@jest/globals';
import { prisma } from '../config/database';
import * as auditoria from '../services/auditoria.service';
import { asegurarPlanContableEmpresa } from '../services/chart-of-accounts.service';
import { BD_DE_PRUEBAS, empresaDePrueba, type EmpresaDePrueba, type Respuesta } from './b9-ayuda-ventas';

const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

let e: EmpresaDePrueba;
let userId: string;

const PLAN = '/accounting/chart-of-accounts';
const SUBCUENTAS = '/plan-contable/subcuentas';
const patch = (ruta: string, cuerpo: object): Promise<Respuesta> => e.pide('patch' as never, ruta, cuerpo);

const ACCIONES = [
  'INICIALIZAR_PLAN_CONTABLE',
  'CREAR_SUBCUENTA',
  'ACTUALIZAR_CUENTA_CONTABLE',
  'CREATE_SUBCUENTA',
  'CREATE_SUBCUENTA_GASTO',
  'UPDATE_SUBCUENTA',
  'DESACTIVAR_SUBCUENTA',
  'UPDATE_REGLAS',
  'UPDATE_LONGITUD_SUBCUENTAS',
];
/** Todo lo que una operación deshecha no puede mover: el plan, las reglas y el rastro. */
async function foto() {
  const [cuentas, reglas, rastro] = await Promise.all([
    prisma.chartOfAccounts.findMany({ where: { companyId: e.id }, select: { codigo: true, nombre: true, activo: true, notas: true }, orderBy: { codigo: 'asc' } }),
    prisma.reglasContables.findUnique({ where: { companyId: e.id }, select: { data: true } }),
    prisma.auditLog.count({ where: { companyId: e.id, action: { in: ACCIONES } } }),
  ]);
  return { cuentas, reglas, rastro };
}
const filas = (action: string, resourceId?: string) => prisma.auditLog.findMany({ where: { companyId: e.id, action, ...(resourceId ? { resourceId } : {}) } });
const comoJson = (v: unknown) => JSON.parse(JSON.stringify(v));

/** Con el rastro roto: 5xx, el rastro se intentó y no ha cambiado nada. */
async function seDeshace(operacion: () => Promise<Respuesta>): Promise<void> {
  const antes = await foto();
  const espia = jest.spyOn(auditoria, 'registrarAuditoriaEnTransaccion').mockRejectedValue(new Error('corte al grabar el rastro'));
  const r = await operacion();
  expect(espia).toHaveBeenCalled();
  expect(r.status).toBeGreaterThanOrEqual(500);
  espia.mockRestore();
  expect(await foto()).toEqual(antes);
}
/** Una sola fila de esa acción para ese recurso, con el usuario real. */
async function unaFila(action: string, resourceId: string | undefined, esperado: object): Promise<void> {
  const f = await filas(action, resourceId);
  expect(f).toHaveLength(1);
  expect(f[0]).toMatchObject({ userId, ...esperado });
}

describeBd('D37: el rastro del plan contable va en la transacción de la operación', () => {
  beforeAll(async () => {
    e = await empresaDePrueba('d37e-plan', { planContable: true });
    userId = (await prisma.membership.findFirstOrThrow({ where: { companyId: e.id }, select: { userId: true } })).userId;
  }, 120_000);

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    await e.limpiar();
  }, 120_000);

  describe('completar el plan base (/accounting/chart-of-accounts/init)', () => {
    const init = () => e.pide('post', `${PLAN}/init`, { gruposAIncluir: [1, 2, 3, 4, 5, 6, 7] });
    const caido = () => {
      const espias = [
        jest.spyOn(auditoria, 'registrarAuditoriaEnTransaccion').mockRejectedValue(new Error('corte al grabar el rastro')),
        jest.spyOn(auditoria, 'registrarAuditoria').mockResolvedValue(undefined),
      ];
      return () => espias.forEach((s) => s.mockRestore());
    };

    it('sin rastro no se crea ni se corrige nada; con él, una fila; y si no hay nada que hacer, ninguna más', async () => {
      const total = await prisma.chartOfAccounts.count({ where: { companyId: e.id } });
      const hoja = await prisma.chartOfAccounts.findFirstOrThrow({ where: { companyId: e.id, grupo: 6, children: { none: {} } }, select: { id: true } });
      await prisma.chartOfAccounts.delete({ where: { id: hoja.id } });
      await prisma.chartOfAccounts.updateMany({ where: { companyId: e.id, codigo: '629' }, data: { nombre: 'Nombre cambiado' } });
      const antes = await foto();
      const restaurar = caido();
      const roto = await init();
      restaurar();
      expect(roto.status).toBe(500);
      expect(await foto()).toEqual(antes);

      const r = await init();
      expect(r.status).toBe(201);
      expect(r.body.data).toEqual({ creadas: 1, renombradas: 1 });
      expect(await prisma.chartOfAccounts.count({ where: { companyId: e.id } })).toBe(total);
      const esperada = { userId, resourceType: 'CHART_OF_ACCOUNTS', resourceId: null, meta: { gruposAIncluir: [1, 2, 3, 4, 5, 6, 7], creadas: 1, renombradas: 1 } };
      expect(await filas('INICIALIZAR_PLAN_CONTABLE')).toEqual([expect.objectContaining(esperada)]);

      expect((await init()).body.data).toEqual({ creadas: 0, renombradas: 0 });
      await asegurarPlanContableEmpresa(e.id);
      expect(await filas('INICIALIZAR_PLAN_CONTABLE')).toHaveLength(1);
    });
  });

  describe('plan de cuentas (/accounting/chart-of-accounts)', () => {
    const alta = { codigo: '62900101', nombre: 'Gastos de oficina', parentCodigo: '629' };
    let id = '';

    it('crear una subcuenta', async () => {
      await seDeshace(() => e.pide('post', PLAN, alta));
      const r = await e.pide('post', PLAN, alta);
      expect(r.status).toBe(201);
      id = r.body.data.cuenta.id;
      await unaFila('CREAR_SUBCUENTA', id, { resourceType: 'CHART_OF_ACCOUNTS', meta: { codigo: '62900101', nombre: 'Gastos de oficina' } });
    });

    it('cambiar una cuenta', async () => {
      const cambio = { nombre: 'Material de oficina' };
      await seDeshace(() => patch(`${PLAN}/${id}`, cambio));
      expect((await patch(`${PLAN}/${id}`, cambio)).status).toBe(200);
      await unaFila('ACTUALIZAR_CUENTA_CONTABLE', id, { resourceType: 'CHART_OF_ACCOUNTS', meta: cambio });
    });
  });

  describe('plan contable de la empresa (/plan-contable/subcuentas)', () => {
    let id = '';

    it('crear una subcuenta', async () => {
      const alta = { codigo: '62900201', nombre: 'Mensajería', cuentaBaseCodigo: '629' };
      await seDeshace(() => e.pide('post', SUBCUENTAS, alta));
      const r = await e.pide('post', SUBCUENTAS, alta);
      expect(r.status).toBe(201);
      id = r.body.data.id;
      await unaFila('CREATE_SUBCUENTA', id, { resourceType: 'SUBCUENTA', meta: comoJson(r.body.data) });
    });

    it('crearla ya desactivada: las dos escrituras van juntas y dejan una sola fila', async () => {
      const alta = { codigo: '62900202', nombre: 'Aparcada', cuentaBaseCodigo: '629', activa: false };
      await seDeshace(() => e.pide('post', SUBCUENTAS, alta));
      const r = await e.pide('post', SUBCUENTAS, alta);
      expect(r.status).toBe(201);
      expect(r.body.data.activa).toBe(false);
      await unaFila('CREATE_SUBCUENTA', r.body.data.id, { meta: { codigo: '62900202', activa: false } });
    });

    it('alta rápida de una subcuenta de gasto', async () => {
      const alta = { cuentaBaseCodigo: '628', nombre: 'Luz del almacén' };
      await seDeshace(() => e.pide('post', `${SUBCUENTAS}/gasto-rapido`, alta));
      const r = await e.pide('post', `${SUBCUENTAS}/gasto-rapido`, alta);
      expect(r.status).toBe(201);
      await unaFila('CREATE_SUBCUENTA_GASTO', r.body.data.id, { resourceType: 'SUBCUENTA', meta: comoJson(r.body.data) });
    });

    it('cambiar una subcuenta', async () => {
      const cambio = { nombre: 'Mensajería y portes' };
      await seDeshace(() => e.pide('put', `${SUBCUENTAS}/${id}`, cambio));
      const r = await e.pide('put', `${SUBCUENTAS}/${id}`, cambio);
      expect(r.status).toBe(200);
      await unaFila('UPDATE_SUBCUENTA', id, { resourceType: 'SUBCUENTA', meta: comoJson(r.body.data) });
    });

    it('desactivar una subcuenta', async () => {
      await seDeshace(() => e.pide('delete', `${SUBCUENTAS}/${id}`));
      expect((await e.pide('delete', `${SUBCUENTAS}/${id}`)).status).toBe(200);
      await unaFila('DESACTIVAR_SUBCUENTA', id, { resourceType: 'SUBCUENTA' });
      expect((await prisma.chartOfAccounts.findUniqueOrThrow({ where: { id } })).activo).toBe(false);
    });
  });

  it('cuenta por línea (/cuentas-linea): crear una subcuenta', async () => {
    const alta = { tipo: 'gasto', madre: '629', nombre: 'Limpieza de la oficina' };
    await seDeshace(() => e.pide('post', '/cuentas-linea', alta));
    const r = await e.pide('post', '/cuentas-linea', alta);
    expect(r.status).toBe(201);
    await unaFila('CREATE_SUBCUENTA', r.body.data.id, { resourceType: 'SUBCUENTA', meta: comoJson(r.body.data) });
  });

  describe('reglas contables (/reglas-contables)', () => {
    it('cambiar las reglas', async () => {
      const cambio = { cuentaVentasPorDefecto: '705' };
      await seDeshace(() => e.pide('put', '/reglas-contables', cambio));
      const r = await e.pide('put', '/reglas-contables', cambio);
      expect(r.status).toBe(200);
      await unaFila('UPDATE_REGLAS', undefined, { resourceType: 'REGLAS_CONTABLES', meta: comoJson(r.body.data) });
    });

    it('cambiar la longitud de las subcuentas', async () => {
      const antes = (await e.pide('get', '/reglas-contables/longitud-subcuentas')).body.data.longitud;
      const nueva = antes === 9 ? 10 : 9;
      await seDeshace(() => e.pide('put', '/reglas-contables/longitud-subcuentas', { longitud: nueva }));
      const r = await e.pide('put', '/reglas-contables/longitud-subcuentas', { longitud: nueva });
      expect(r.status).toBe(200);
      expect(r.body.data.longitud).toBe(nueva);
      await unaFila('UPDATE_LONGITUD_SUBCUENTAS', undefined, { resourceType: 'REGLAS_CONTABLES', meta: { antes: { longitud: antes }, despues: { longitud: nueva } } });
    });
  });
});
