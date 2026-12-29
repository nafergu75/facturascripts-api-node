/**
 * D37 (extractos): la otra importación de movimientos (POST /bancos/cuentas/:id/importar-csv) graba
 * su rastro DENTRO de la transacción que guarda los movimientos, como las de Tesorería. Si el
 * rastro no se puede grabar, no entra ninguno y el error llega al cliente.
 *
 * App real. Necesita MySQL. Datos inventados. Los casos van en orden.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, jest } from '@jest/globals';
import { prisma } from '../config/database';
import { BD_DE_PRUEBAS, empresaDePrueba, type EmpresaDePrueba } from './b9-ayuda-ventas';
import { rastroCaido } from './d37n-ayuda';

const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

let e: EmpresaDePrueba;
let quien = '';
let cuentaId = '';

const CSV = 'fecha;importe;concepto;referencia\n2026-03-02;1.100,10;COBRO UNO;R-1\n2026-03-03;-25,50;COMISION UNO';
const importar = (csv: string) => e.pide('post', `/bancos/cuentas/${cuentaId}/importar-csv`, { csv });
const movimientos = () => prisma.bankMovement.findMany({ where: { companyId: e.id }, orderBy: [{ fecha: 'asc' }, { id: 'asc' }] });
const rastro = () => prisma.auditLog.findMany({ where: { companyId: e.id, action: 'IMPORTAR_EXTRACTO' } });

describeBd('D37: importar un CSV desde Bancos graba su rastro en la transacción', () => {
  beforeAll(async () => {
    e = await empresaDePrueba('d37n-ext');
    quien = (await prisma.membership.findFirstOrThrow({ where: { companyId: e.id }, select: { userId: true } })).userId;
    // IBAN de ejemplo de los manuales (no es la cuenta de nadie).
    cuentaId = (await prisma.bankAccount.create({ data: { companyId: e.id, iban: 'ES9121000418450200051332', subcuentaCodigo: '57200001', bancoNombre: 'Banco Inventado' } })).id;
  }, 120_000);

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    await e.limpiar();
  }, 120_000);

  it('si el rastro no se puede grabar, no entra ningún movimiento', async () => {
    rastroCaido();
    const r = await importar(CSV);
    expect(await movimientos()).toHaveLength(0);
    expect(await rastro()).toHaveLength(0);
    expect(r.status).toBeGreaterThanOrEqual(500);
  }, 60_000);

  it('en el caso normal entran todos, en su orden, y queda una sola fila igual que antes', async () => {
    const r = await importar(CSV);
    expect(r.status).toBe(201);
    const filas = await movimientos();
    expect(filas.map((m) => [m.concepto, Number(m.importe), m.referencia, m.origen])).toEqual([
      ['COBRO UNO', 1100.1, 'R-1', 'csv'],
      ['COMISION UNO', -25.5, null, 'csv'],
    ]);
    expect(r.body.data.importados).toBe(2);
    expect(r.body.data.movimientos.map((m: { id: string }) => m.id)).toEqual(filas.map((m) => m.id));
    const rastros = await rastro();
    expect(rastros).toHaveLength(1);
    expect(rastros[0]).toMatchObject({ userId: quien, resourceType: 'BankAccount', resourceId: cuentaId });
    expect(rastros[0].meta).toEqual({ via: 'csv', importados: 2 });
  }, 60_000);

  it('un CSV con una línea que no se puede leer es un 400 y no deja fila', async () => {
    expect((await importar('2026-03-04;10,00;UNO\nsin fecha;10,00;DOS')).status).toBe(400);
    expect(await movimientos()).toHaveLength(2);
    expect(await rastro()).toHaveLength(1);
  }, 60_000);
});
