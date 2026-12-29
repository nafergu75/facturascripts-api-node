/**
 * B8-CIE-03: anotar el rechazo (REJECTED) de un expediente de legalizacion no
 * pisa la fecha en que se presento ni sus datos de registro: solo cambia el estado.
 */
jest.mock('../config/database', () => {
  // D37: el cambio y su rastro van en una transaccion; aqui la transaccion es el mismo cliente simulado.
  const prisma: Record<string, unknown> = {
    legalBook: { findFirst: jest.fn(async () => ({ id: 'b1' })), findMany: jest.fn(async () => []), updateMany: jest.fn(async () => ({ count: 1 })) },
    legalizationPackage: {
      findFirst: jest.fn(async () => null),
      findUnique: jest.fn(),
      updateMany: jest.fn(async () => ({ count: 1 })),
      findUniqueOrThrow: jest.fn(async () => ({ id: 'p1' })),
    },
    auditLog: { create: jest.fn(async () => ({})) },
    $queryRaw: jest.fn(async () => [{ estado: 'CLOSED' }]), // el bloqueo de la fila del ejercicio
    $transaction: jest.fn(async (fn: (tx: unknown) => unknown) => fn(prisma)),
  };
  return { prisma };
});
jest.mock('../services/fiscalYears.service', () => ({
  fiscalYearsService: { obtener: jest.fn(async () => ({ id: 'fy1', companyId: 'c1', label: '2026', estado: 'CLOSED' })) },
}));
jest.mock('../services/registroMercantil.helpers', () => ({ guardarArtefacto: jest.fn(), leerArtefacto: jest.fn() }));

import { prisma } from '../config/database';
import { legalizationService } from '../services/legalizationService';

const db = prisma as unknown as {
  legalBook: Record<'findFirst' | 'updateMany', jest.Mock>;
  legalizationPackage: Record<'findFirst' | 'findUnique' | 'updateMany', jest.Mock>;
};
const datosDelUpdate = () => (db.legalizationPackage.updateMany.mock.calls[0][0] as { data: Record<string, unknown> }).data;

describe('B8-CIE-03 rechazo de un expediente de legalización', () => {
  beforeEach(() => jest.clearAllMocks());

  it('REJECTED sin fecha solo cambia el estado: no toca filedAt ni los datos de registro', async () => {
    db.legalizationPackage.findUnique.mockResolvedValue({
      id: 'p1', companyId: 'c1', fiscalYearId: 'fy1', status: 'FILED', filedAt: '2027-02-01', registryOffice: 'Valencia', registryEntryNumber: '1/2027/123', csv: 'CSV1',
    });
    await legalizationService.actualizarPresentacion('p1', { status: 'REJECTED' });
    expect(datosDelUpdate()).toEqual({ status: 'REJECTED' });
    // Los libros vuelven a «Generado», como antes.
    expect(db.legalBook.updateMany).toHaveBeenCalledWith({ where: { fiscalYearId: 'fy1', status: 'FILED' }, data: { status: 'GENERATED' } });
  });

  it('REJECTED tampoco guarda una fecha que venga en la petición', async () => {
    db.legalizationPackage.findUnique.mockResolvedValue({ id: 'p1', companyId: 'c1', fiscalYearId: 'fy1', status: 'FILED', filedAt: '2027-02-01' });
    await legalizationService.actualizarPresentacion('p1', { status: 'REJECTED', filedAt: '2027-03-09', registryOffice: 'Otro' });
    expect(datosDelUpdate()).toEqual({ status: 'REJECTED' });
  });

  // Guarda: presentar sigue guardando la fecha y los datos de registro.
  it('FILED guarda la fecha y los datos de registro', async () => {
    db.legalizationPackage.findUnique.mockResolvedValue({ id: 'p1', companyId: 'c1', fiscalYearId: 'fy1', status: 'CREATED', createdAt: new Date('2027-01-10') });
    await legalizationService.actualizarPresentacion('p1', { status: 'FILED', filedAt: '2027-02-01', registryOffice: 'Valencia', registryEntryNumber: '1/2027/123', csvJustificante: 'CSV1' });
    expect(datosDelUpdate()).toEqual({ status: 'FILED', filedAt: '2027-02-01', registryOffice: 'Valencia', registryEntryNumber: '1/2027/123', csv: 'CSV1' });
  });
});
