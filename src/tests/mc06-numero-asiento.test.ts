/**
 * MC-06: numero de asiento «Nº» correlativo 1..N por ejercicio (año natural),
 * en el orden del diario: fecha; en el dia, el turno (apertura, resto, cobros y
 * pagos, regularizacion, cierre) y despues el orden de creacion. La referencia
 * de siempre (FAC-ING-..., COBRO-...) sigue aparte.
 */
import { describe, it, expect } from '@jest/globals';
import { calcularDiario, numerarEjercicio, ordenarAsientos, type AsientoInforme } from '../services/informesContables.calculo';

const a = (id: string, fecha: string, numero: string, creado: string, extra: Partial<AsientoInforme> = {}): AsientoInforme => ({
  id,
  fecha,
  numero,
  concepto: `Asiento ${id}`,
  tipo: 'NORMAL',
  invoiceId: null,
  invoiceType: null,
  creado,
  lineas: [
    { cuenta: '572', nombre: 'Bancos', debe: 10, haber: 0, referencia: null },
    { cuenta: '700', nombre: 'Ventas', debe: 0, haber: 10, referencia: null },
  ],
  ...extra,
});

// Fechas desordenadas, dos ejercicios y prefijos que, por texto, saldrian en otro orden.
const asientos: AsientoInforme[] = [
  a('x1', '2026-03-10', 'FAC-ING-A-7', '2026-03-10T09:00:00.000Z'),
  a('x2', '2025-12-31', 'AJUSTE-00009', '2026-01-05T10:00:00.000Z'),
  a('x3', '2026-01-15', 'ZZ-00001', '2026-01-15T08:00:00.000Z'),
  // Mismo dia que x3, creado despues aunque su referencia vaya antes por texto.
  a('x4', '2026-01-15', 'AA-00099', '2026-01-15T12:00:00.000Z'),
  a('x5', '2025-02-01', 'FAC-GAST-3', '2025-02-01T09:00:00.000Z'),
  a('x6', '2026-01-01', 'APERT-2026', '2026-01-20T09:00:00.000Z', { tipo: 'APERTURA', origen: 'APERTURA' }),
  a('x7', '2026-03-10', 'COBRO-00001', '2026-03-10T08:00:00.000Z', { origen: 'TESORERIA' }),
  a('x8', '2025-06-30', 'AJUSTE-00002', '2025-06-30T09:00:00.000Z'),
];

describe('MC-06 numerarEjercicio', () => {
  it('numera 1..N por ejercicio, por fecha y luego por orden de creacion', () => {
    const n = numerarEjercicio(asientos);
    // 2025: x5 (01-02), x8 (06-30), x2 (12-31)
    expect([n.get('x5'), n.get('x8'), n.get('x2')]).toEqual([1, 2, 3]);
    // 2026: apertura, x3 y x4 (mismo dia, por creacion), x1 y su cobro (el cobro va detras en el dia)
    expect([n.get('x6'), n.get('x3'), n.get('x4'), n.get('x1'), n.get('x7')]).toEqual([1, 2, 3, 4, 5]);
    expect(n.size).toBe(asientos.length);
  });

  it('sin fecha de creacion, desempata por la referencia en orden natural', () => {
    const sin = [
      a('y1', '2026-05-05', 'AS-10', ''),
      a('y2', '2026-05-05', 'AS-9', ''),
    ].map((x) => ({ ...x, creado: undefined }));
    expect(ordenarAsientos(sin).map((x) => x.id)).toEqual(['y2', 'y1']);
    expect(numerarEjercicio(sin).get('y2')).toBe(1);
  });
});

describe('MC-06 calcularDiario', () => {
  it('cada asiento lleva su Nº del ejercicio y conserva la referencia', () => {
    const del2026 = asientos.filter((x) => x.fecha.startsWith('2026'));
    const d = calcularDiario(del2026, (c) => c);
    expect(d.asientos.map((x) => [x.orden, x.numero])).toEqual([
      [1, 'APERT-2026'],
      [2, 'ZZ-00001'],
      [3, 'AA-00099'],
      [4, 'FAC-ING-A-7'],
      [5, 'COBRO-00001'],
    ]);
  });

  it('con un periodo parcial, el Nº es el del ejercicio completo', () => {
    const ordenes = numerarEjercicio(asientos);
    const marzo = asientos.filter((x) => x.fecha.startsWith('2026-03'));
    const d = calcularDiario(marzo, (c) => c, ordenes);
    expect(d.asientos.map((x) => x.orden)).toEqual([4, 5]);
  });
});
