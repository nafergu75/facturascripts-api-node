/**
 * Los listados que las pantallas piden por paginas necesitan un orden sin empates: dos facturas de
 * series distintas con la misma fecha y el mismo numero (A-5 y B-5), o dos movimientos del mismo
 * dia, podian salir en dos paginas o en ninguna, porque la base ordena los empates como quiere en
 * cada consulta. El ultimo criterio tiene que ser el id.
 */
const ventas = jest.fn(async (_a?: unknown) => []);
const gastos = jest.fn(async (_a?: unknown) => []);
const movimientos = jest.fn(async (_a?: unknown) => []);
jest.mock('../config/database', () => ({
  prisma: {
    incomeInvoice: { findMany: ventas, count: jest.fn(async () => 0) },
    expenseInvoice: {
      findMany: gastos,
      count: jest.fn(async () => 0),
      groupBy: jest.fn(async () => []),
      aggregate: jest.fn(async () => ({ _sum: {} })),
    },
    movement: { findMany: movimientos },
    legalConfig: { findUnique: jest.fn(async () => null) },
    cobroPago: { findMany: jest.fn(async () => []), groupBy: jest.fn(async () => []) },
    compensacionGasto: { findMany: jest.fn(async () => []), groupBy: jest.fn(async () => []) },
  },
}));

import type { Request, Response } from 'express';
import { movementsController } from '../controllers/movements.controller';
import { expenseInvoicesService } from '../services/expense-invoices.service';
import { incomeInvoicesService } from '../services/income-invoices.service';

type Orden = Array<Record<string, 'asc' | 'desc'>>;
/** El orden de la consulta paginada (la que lleva `skip`). */
const ordenDe = (m: jest.Mock): Orden => {
  const args = m.mock.calls.map((c) => c[0] as { skip?: number; orderBy: Orden }).find((a) => a.skip !== undefined);
  return ([] as Orden).concat(args!.orderBy);
};

beforeEach(() => jest.clearAllMocks());

it('facturas de venta: fecha, numero y, en los empates, el id', async () => {
  await incomeInvoicesService.listar('e1', { skip: 500, take: 500 });
  expect(ordenDe(ventas)).toEqual([{ estadoDocumento: 'asc' }, { fechaEmision: 'desc' }, { numero: 'desc' }, { id: 'desc' }]);
});

it('gastos: fecha, numero y, en los empates, el id', async () => {
  await expenseInvoicesService.listarGastos('e1', { page: '2', limit: '100' } as never);
  expect(ordenDe(gastos)).toEqual([{ fechaEmision: 'desc' }, { numero: 'desc' }, { id: 'desc' }]);
});

it('movimientos antiguos: fecha y, en los empates, el id', async () => {
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() } as unknown as Response;
  await movementsController.list({ companyId: 'e1', params: {}, query: { limit: '200', offset: '200' } } as unknown as Request, res, jest.fn());
  expect(ordenDe(movimientos)).toEqual([{ date: 'desc' }, { id: 'desc' }]);
});
