/**
 * D37 (comparativo): importar los saldos de un ejercicio anterior (POST /puesta-en-marcha/comparativo)
 * graba su rastro (IMPORTAR_COMPARATIVO) DENTRO de la transacción que los guarda. Si el rastro no se
 * puede grabar, los saldos no se guardan (o siguen los que había) y el error llega al cliente.
 *
 * App real. Necesita MySQL. Datos inventados. Los casos van en orden.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, jest } from '@jest/globals';
import { prisma } from '../config/database';
import { confirmarComparativo } from '../services/puestaEnMarcha/puestaEnMarcha.service';
import { BD_DE_PRUEBAS, empresaDePrueba, type EmpresaDePrueba } from './b9-ayuda-ventas';
import { rastroCaido } from './d37n-ayuda';

const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

const EJERCICIO = 2024;
const cuentas = (importe: number) => [
  { codigo: '57200000', nombre: 'Banco', saldo: importe },
  { codigo: '10000000', nombre: 'Capital', saldo: -importe },
];

let e: EmpresaDePrueba;
let quien = '';
const importar = (importe: number) => e.pide('post', '/puesta-en-marcha/comparativo', { ejercicio: EJERCICIO, cuentas: cuentas(importe) });
const guardado = async () => (await prisma.priorYearData.findMany({ where: { companyId: e.id } })).map((d) => JSON.parse(d.datosJSON ?? '{}').cuentas?.map((c: { saldo: number }) => c.saldo));
const rastro = () => prisma.auditLog.findMany({ where: { companyId: e.id, action: 'IMPORTAR_COMPARATIVO' } });

describeBd('D37: importar el comparativo graba su rastro en la transacción', () => {
  beforeAll(async () => {
    e = await empresaDePrueba('d37n-comp', { planContable: true });
    quien = (await prisma.membership.findFirstOrThrow({ where: { companyId: e.id }, select: { userId: true } })).userId;
  }, 120_000);

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    await e.limpiar();
  }, 120_000);

  it('si el rastro no se puede grabar, el comparativo no se guarda', async () => {
    rastroCaido();
    const r = await importar(1000);
    expect(await guardado()).toEqual([]);
    expect(await rastro()).toHaveLength(0);
    expect(r.status).toBeGreaterThanOrEqual(500);
  }, 60_000);

  it('en el caso normal se guarda y queda una sola fila igual que antes', async () => {
    const r = await importar(1000);
    expect([r.status, r.body.data?.cuentas?.length]).toEqual([201, 2]);
    expect(await guardado()).toEqual([[-1000, 1000]]);
    const filas = await rastro();
    expect(filas).toHaveLength(1);
    expect(filas[0]).toMatchObject({ userId: quien, resourceType: 'PriorYearData', resourceId: String(EJERCICIO) });
    expect(filas[0].meta).toEqual({ ejercicio: EJERCICIO, parte: 'todo', cuentas: 2 });
  }, 60_000);

  it('al sustituirlo sin rastro, sigue el que había', async () => {
    rastroCaido();
    expect((await importar(2000)).status).toBeGreaterThanOrEqual(500);
    expect(await guardado()).toEqual([[-1000, 1000]]);
    expect(await rastro()).toHaveLength(1);
  }, 60_000);

  it('sin usuario (uso interno) se guarda igual y no deja fila', async () => {
    await confirmarComparativo(e.id, { cuentas: cuentas(3000) }, { ejercicio: EJERCICIO });
    expect(await guardado()).toEqual([[-3000, 3000]]);
    expect(await rastro()).toHaveLength(1);
  }, 60_000);
});
