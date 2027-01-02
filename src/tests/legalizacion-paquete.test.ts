/**
 * ARI-02: el ZIP de libros devuelve la huella SHA-256 de cada libro (la que se
 * comprueba en el programa de legalizacion de los Registradores) y no incluye
 * libros sin PDF (SIN_DATOS / ERROR).
 */
jest.mock('../config/database', () => {
  // D37: el cambio y su rastro van en una transaccion; aqui la transaccion es el mismo cliente simulado.
  const prisma: Record<string, unknown> = {
    legalBook: { findMany: jest.fn(), updateMany: jest.fn(async () => ({ count: 1 })) },
    legalizationPackage: {
      create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => ({ id: 'p1', createdAt: new Date('2027-01-10T10:00:00Z'), ...data })),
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
jest.mock('../services/registroMercantil.helpers', () => ({
  leerArtefacto: jest.fn(async () => Buffer.from('pdf')),
  guardarArtefacto: jest.fn(async () => 'zip'),
}));
jest.mock('../utils/zip', () => {
  const real = jest.requireActual('../utils/zip');
  return { ...real, crearZip: jest.fn(real.crearZip) };
});

import { prisma } from '../config/database';
import { legalizationService } from '../services/legalizationService';
import { crearZip } from '../utils/zip';

const legalBook = (prisma as unknown as { legalBook: Record<'findMany' | 'updateMany', jest.Mock> }).legalBook;

describe('legalizationService.crearPaquete', () => {
  beforeEach(() => jest.clearAllMocks());

  it('L1 devuelve la huella de cada libro', async () => {
    legalBook.findMany.mockResolvedValue([{ id: 'b1', type: 'DIARIO', filePath: 'p1', hash: 'aa11', status: 'GENERATED' }]);
    const res = await legalizationService.crearPaquete('fy1');
    expect(res.libros).toEqual([{ bookId: 'b1', type: 'DIARIO', hash: 'aa11' }]);
    expect(res.status).toBe('CREATED');
  });

  // Guarda de regresion (ya pasaba antes del cambio).
  it('L2 no incluye libros SIN_DATOS/ERROR', async () => {
    legalBook.findMany.mockResolvedValue([
      { id: 'b1', type: 'DIARIO', filePath: 'p1', hash: 'aa11', status: 'GENERATED' },
      { id: 'b2', type: 'ACTAS', filePath: '', hash: '', status: 'ERROR' },
    ]);
    await legalizationService.crearPaquete('fy1', ['b1', 'b2']);
    const entradas = (crearZip as jest.Mock).mock.calls[0][0] as Array<{ name: string }>;
    expect(entradas.map((x) => x.name)).toEqual(['libro-DIARIO.pdf']);
    expect(legalBook.updateMany).toHaveBeenCalledWith({ where: { id: 'b1', status: { in: ['GENERATED', 'PACKAGE_READY'] }, filePath: 'p1', hash: 'aa11' }, data: { status: 'PACKAGE_READY' } });
  });
});
