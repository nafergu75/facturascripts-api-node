/**
 * D37: el rastro de confirmar la primera alta de un tercero sin el plan de la gestoría
 * (ALTA_SIN_PLAN_ANTERIOR) y el de borrar un comparativo (BORRAR_COMPARATIVO) se graban
 * DENTRO de la transacción de la operación. Antes se escribían después y aparte: si esa
 * escritura fallaba, la marca quedaba puesta (o el comparativo, borrado) sin rastro.
 *
 *  A) si el rastro no se puede grabar, la operación se deshace entera y el cliente recibe el error;
 *  B) en el caso normal queda UNA sola fila, con la acción y el detalle de siempre; si no hay
 *     nada que hacer, ninguna.
 *
 * Por las rutas reales. Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, jest } from '@jest/globals';
import { randomBytes } from 'crypto';
import express from 'express';
import request from 'supertest';
import { prisma } from '../config/database';
import { errorMiddleware } from '../middleware/error.middleware';
import { exigirPlanAnterior } from '../middleware/planAnterior.middleware';
import puestaEnMarchaRoutes from '../routes/puestaEnMarcha.routes';
import * as auditoria from '../services/auditoria.service';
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

const E = `d37j-alta-${Date.now()}${randomBytes(3).toString('hex')}`;
const USUARIO = 'u-d37j';

function app() {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => {
    req.user = { userId: USUARIO, email: 'admin@test.local', roles: ['admin'], companies: [E], rolesPorEmpresa: { [E]: ['admin'] }, sesionVerificada: true } as never;
    req.companyId = E;
    next();
  });
  // La misma comprobación que llevan las rutas de alta; detrás, un alta de mentira.
  a.post('/alta', exigirPlanAnterior, (_req, res) => {
    res.status(201).json({ data: 'alta' });
  });
  a.use('/puesta-en-marcha', puestaEnMarchaRoutes);
  a.use(errorMiddleware);
  return a;
}
type Respuesta = { status: number; body: any };
const alta = (cuerpo: object): Promise<Respuesta> => request(app()).post('/alta').send(cuerpo).then((x) => ({ status: x.status, body: x.body }));
const borrar = (ejercicio: number): Promise<Respuesta> => request(app()).delete(`/puesta-en-marcha/comparativo/${ejercicio}`).then((x) => ({ status: x.status, body: x.body }));
const filas = (action: string) => prisma.auditLog.findMany({ where: { companyId: E, action } });

/** Todo lo que una operación deshecha no puede mover. En JSON: los importes llevan una función propia en cada lectura. */
async function foto(): Promise<unknown> {
  const datos = await Promise.all([
    prisma.reglasContables.findMany({ where: { companyId: E }, select: { data: true } }),
    prisma.priorYearData.findMany({ where: { companyId: E }, orderBy: { id: 'asc' } }),
    prisma.auditLog.count({ where: { companyId: E } }),
  ]);
  return JSON.parse(JSON.stringify(datos));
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

describeBd('D37: el rastro del alta sin plan anterior y del comparativo va en la transacción', () => {
  beforeAll(async () => {
    await prisma.company.create({ data: { id: E, name: `Empresa ${E}`, fsBaseUrl: '', fsApiKeyEnc: '', isActive: true } });
    await prisma.legalConfig.create({ data: { companyId: E, denominacion: `Empresa ${E} SL`, nif: 'B10000000', pais: 'ES' } });
    await prisma.reglasContables.create({ data: { companyId: E, data: { longitudSubcuentas: 10 } } });
    await prisma.priorYearData.create({ data: { companyId: E, ejercicio: 2024, estado: 'CONFIRMADO', observaciones: 'Importado el 01/01/2026', datosJSON: '{}' } });
  }, 120_000);

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    await prisma.auditLog.deleteMany({ where: { companyId: E } });
    await borrarEmpresas([E]);
  }, 120_000);

  it('alta sin el plan de la gestoría: sin rastro no queda la marca ni sigue el alta', async () => {
    await seDeshace(() => alta({ confirmarSinPlanAnterior: true }));
  });

  it('alta sin el plan de la gestoría: con rastro, una fila con la marca; la siguiente ya no deja otra', async () => {
    // Sin confirmar, 409 y ninguna fila.
    expect((await alta({})).status).toBe(409);
    expect(await filas('ALTA_SIN_PLAN_ANTERIOR')).toHaveLength(0);

    expect((await alta({ confirmarSinPlanAnterior: true })).status).toBe(201);
    const { data } = await prisma.reglasContables.findUniqueOrThrow({ where: { companyId: E } });
    const f = await filas('ALTA_SIN_PLAN_ANTERIOR');
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ userId: USUARIO, resourceType: 'ReglasContables', resourceId: E });
    expect(f[0].meta).toEqual({ userId: USUARIO, fecha: expect.any(String) });
    expect(data).toEqual({ longitudSubcuentas: 10, altaSinPlanAnterior: f[0].meta });

    expect((await alta({ confirmarSinPlanAnterior: true })).status).toBe(201);
    expect(await filas('ALTA_SIN_PLAN_ANTERIOR')).toHaveLength(1);
  });

  it('borrar el comparativo: sin rastro sigue ahí', async () => {
    await seDeshace(() => borrar(2024));
  });

  it('borrar el comparativo: con rastro, una fila; si no había ninguno, ninguna', async () => {
    const previo = await prisma.priorYearData.findFirstOrThrow({ where: { companyId: E, ejercicio: 2024 } });
    const r = await borrar(2024);
    expect(r.status).toBe(200);
    expect(r.body.data).toEqual({ borrado: true });
    const f = await filas('BORRAR_COMPARATIVO');
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ userId: USUARIO, resourceType: 'PriorYearData', resourceId: previo.id });
    expect(f[0].meta).toEqual({ ejercicio: 2024, observaciones: 'Importado el 01/01/2026' });

    expect((await borrar(2024)).body.data).toEqual({ borrado: false });
    expect(await filas('BORRAR_COMPARATIVO')).toHaveLength(1);
  });
});
