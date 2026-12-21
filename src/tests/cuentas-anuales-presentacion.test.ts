/**
 * ARI-07: solo se anota como presentada la ultima version de las cuentas de un
 * ejercicio cerrado.
 */
jest.mock('../config/database', () => ({
  prisma: {
    annualAccounts: { findUnique: jest.fn(), update: jest.fn(async ({ data }: { data: Record<string, unknown> }) => ({ id: 'a1', ...data })) },
    journalEntry: { count: jest.fn(async () => 0) },
  },
  connectDatabase: jest.fn(),
  disconnectDatabase: jest.fn(),
}));
jest.mock('../services/fiscalYears.service', () => ({
  ...jest.requireActual('../services/fiscalYears.service'),
  fiscalYearsService: { obtener: jest.fn() },
}));

import { prisma } from '../config/database';
import { fiscalYearsService } from '../services/fiscalYears.service';
import { annualAccountsService } from '../services/annualAccountsService';

const db = prisma as unknown as { annualAccounts: Record<'findUnique' | 'update', jest.Mock>; journalEntry: { count: jest.Mock } };

describe('registrarPresentacion', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (fiscalYearsService.obtener as jest.Mock).mockResolvedValue({ id: 'fy1', companyId: 'c1', label: '2025', fechaInicio: '2025-01-01', fechaFin: '2025-12-31', estado: 'CLOSED' });
  });

  it('P1 una version antigua -> 409', async () => {
    db.annualAccounts.findUnique.mockResolvedValue({ id: 'a1', fiscalYearId: 'fy1', status: 'READY', isLatestVersion: false, version: 1 });
    await expect(annualAccountsService.registrarPresentacion('a1', { filedAt: '2026-05-10' })).rejects.toMatchObject({ statusCode: 409 });
    expect(db.annualAccounts.update).not.toHaveBeenCalled();
  });

  it('P2 ejercicio abierto (sin asientos de cierre) -> 409', async () => {
    (fiscalYearsService.obtener as jest.Mock).mockResolvedValue({ id: 'fy1', companyId: 'c1', label: '2025', fechaInicio: '2025-01-01', fechaFin: '2025-12-31', estado: 'OPEN' });
    db.annualAccounts.findUnique.mockResolvedValue({ id: 'a1', fiscalYearId: 'fy1', status: 'READY', isLatestVersion: true, version: 2 });
    await expect(annualAccountsService.registrarPresentacion('a1', { filedAt: '2026-05-10' })).rejects.toMatchObject({ statusCode: 409 });
    expect(db.annualAccounts.update).not.toHaveBeenCalled();
  });

  it('P3 ultima version de un ejercicio cerrado: se anota', async () => {
    db.annualAccounts.findUnique.mockResolvedValue({ id: 'a1', fiscalYearId: 'fy1', status: 'READY', isLatestVersion: true, version: 2 });
    const r = await annualAccountsService.registrarPresentacion('a1', { filedAt: '2026-05-10', registryEntryNumber: '77' });
    expect(r).toEqual(expect.objectContaining({ status: 'FILED', filedAt: '2026-05-10', registryEntryNumber: '77' }));
  });
});
