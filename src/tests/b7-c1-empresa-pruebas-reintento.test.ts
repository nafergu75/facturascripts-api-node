// Bloque 7, C1 — NIF, dos altas a la vez (PR 20): crear la empresa de pruebas de
// VERI*FACTU repite la transaccion entera si choca con otra escritura a la vez (P2034, o
// P2010 con el 1213 de un SELECT ... FOR UPDATE), como el alta normal de una empresa.
// Un corte de conexion no se repite: pudo llegar a guardarse. Sin BD (Prisma simulado).
jest.mock('../config/database', () => ({
  prisma: {
    $transaction: jest.fn(),
    company: { findUnique: jest.fn(async () => null) },
  },
}));

import { Prisma } from '@prisma/client';
import { prisma } from '../config/database';
import { crearEmpresaPruebas } from '../services/verifactu/empresaPruebas.service';

const bd = prisma as unknown as { $transaction: jest.Mock; company: { findUnique: jest.Mock } };

const conflicto = () => new Prisma.PrismaClientKnownRequestError('Transaction failed due to a write conflict or a deadlock', { code: 'P2034', clientVersion: 'test' });
const directa = () => new Prisma.PrismaClientKnownRequestError('Raw query failed', { code: 'P2010', clientVersion: 'test', meta: { code: '1213', message: 'Deadlock found when trying to get lock' } });
const corte = () => new Prisma.PrismaClientKnownRequestError('Server has closed the connection.', { code: 'P1017', clientVersion: 'test' });
const CREADA = { id: 'E-PRU', codigo: null, nombre: 'Real SL (PRUEBAS)', activa: true, creadoEn: '2026-12-26T10:00:00.000Z', denominacion: 'Real SL', nif: 'B10000008', pais: 'ES', usuarios: 1, pruebasVerifactuDe: 'E-REAL' };

describe('empresa de pruebas de VERI*FACTU: choque con otra escritura a la vez', () => {
  let azar: jest.SpiedFunction<typeof Math.random>;
  beforeEach(() => {
    // clearMocks no vacia la cola de ...Once: se vacia aqui para que cada caso empiece limpio.
    bd.$transaction.mockReset();
    azar = jest.spyOn(Math, 'random').mockReturnValue(0); // esperas minimas entre intentos
  });
  afterEach(() => azar.mockRestore());

  it.each([
    ['P2034', conflicto],
    ['P2010 con 1213 (consulta directa)', directa],
  ])('un choque %s: se repite la transacción y la empresa de pruebas se crea', async (_nombre, error) => {
    bd.$transaction.mockRejectedValueOnce(error()).mockResolvedValueOnce(CREADA);
    await expect(crearEmpresaPruebas('E-REAL', 'u1')).resolves.toEqual(CREADA);
    expect(bd.$transaction).toHaveBeenCalledTimes(2);
  });

  it('si sigue chocando, lo deja tras seis intentos y sale el error original', async () => {
    bd.$transaction.mockRejectedValue(conflicto());
    await expect(crearEmpresaPruebas('E-REAL', 'u1')).rejects.toMatchObject({ code: 'P2034' });
    expect(bd.$transaction).toHaveBeenCalledTimes(6);
  });

  it('un corte de conexión no se repite: pudo llegar a guardarse', async () => {
    bd.$transaction.mockRejectedValueOnce(corte()).mockResolvedValueOnce(CREADA);
    await expect(crearEmpresaPruebas('E-REAL', 'u1')).rejects.toMatchObject({ code: 'P1017' });
    expect(bd.$transaction).toHaveBeenCalledTimes(1);
  });
});
