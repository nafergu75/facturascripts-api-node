/**
 * Borrar un cliente o un proveedor con facturas pendientes traídas de la gestoría (PartidaPendiente)
 * las dejaba apuntando a una ficha que ya no existe: no tienen clave foránea y, si el saldo de la
 * subcuenta es 0, tampoco hay apuntes que lo frenen. Tiene que dar 409, como con facturas. Cuentan
 * también las anuladas (deshacer una carga las recupera) y las que solo llevan la subcuenta.
 */
jest.mock('../config/database', () => ({
  prisma: {
    customer: { findFirst: jest.fn(), delete: jest.fn(), findMany: jest.fn(async () => []), count: jest.fn(async () => 0) },
    supplier: { findFirst: jest.fn(), delete: jest.fn() },
    incomeInvoice: { count: jest.fn(async () => 0) },
    expenseInvoice: { count: jest.fn(async () => 0) },
    journalEntryLine: { count: jest.fn(async () => 0) },
    partidaPendiente: { count: jest.fn() },
    $transaction: jest.fn(async () => undefined),
  },
}));

import { prisma } from '../config/database';
import { clientesService } from '../services/clientes.service';
import { proveedoresService } from '../services/proveedores.service';

const bd = prisma as unknown as Record<string, Record<string, jest.Mock>> & { $transaction: jest.Mock };
const CLIENTE = { id: 'c1', companyId: 'e1', nombreFiscal: 'Cliente', nifCif: 'B1', subcuenta430: '43000001', activo: true };

beforeEach(() => {
  bd.$transaction.mockClear();
  bd.customer.findFirst.mockResolvedValue(CLIENTE);
  bd.supplier.findFirst.mockResolvedValue({ id: 'p1', companyId: 'e1', nombreFiscal: 'Proveedor', nifCif: 'B2', subcuenta400: '40000001', subcuenta410: null, activo: true });
  bd.partidaPendiente.count.mockReset().mockResolvedValue(2);
});

it('cliente con partidas traídas: 409 y no se borra', async () => {
  await expect(clientesService.remove('e1', 'c1')).rejects.toMatchObject({ statusCode: 409, details: { partidas: 2 } });
  expect(bd.partidaPendiente.count).toHaveBeenCalledWith({ where: { companyId: 'e1', OR: [{ customerId: 'c1' }, { subcuenta: { in: ['43000001'] } }] } });
  expect(bd.$transaction).not.toHaveBeenCalled();
});

it('proveedor con partidas traídas: 409 y no se borra', async () => {
  await expect(proveedoresService.remove('e1', 'p1')).rejects.toMatchObject({ statusCode: 409, details: { partidas: 2 } });
  expect(bd.partidaPendiente.count).toHaveBeenCalledWith({ where: { companyId: 'e1', OR: [{ supplierId: 'p1' }, { subcuenta: { in: ['40000001'] } }] } });
  expect(bd.$transaction).not.toHaveBeenCalled();
});

it('sin partidas, facturas ni apuntes, el cliente se borra', async () => {
  bd.partidaPendiente.count.mockResolvedValue(0);
  await clientesService.remove('e1', 'c1');
  expect(bd.$transaction).toHaveBeenCalledTimes(1);
});

it('a uno ya desactivado no se le dice que lo desactive', async () => {
  await expect(clientesService.remove('e1', 'c1')).rejects.toThrow(/Desactívalo/);
  bd.customer.findFirst.mockResolvedValue({ ...CLIENTE, activo: false });
  await expect(clientesService.remove('e1', 'c1')).rejects.toThrow(/Ya está desactivado/);
  await expect(clientesService.remove('e1', 'c1')).rejects.not.toThrow(/Desactívalo/);
  await expect(proveedoresService.remove('e1', 'p1')).rejects.toThrow(/Puedes desactivarlo/);
  const p = await bd.supplier.findFirst();
  bd.supplier.findFirst.mockResolvedValue({ ...p, activo: false });
  await expect(proveedoresService.remove('e1', 'p1')).rejects.toThrow(/Ya está desactivado/);
});

it('el listado tiene un orden fijo aunque muchos se dieran de alta a la vez (si no, al paginar se repiten o faltan)', async () => {
  await clientesService.list('e1', { limit: '200' });
  expect(bd.customer.findMany.mock.calls[0][0].orderBy).toEqual([{ createdAt: 'desc' }, { id: 'desc' }]);
});
