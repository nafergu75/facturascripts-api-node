/**
 * SOB-05: al contabilizar una factura, el enganche ya no guarda el JSON antiguo
 * en el almacen (facturas/{ingresos|gastos}/{YYYY-MM}/{numero}.json). Nadie lo
 * leia y la clave no llevaba la empresa: dos empresas con la misma serie y
 * numero se pisaban el fichero y el resumen mensual. El asiento se sigue creando.
 */
jest.mock('../config/database', () => ({
  prisma: {
    incomeInvoice: {
      findUnique: jest.fn(async () => ({
        id: 'f1',
        numeroCompleto: 'A-1',
        estadoDocumento: 'FINAL',
        customer: { id: 'cli1' },
        lineas: [{ id: 'l1' }],
        baseTotal: 100,
        fechaEmision: new Date('2026-03-01'),
      })),
    },
    expenseInvoice: { findUnique: jest.fn(async () => ({ id: 'g1', numeroCompleto: 'G-1' })) },
  },
}));
jest.mock('../utils/storage', () => ({ putObject: jest.fn(async () => undefined) }));
jest.mock('../services/chart-of-accounts.service', () => ({ asegurarPlanContableEmpresa: jest.fn(async () => undefined) }));
const auditoria: Array<{ action: string; meta?: Record<string, unknown> }> = [];
jest.mock('../services/auditoria.service', () => ({
  registrarAuditoria: jest.fn(async (log: { action: string; meta?: Record<string, unknown> }) => {
    auditoria.push(log);
  }),
}));
jest.mock('../config/logger', () => ({ logger: { warn: jest.fn(), info: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

import { putObject } from '../utils/storage';
import { AccountingEngineController } from '../controllers/accounting-engine.controller';
import { AccountingHooksService } from '../services/accounting-hooks.service';

beforeEach(() => {
  auditoria.length = 0;
  (putObject as jest.Mock).mockClear();
});

it('venta: crea el asiento y no escribe el JSON de archivado en el almacen', async () => {
  const contabilizar = jest
    .spyOn(AccountingEngineController.prototype, 'contabilizarFacturaIngreso')
    .mockResolvedValueOnce({ journalEntryId: 'as1', estado: 'POSTED', advertencias: [] } as never);

  const r = await new AccountingHooksService().onIncomeInvoiceConfirmed('c1', 'f1');

  expect(contabilizar).toHaveBeenCalledWith('c1', 'f1', 'AUTO');
  expect(r).toEqual({ contabilizada: true, journalEntryId: 'as1' });
  expect(putObject).not.toHaveBeenCalled();
  expect(auditoria).toEqual([expect.objectContaining({ action: 'HOOK_INCOME_INVOICE_CONFIRMED_SUCCESS' })]);
  expect(auditoria[0].meta).not.toHaveProperty('archivado');
});

it('compra: crea el asiento y no escribe el JSON de archivado en el almacen', async () => {
  const contabilizar = jest
    .spyOn(AccountingEngineController.prototype, 'contabilizarFacturaGasto')
    .mockResolvedValueOnce({ journalEntryId: 'as2', estado: 'POSTED' } as never);

  await new AccountingHooksService().onExpenseInvoiceConfirmed('c1', 'g1');

  expect(contabilizar).toHaveBeenCalledWith('c1', 'g1', 'AUTO');
  expect(putObject).not.toHaveBeenCalled();
  expect(auditoria).toEqual([expect.objectContaining({ action: 'HOOK_EXPENSE_INVOICE_CONFIRMED_SUCCESS' })]);
  expect(auditoria[0].meta).not.toHaveProperty('archivado');
});
