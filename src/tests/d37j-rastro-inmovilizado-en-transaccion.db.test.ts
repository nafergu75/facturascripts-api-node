/**
 * D37 (inmovilizado): el rastro de dar de alta un bien, cambiar su ficha y darlo de baja se
 * graba DENTRO de la transacción de la operación. Antes se escribía después y aparte: si esa
 * escritura fallaba, la ficha quedaba creada, cambiada o de baja sin rastro de quién lo hizo.
 *
 *  A) si el rastro no se puede grabar, la operación se deshace entera y el cliente recibe el error;
 *  B) en el caso normal queda UNA sola fila por operación, con la acción y el detalle de siempre.
 *
 * Por la ruta HTTP real. Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, jest } from '@jest/globals';
import { prisma } from '../config/database';
import * as auditoria from '../services/auditoria.service';
import { BD_DE_PRUEBAS, empresaDePrueba, type EmpresaDePrueba, type Respuesta } from './b9-ayuda-ventas';

const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

const BIEN = { descripcion: 'Torno de mentira', subcuentaBien: '2130001', fechaAlta: '2026-01-01', coste: 3650, coeficiente: 10 };
const ACCIONES = ['INMOVILIZADO_ALTA', 'INMOVILIZADO_CAMBIO', 'INMOVILIZADO_BAJA'];

let e: EmpresaDePrueba;
let userId: string;
let activoId: string;

const filas = (action: string) => prisma.auditLog.findMany({ where: { companyId: e.id, action } });

/** Todo lo que una operación deshecha no puede mover: fichas, cuentas del plan y rastro. */
async function foto() {
  const [activos, cuentas, rastro] = await Promise.all([
    prisma.activoFijo.findMany({ where: { companyId: e.id }, orderBy: { id: 'asc' } }),
    prisma.chartOfAccounts.findMany({ where: { companyId: e.id }, select: { codigo: true, activo: true }, orderBy: { codigo: 'asc' } }),
    prisma.auditLog.count({ where: { companyId: e.id, action: { in: ACCIONES } } }),
  ]);
  // En JSON: los importes que devuelve el cliente llevan una función propia en cada lectura.
  return { activos: JSON.parse(JSON.stringify(activos)), cuentas, rastro };
}

/** Con la grabación del rastro caída (vaya dentro o fuera): 5xx y no ha cambiado nada. */
async function seDeshace(operacion: () => Promise<Respuesta>): Promise<void> {
  const antes = await foto();
  const espias = [
    jest.spyOn(auditoria, 'registrarAuditoriaEnTransaccion').mockRejectedValue(new Error('corte al grabar el rastro')),
    // La de fuera de la transacción se traga el fallo: no graba nada y sigue.
    jest.spyOn(auditoria, 'registrarAuditoria').mockResolvedValue(undefined),
  ];
  const r = await operacion();
  espias.forEach((s) => s.mockRestore());
  expect(await foto()).toEqual(antes);
  expect(r.status).toBeGreaterThanOrEqual(500);
}

describeBd('D37: el rastro del inmovilizado va en la transacción de la operación', () => {
  beforeAll(async () => {
    e = await empresaDePrueba('d37j-inm', { planContable: true });
    userId = (await prisma.membership.findFirstOrThrow({ where: { companyId: e.id }, select: { userId: true } })).userId;
  }, 120_000);

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    await e.limpiar();
  }, 120_000);

  it('alta: sin rastro no quedan ni la ficha ni sus cuentas', async () => {
    await seDeshace(() => e.pide('post', '/inmovilizado', BIEN));
  });

  it('alta: en el caso normal, una sola fila con el bien y su coste', async () => {
    const r = await e.pide('post', '/inmovilizado', BIEN);
    expect(r.status).toBe(201);
    activoId = r.body.data.id;
    const f = await filas('INMOVILIZADO_ALTA');
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ userId, resourceType: 'ActivoFijo', resourceId: activoId });
    expect(f[0].meta).toEqual({ descripcion: BIEN.descripcion, coste: BIEN.coste });
  });

  it('cambio: sin rastro la ficha sigue como estaba y no se crean las cuentas nuevas', async () => {
    await seDeshace(() => e.pide('put', `/inmovilizado/${activoId}`, { descripcion: 'Torno cambiado', subcuentaBien: '2130002', coste: 4000 }));
  });

  it('cambio: en el caso normal, una sola fila con el bien', async () => {
    const r = await e.pide('put', `/inmovilizado/${activoId}`, { descripcion: 'Torno cambiado', subcuentaBien: '2130002', coste: 4000 });
    expect(r.status).toBe(200);
    const f = await filas('INMOVILIZADO_CAMBIO');
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ userId, resourceType: 'ActivoFijo', resourceId: activoId });
    expect(f[0].meta).toEqual({ descripcion: 'Torno cambiado' });
  });

  it('baja: sin rastro el bien sigue de alta', async () => {
    await seDeshace(() => e.pide('post', `/inmovilizado/${activoId}/baja`, { fechaBaja: '2026-03-10' }));
    expect(await prisma.activoFijo.findUniqueOrThrow({ where: { id: activoId } })).toMatchObject({ activo: true, fechaBaja: null });
  });

  it('baja: en el caso normal, una sola fila con la fecha; si se rechaza, ninguna más', async () => {
    const r = await e.pide('post', `/inmovilizado/${activoId}/baja`, { fechaBaja: '2026-03-10' });
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({ id: activoId, activo: false, fechaBaja: '2026-03-10' });
    const f = await filas('INMOVILIZADO_BAJA');
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ userId, resourceType: 'ActivoFijo', resourceId: activoId });
    expect(f[0].meta).toEqual({ fecha: '2026-03-10' });

    expect((await e.pide('post', `/inmovilizado/${activoId}/baja`, { fechaBaja: '2025-12-31' })).status).toBe(400);
    expect(await filas('INMOVILIZADO_BAJA')).toHaveLength(1);
  });
});
