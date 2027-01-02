/**
 * D37 (L4): completar el plan contable varias veces a la vez (doble clic) cuando solo hay un nombre que
 * corregir. Todas lo corregían y todas grababan su fila: el rastro contaba varios cambios donde hubo
 * uno. Ahora solo la que lo corrige de verdad deja rastro; las demás responden igual, sin cambios.
 *
 * Por la ruta real. Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, jest } from '@jest/globals';
import { prisma } from '../config/database';
import { BD_DE_PRUEBAS, empresaDePrueba, type EmpresaDePrueba } from './b9-ayuda-ventas';
import { aLaVez } from './d37n-ayuda';

const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

let e: EmpresaDePrueba;
const init = () => e.pide('post', '/accounting/chart-of-accounts/init', {}).then((r) => r);
const la629 = () => prisma.chartOfAccounts.findFirstOrThrow({ where: { companyId: e.id, codigo: '629' }, select: { id: true, nombre: true } });
const filas = () => prisma.auditLog.findMany({ where: { companyId: e.id, action: 'INICIALIZAR_PLAN_CONTABLE' } });

describeBd('D37: completar el plan varias veces a la vez deja un solo rastro', () => {
  beforeAll(async () => {
    e = await empresaDePrueba('d37o-plan', { planContable: true });
  }, 120_000);
  afterEach(() => {
    jest.restoreAllMocks();
  });
  afterAll(async () => {
    await e?.limpiar();
  }, 120_000);

  it.each([
    ['otro nombre', () => 'Nombre cambiado'],
    // Para la base es el mismo texto (no distingue mayúsculas).
    ['el mismo en mayúsculas', (oficial: string) => oficial.toUpperCase()],
  ])('cinco a la vez con un nombre que corregir (%s): una sola fila', async (_caso, cambiado) => {
    const { id, nombre } = await la629();
    const antes = (await filas()).length;
    await prisma.chartOfAccounts.update({ where: { id }, data: { nombre: cambiado(nombre) } });

    const rs = await aLaVez(init, init, init, init, init);
    expect(rs.map((r) => r.status)).toEqual([201, 201, 201, 201, 201]);
    expect((await la629()).nombre).toBe(nombre);
    const nuevas = (await filas()).slice(antes);
    expect(nuevas).toHaveLength(1);
    expect(nuevas[0].meta).toMatchObject({ creadas: 0, renombradas: 1 });
    expect(rs.map((r) => r.body.data.renombradas).sort()).toEqual([0, 0, 0, 0, 1]);
  }, 60_000);
});
