/**
 * B8-PLAN-01. Dos primeras operaciones a la vez en una empresa recién creada sembraban
 * el plan de cuentas las dos: la segunda chocaba con el índice único (empresa, código)
 * y la petición acababa en 500. Lo destapó la batería en b8-dup-05 (una de cada varias).
 * Datos ficticios (el repositorio es público).
 */
import { prisma } from '../config/database';
import { asegurarPlanContableEmpresa } from '../services/chart-of-accounts.service';
import { borrarEmpresas } from './b7-c1-limpieza';

const E = `b8-plan-01-${Date.now()}`;

beforeAll(async () => {
  await prisma.company.create({ data: { id: E, name: 'Plan a la vez SL', fsBaseUrl: 'http://localhost:8080', fsApiKeyEnc: 'k' } });
});

afterAll(async () => {
  await borrarEmpresas([E]);
  await prisma.$disconnect();
});

describe('B8-PLAN-01 · sembrar el plan de cuentas dos veces a la vez', () => {
  it('ninguna de las llamadas falla y cada cuenta queda una sola vez', async () => {
    const r = await Promise.allSettled([
      asegurarPlanContableEmpresa(E),
      asegurarPlanContableEmpresa(E),
      asegurarPlanContableEmpresa(E),
    ]);
    expect(r.map((x) => x.status)).toEqual(['fulfilled', 'fulfilled', 'fulfilled']);

    const cuentas = await prisma.chartOfAccounts.findMany({ where: { companyId: E }, select: { codigo: true, parentId: true, id: true } });
    expect(new Set(cuentas.map((c) => c.codigo)).size).toBe(cuentas.length);
    expect(cuentas.length).toBeGreaterThan(100);
    // Ningún hijo apunta a un padre que no existe.
    const ids = new Set(cuentas.map((c) => c.id));
    expect(cuentas.filter((c) => c.parentId && !ids.has(c.parentId))).toEqual([]);
  });

  it('una llamada posterior no crea nada', async () => {
    expect((await asegurarPlanContableEmpresa(E)).creadas).toBe(0);
  });
});
