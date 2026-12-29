/**
 * ARI-04: regenerar los libros no puede pisar el PDF de un expediente ya
 * presentado (FILED) o legalizado (ACCEPTED). Cada generacion guarda un fichero
 * nuevo, y el estado del expediente se propaga a sus libros: al presentar pasan
 * de «En expediente» a «Presentada» y con la diligencia a «Legalizado».
 */
jest.mock('../config/database', () => {
  // D37: el cambio y su rastro van en una transaccion; aqui la transaccion es el mismo cliente simulado.
  const prisma: Record<string, unknown> = {
    legalBook: {
      findFirst: jest.fn(async () => null),
      findMany: jest.fn(async () => []), // ninguno fuera del expediente
      create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => ({ id: `b-${data.type}`, ...data })),
      update: jest.fn(),
      updateMany: jest.fn(async () => ({ count: 1 })),
    },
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
  fiscalYearsService: {
    obtener: jest.fn(async () => ({ id: 'fy1', companyId: 'c1', label: '2026', estado: 'CLOSED', closingDate: '2026-12-31' })),
  },
}));
jest.mock('../services/registroMercantil.helpers', () => ({
  guardarArtefacto: jest.fn(async (_c: string, _f: string, n: string) => `ruta/${n}`),
  leerArtefacto: jest.fn(),
}));
jest.mock('../services/cuentasAnuales.service', () => ({
  generarLibroDiario: jest.fn(async () => ({ ejercicio: 2026, asientos: [], totalDebe: 0, totalHaber: 0 })),
  generarLibroInventarios: jest.fn(),
  generarCuentasAnuales: jest.fn(),
  identificacionSociedad: jest.fn(async () => ({ legal: null, denominacion: 'ACME SL', nif: 'B12345678' })),
}));

import { prisma } from '../config/database';
import { booksService } from '../services/booksService';
import { legalizationService } from '../services/legalizationService';
import { guardarArtefacto } from '../services/registroMercantil.helpers';

const db = prisma as unknown as {
  legalBook: Record<'findFirst' | 'create' | 'update' | 'updateMany', jest.Mock>;
  legalizationPackage: Record<'findFirst' | 'findUnique', jest.Mock>;
};

describe('ARI-04 libros de un expediente presentado', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    db.legalizationPackage.findFirst.mockResolvedValue(null);
  });

  it('E1 con un expediente FILED del ejercicio, regenerar responde 409 y no guarda nada', async () => {
    db.legalizationPackage.findFirst.mockResolvedValue({ id: 'p1', status: 'FILED' });
    await expect(booksService.generar('fy1', ['DIARIO'])).rejects.toMatchObject({ statusCode: 409 });
    expect(db.legalizationPackage.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { fiscalYearId: 'fy1', status: { in: ['FILED', 'ACCEPTED'] } } }),
    );
    expect(guardarArtefacto).not.toHaveBeenCalled();
    expect(db.legalBook.update).not.toHaveBeenCalled();
  });

  it('E2 cada generacion guarda un fichero nuevo (no reescribe libro-DIARIO.pdf)', async () => {
    await booksService.generar('fy1', ['DIARIO']);
    const nombre = (guardarArtefacto as jest.Mock).mock.calls[0][2] as string;
    expect(nombre).toMatch(/^libro-DIARIO-[0-9a-f]{12}\.pdf$/);
  });

  it('E3 al presentar el expediente, sus libros PACKAGE_READY pasan a FILED', async () => {
    db.legalizationPackage.findUnique.mockResolvedValue({ id: 'p1', companyId: 'c1', fiscalYearId: 'fy1', status: 'CREATED' });
    db.legalBook.findFirst.mockResolvedValueOnce({ id: 'b1' }); // hay libros en el expediente
    await legalizationService.actualizarPresentacion('p1', { status: 'FILED', filedAt: '2027-01-15' });
    expect(db.legalBook.updateMany).toHaveBeenCalledWith({ where: { fiscalYearId: 'fy1', status: 'PACKAGE_READY' }, data: { status: 'FILED' } });
  });

  it('E4 con la diligencia, los libros FILED quedan legalizados (ACCEPTED)', async () => {
    db.legalizationPackage.findUnique.mockResolvedValue({ id: 'p1', companyId: 'c1', fiscalYearId: 'fy1', status: 'FILED' });
    await legalizationService.guardarDiligencia('p1', Buffer.from('%PDF-1.4'));
    expect(db.legalBook.updateMany).toHaveBeenCalledWith({ where: { fiscalYearId: 'fy1', status: 'FILED' }, data: { status: 'ACCEPTED' } });
  });
});
