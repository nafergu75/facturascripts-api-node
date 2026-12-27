/**
 * B9-5-15 (comparativo): importar los saldos de un ejercicio anterior
 * (POST /puesta-en-marcha/comparativo) carga PriorYearData sin fila en AuditLog; borrarlo
 * sí la deja. Tiene que quedar quién, de qué ejercicio y cuántas cuentas.
 * App REAL (token con su sesión, empresa de la ruta y authorize). Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { prisma } from '../config/database';
import { BD_DE_PRUEBAS, empresaDePrueba, type EmpresaDePrueba } from './b9-ayuda-ventas';

const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

let e: EmpresaDePrueba;
let idUsuario = '';

const filas = () => prisma.auditLog.findMany({ where: { companyId: e.id, action: 'IMPORTAR_COMPARATIVO' } });
// Un ejercicio ya pasado, sin depender del día.
const EJERCICIO = new Date().getFullYear() - 2;
const CUENTAS = [
  { codigo: '57200000', saldo: 1000 },
  { codigo: '10000000', saldo: -1000 },
];

describeBd('B9-5-15: importar el comparativo de un ejercicio anterior deja rastro', () => {
  beforeAll(async () => {
    e = await empresaDePrueba('b9-5-15-comp', { planContable: true });
    idUsuario = (await prisma.membership.findFirstOrThrow({ where: { companyId: e.id }, select: { userId: true } })).userId;
  }, 120_000);

  afterAll(async () => {
    await e.limpiar();
  }, 120_000);

  it('el comparativo importado queda en AuditLog con empresa, usuario, ejercicio y número de cuentas', async () => {
    const r = await e.pide('post', '/puesta-en-marcha/comparativo', { ejercicio: EJERCICIO, cuentas: CUENTAS });
    expect(r.status).toBe(201);
    expect(await prisma.priorYearData.count({ where: { companyId: e.id, ejercicio: EJERCICIO } })).toBe(1);

    const rastro = await filas();
    expect(rastro).toHaveLength(1);
    expect(rastro[0]).toMatchObject({ companyId: e.id, userId: idUsuario, resourceType: 'PriorYearData', resourceId: String(EJERCICIO) });
    expect(rastro[0].meta).toEqual({ ejercicio: EJERCICIO, parte: 'todo', cuentas: 2 });
  }, 60_000);

  it('un comparativo rechazado (400) no deja fila', async () => {
    const antes = (await filas()).length;
    expect((await e.pide('post', '/puesta-en-marcha/comparativo', { ejercicio: EJERCICIO, cuentas: [] })).status).toBe(400);
    expect((await filas()).length).toBe(antes);
  }, 60_000);
});
