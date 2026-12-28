/**
 * B9-5-11: quitar el control de cuadre de bancos previo al cierre (o subir la tolerancia)
 * no dejaba fila en AuditLog: el cierre posterior sí se audita, pero no constaba que antes
 * se desactivó el control ni quién lo hizo. Tiene que quedar con el antes y el después.
 * D14: desde entonces la ruta es del administrador de la empresa y el margen va de 0 a 5 euros
 * (por eso el margen de la prueba es 2 y no 500); lo fija d14-cuadre-config-solo-admin.db.test.ts.
 * App REAL (token con su sesión, empresa de la ruta y authorize). Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, jest } from '@jest/globals';
import { prisma } from '../config/database';
import { BD_DE_PRUEBAS, empresaDePrueba, type EmpresaDePrueba } from './b9-ayuda-ventas';

const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

let e: EmpresaDePrueba;
let idUsuario = '';

const rastro = () => prisma.auditLog.findMany({ where: { companyId: e.id, action: 'UPDATE_CIERRE_CONFIG' }, orderBy: { timestamp: 'asc' } });

describeBd('B9-5-11: cambiar el control de cuadre de bancos previo al cierre deja rastro', () => {
  beforeAll(async () => {
    e = await empresaDePrueba('b9-5-11');
    idUsuario = (await prisma.membership.findFirstOrThrow({ where: { companyId: e.id }, select: { userId: true } })).userId;
  }, 120_000);

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    await e.limpiar();
  }, 120_000);

  it('desactivar el control queda con el antes y el después (sin fila previa: los valores por defecto)', async () => {
    const r = await e.pide('put', '/cuadre-bancos/config', { exigirCuadreBancos: false });
    expect(r.status).toBe(200);
    expect(r.body.data).toEqual({ exigirCuadreBancos: false, toleranciaCuadre: 0.01 });

    const filas = await rastro();
    expect(filas).toHaveLength(1);
    expect(filas[0]).toMatchObject({ companyId: e.id, userId: idUsuario, resourceType: 'CIERRE_CONFIG', resourceId: e.id });
    expect(filas[0].meta).toEqual({
      antes: { exigirCuadreBancos: true, toleranciaCuadre: 0.01 },
      despues: { exigirCuadreBancos: false, toleranciaCuadre: 0.01 },
    });
  }, 60_000);

  it('subir la tolerancia también queda, con lo que había', async () => {
    const r = await e.pide('put', '/cuadre-bancos/config', { toleranciaCuadre: 2 });
    expect(r.status).toBe(200);
    expect((await rastro()).pop()?.meta).toEqual({
      antes: { exigirCuadreBancos: false, toleranciaCuadre: 0.01 },
      despues: { exigirCuadreBancos: false, toleranciaCuadre: 2 },
    });
  }, 60_000);

  it('un cuerpo rechazado (400) no deja fila', async () => {
    const antes = (await rastro()).length;
    expect((await e.pide('put', '/cuadre-bancos/config', { exigirCuadreBancos: 'no' })).status).toBe(400);
    expect((await rastro()).length).toBe(antes);
  }, 60_000);

  it('si la lectura del «antes» falla, el cambio se hace igual y queda su fila', async () => {
    const real = prisma.companyCierreConfig.findUnique.bind(prisma.companyCierreConfig);
    let lecturas = 0;
    // Solo falla la primera lectura (la del rastro); la del servicio sigue su camino.
    jest.spyOn(prisma.companyCierreConfig, 'findUnique').mockImplementation(((args: Parameters<typeof real>[0]) => {
      lecturas += 1;
      if (lecturas === 1) return Promise.reject(new Error('lectura caída')) as never;
      return real(args);
    }) as never);
    const r = await e.pide('put', '/cuadre-bancos/config', { exigirCuadreBancos: true, toleranciaCuadre: 0.01 });
    expect(r.status).toBe(200);
    expect(r.body.data).toEqual({ exigirCuadreBancos: true, toleranciaCuadre: 0.01 });
    expect((await rastro()).pop()?.meta).toMatchObject({ despues: { exigirCuadreBancos: true, toleranciaCuadre: 0.01 } });
  }, 60_000);
});
