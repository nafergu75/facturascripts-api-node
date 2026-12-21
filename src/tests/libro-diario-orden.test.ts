/**
 * ARI-03 D1: el Libro Diario ordena los asientos del mismo dia por su numero
 * (los numeros reales no son numericos: AS-0010, FAC-ING-...) y lleva el nombre
 * de cada cuenta (plan de la empresa; si no esta, el del PGC por prefijo).
 */
jest.mock('../config/database', () => ({
  prisma: {
    chartOfAccounts: {
      findMany: jest.fn(async () => [{ codigo: '5720000001', nombre: 'Banco X' }]),
    },
  },
}));
jest.mock('../services/contabilidadDatos.service', () => ({
  ...jest.requireActual('../services/contabilidadDatos.service'),
  obtenerAsientosEjercicio: jest.fn(),
}));

import { generarLibroDiario } from '../services/cuentasAnuales.service';
import { obtenerAsientosEjercicio } from '../services/contabilidadDatos.service';

describe('generarLibroDiario', () => {
  it('D1 mismo dia: orden por numero natural y nombre de cuenta', async () => {
    (obtenerAsientosEjercicio as jest.Mock).mockResolvedValue([
      {
        numero: 'AS-0010',
        fecha: '2026-01-05',
        concepto: 'Diez',
        lineas: [
          { subcuenta: '5720000001', debe: 10, haber: 0 },
          { subcuenta: '4300000000', debe: 0, haber: 10 },
        ],
      },
      {
        numero: 'AS-0002',
        fecha: '2026-01-05',
        concepto: 'Dos',
        lineas: [
          { subcuenta: '5720000001', debe: 2, haber: 0 },
          { subcuenta: '4300000000', debe: 0, haber: 2 },
        ],
      },
      { numero: 'AS-0001', fecha: '2026-01-02', concepto: 'Uno', lineas: [] },
    ]);
    const ld = await generarLibroDiario('c1', 2026);
    expect(ld.asientos.map((a) => a.numero)).toEqual(['AS-0001', 'AS-0002', 'AS-0010']);
    const lineas = ld.asientos[1].lineas;
    expect(lineas.find((l) => l.subcuenta === '5720000001')?.nombre).toBe('Banco X');
    expect(lineas.find((l) => l.subcuenta === '4300000000')?.nombre).toBe('Clientes');
    expect(ld.totalDebe).toBe(12);
  });

  it('numeros numericos del mismo dia: orden numerico (9 antes que 10)', async () => {
    (obtenerAsientosEjercicio as jest.Mock).mockResolvedValue([
      { numero: 10, fecha: '2026-01-05', concepto: 'b', lineas: [] },
      { numero: 9, fecha: '2026-01-05', concepto: 'a', lineas: [] },
    ]);
    const ld = await generarLibroDiario('c1', 2026);
    expect(ld.asientos.map((a) => a.numero)).toEqual([9, 10]);
  });

  it('MC-09 mismo dia: el mismo turno que el diario de informes (apertura, resto, cobros, regularizacion, cierre)', async () => {
    (obtenerAsientosEjercicio as jest.Mock).mockResolvedValue([
      { numero: 'CIERRE-2026', fecha: '2026-12-31', concepto: 'Cierre', tipo: 'CIERRE', lineas: [] },
      { numero: 'REGUL-2026', fecha: '2026-12-31', concepto: 'Regularizacion', tipo: 'REGULARIZACION', lineas: [] },
      { numero: 'COBRO-00012', fecha: '2026-06-10', concepto: 'Cobro', tipo: 'NORMAL', origen: 'TESORERIA', lineas: [] },
      { numero: 'FAC-ING-A-10', fecha: '2026-06-10', concepto: 'Venta', tipo: 'NORMAL', origen: 'FACTURA_EMITIDA', lineas: [] },
      { numero: 'AJUSTE-0001', fecha: '2026-01-01', concepto: 'Ajuste', tipo: 'NORMAL', lineas: [] },
      { numero: 'APERT-2026', fecha: '2026-01-01', concepto: 'Apertura', tipo: 'APERTURA', lineas: [] },
    ]);
    const ld = await generarLibroDiario('c1', 2026);
    expect(ld.asientos.map((a) => a.numero)).toEqual([
      'APERT-2026',
      'AJUSTE-0001',
      'FAC-ING-A-10',
      'COBRO-00012',
      'REGUL-2026',
      'CIERRE-2026',
    ]);
  });
});
