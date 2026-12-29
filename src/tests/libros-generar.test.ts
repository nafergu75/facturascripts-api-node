/**
 * ARI-03: booksService.generar con prisma simulado. Un libro que la aplicacion
 * no lleva (ACTAS) queda SIN_DATOS y un fallo de carga queda ERROR, sin PDF:
 * ninguno se marca GENERATED ni entra despues en el ZIP. Un libro que ya tenia
 * PDF (incluso legalizado) no se pierde si falla la regeneracion.
 */
jest.mock('../config/database', () => {
  // D37: el cambio y su rastro van en una transaccion; aqui la transaccion es el mismo cliente simulado.
  const prisma: Record<string, unknown> = {
    legalBook: {
      findFirst: jest.fn(async () => null),
      create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => ({ id: `b-${data.type}`, ...data })),
      update: jest.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => ({ id: where.id, type: 'DIARIO', ...data })),
    },
    // Sin expediente presentado: se puede regenerar (ARI-04).
    legalizationPackage: { findFirst: jest.fn(async () => null) },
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
}));
jest.mock('../services/cuentasAnuales.service', () => ({
  generarLibroDiario: jest.fn(),
  generarLibroInventarios: jest.fn(),
  generarCuentasAnuales: jest.fn(),
  identificacionSociedad: jest.fn(),
}));

import { prisma } from '../config/database';
import { booksService } from '../services/booksService';
import { guardarArtefacto } from '../services/registroMercantil.helpers';
import { generarLibroDiario, identificacionSociedad } from '../services/cuentasAnuales.service';

const legalBook = (prisma as unknown as { legalBook: Record<'findFirst' | 'create' | 'update', jest.Mock> }).legalBook;

const DIARIO_OK = {
  ejercicio: 2026,
  asientos: [
    {
      numero: 'AS-0001',
      fecha: '2026-03-01',
      concepto: 'Venta',
      lineas: [
        { subcuenta: '4300000000', nombre: 'Clientes', debe: 121, haber: 0 },
        { subcuenta: '7000000000', nombre: 'Ventas de mercaderías', debe: 0, haber: 100 },
        { subcuenta: '4770000000', nombre: 'H.P. IVA repercutido', debe: 0, haber: 21 },
      ],
    },
  ],
  totalDebe: 121,
  totalHaber: 121,
};

describe('booksService.generar: estados SIN_DATOS y ERROR', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    legalBook.findFirst.mockResolvedValue(null);
    (generarLibroDiario as jest.Mock).mockResolvedValue(DIARIO_OK);
    (identificacionSociedad as jest.Mock).mockResolvedValue({ legal: null, denominacion: 'ACME SL', nif: 'B12345678' });
  });

  it('G1 ACTAS queda SIN_DATOS, sin PDF ni artefacto', async () => {
    const r = await booksService.generar('fy1', ['ACTAS']);
    expect(r).toEqual([expect.objectContaining({ type: 'ACTAS', status: 'SIN_DATOS', motivo: expect.stringContaining('no lleva') })]);
    expect(legalBook.create).toHaveBeenCalledWith({ data: expect.objectContaining({ status: 'SIN_DATOS', filePath: '', hash: '' }) });
    expect(guardarArtefacto).not.toHaveBeenCalled();
    // Ningun libro con datos: no hace falta pedir la identificacion.
    expect(identificacionSociedad).not.toHaveBeenCalled();
  });

  it('G2 fallo de carga del Diario: ERROR con motivo, no GENERATED', async () => {
    (generarLibroDiario as jest.Mock).mockRejectedValue(new Error('BD caida'));
    const r = await booksService.generar('fy1', ['DIARIO']);
    expect(r).toEqual([expect.objectContaining({ status: 'ERROR', motivo: 'BD caida' })]);
    expect(legalBook.create).toHaveBeenCalledWith({ data: expect.objectContaining({ status: 'ERROR', filePath: '' }) });
    expect(guardarArtefacto).not.toHaveBeenCalled();
  });

  it('G3 mezcla: DIARIO GENERATED y ACTAS SIN_DATOS en la misma llamada', async () => {
    const r = await booksService.generar('fy1', ['DIARIO', 'ACTAS']);
    expect(r.map((x) => x.status)).toEqual(['GENERATED', 'SIN_DATOS']);
    expect(guardarArtefacto).toHaveBeenCalledTimes(1);
    expect((guardarArtefacto as jest.Mock).mock.calls[0][2]).toMatch(/^libro-DIARIO-\d+-[0-9a-f-]{36}\.pdf$/);
  });

  it('G4 sin NIF: genera con aviso', async () => {
    (identificacionSociedad as jest.Mock).mockResolvedValue({ legal: null, denominacion: 'ACME SL', nif: '' });
    const r = await booksService.generar('fy1', ['DIARIO']);
    expect(r[0]).toEqual(expect.objectContaining({ status: 'GENERATED', avisos: [expect.stringContaining('NIF')] }));
  });

  it('G5 un libro ya legalizado no pierde su PDF si falla la regeneracion', async () => {
    legalBook.findFirst.mockResolvedValue({ id: 'b-viejo', type: 'DIARIO', status: 'ACCEPTED', filePath: 'ruta/x', hash: 'h' });
    (generarLibroDiario as jest.Mock).mockRejectedValue(new Error('BD caida'));
    const r = await booksService.generar('fy1', ['DIARIO']);
    expect(legalBook.update).not.toHaveBeenCalled();
    expect(legalBook.create).not.toHaveBeenCalled();
    expect(r[0]).toEqual(expect.objectContaining({ bookId: 'b-viejo', status: 'ERROR', motivo: 'BD caida', conservado: true }));
  });

  it('G6 una fila PENDING sin PDF pasa a SIN_DATOS', async () => {
    legalBook.findFirst.mockResolvedValue({ id: 'b-pend', type: 'ACTAS', status: 'PENDING', filePath: '', hash: '' });
    const r = await booksService.generar('fy1', ['ACTAS']);
    expect(legalBook.update).toHaveBeenCalledWith({ where: { id: 'b-pend' }, data: expect.objectContaining({ status: 'SIN_DATOS', filePath: '', hash: '' }) });
    expect(r[0]).toEqual(expect.objectContaining({ bookId: 'b-pend', status: 'SIN_DATOS' }));
  });

  it('pide la identificacion de la sociedad una sola vez por llamada', async () => {
    (generarLibroDiario as jest.Mock).mockResolvedValue(DIARIO_OK);
    await booksService.generar('fy1', ['DIARIO', 'DIARIO']);
    expect(identificacionSociedad).toHaveBeenCalledTimes(1);
  });
});
