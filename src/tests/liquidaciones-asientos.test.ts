/**
 * MC-01: líneas de los asientos fiscales (sin base de datos), en céntimos.
 * Liquidación del IVA, Impuesto sobre Sociedades y aplicación del resultado.
 */
import { describe, it, expect } from '@jest/globals';
import { lineasLiquidacionIva } from '../services/liquidaciones/liquidacionIva';
import { lineasImpuestoSociedades } from '../services/liquidaciones/impuestoSociedades';
import { lineasAplicacionResultado, reservaLegalMinima } from '../services/liquidaciones/aplicacionResultado';
import { tipoAsiento } from '../services/contabilidadDatos.service';
import type { LineaLiq } from '../services/liquidaciones/comun';

const CTAS_IVA = { c4700: '4700', c4750: '4750', c4709: '4709' };
const m = (o: Record<string, number>) => new Map(Object.entries(o));
const resumen = (l: LineaLiq[]) => l.map((x) => [x.cuenta, x.debe, x.haber]);
const cuadra = (l: LineaLiq[]) => expect(l.reduce((s, x) => s + x.debe, 0)).toBe(l.reduce((s, x) => s + x.haber, 0));

describe('lineasLiquidacionIva', () => {
  const liq = (mov477: Record<string, number>, mov472: Record<string, number>, c78 = 0, devolucion = false) => {
    const l = lineasLiquidacionIva({ mov477: m(mov477), mov472: m(mov472), c78, devolucion, cuentas: CTAS_IVA });
    cuadra(l);
    return resumen(l);
  };

  it('a ingresar: el resultado va al Haber de la 4750', () => {
    expect(liq({ '477': -73500 }, { '472': 36750 })).toEqual([
      ['477', 73500, 0],
      ['472', 0, 36750],
      ['4750', 0, 36750],
    ]);
  });

  it('a compensar: el exceso de soportado va al Debe de la 4700', () => {
    expect(liq({ '477': -10000 }, { '472': 36750 })).toEqual([
      ['477', 10000, 0],
      ['472', 0, 36750],
      ['4700', 26750, 0],
    ]);
  });

  it('cuotas de periodos anteriores ([78]): Haber 4700 por lo aplicado, nunca más que el resultado', () => {
    expect(liq({ '477': -73500 }, { '472': 36750 }, 26750)).toEqual([
      ['477', 73500, 0],
      ['472', 0, 36750],
      ['4700', 0, 26750],
      ['4750', 0, 10000],
    ]);
    expect(liq({ '477': -73500 }, { '472': 36750 }, 50000)).toEqual([
      ['477', 73500, 0],
      ['472', 0, 36750],
      ['4700', 0, 36750],
    ]);
  });

  it('a devolver: todo lo pendiente sale de la 4700 y la devolución va a la 4709', () => {
    expect(liq({ '477': -10000 }, { '472': 36750 }, 20000, true)).toEqual([
      ['477', 10000, 0],
      ['472', 0, 36750],
      ['4700', 0, 20000],
      ['4709', 46750, 0],
    ]);
  });

  it('una línea por subcuenta, y la de signo contrario cambia de lado', () => {
    expect(liq({ '477': -73500, '477000': 5000 }, { '472': 30000, '472000': 6750 })).toEqual([
      ['477', 73500, 0],
      ['477000', 0, 5000],
      ['472', 0, 30000],
      ['472000', 0, 6750],
      ['4750', 0, 31750],
    ]);
  });
});

describe('lineasImpuestoSociedades', () => {
  const is = (cuota: number, s473: Record<string, number>) => {
    const l = lineasImpuestoSociedades({ cuota, saldos473: m(s473), cuentas: { c6300: '6300', c4752: '4752', c4709: '4709' } });
    cuadra(l);
    return resumen(l);
  };
  it('sin retenciones: todo a la 4752', () => {
    expect(is(10450, {})).toEqual([
      ['6300', 10450, 0],
      ['4752', 0, 10450],
    ]);
  });
  it('con retenciones menores: la 473 se salda y el resto a la 4752', () => {
    expect(is(10450, { '473': 3000 })).toEqual([
      ['6300', 10450, 0],
      ['473', 0, 3000],
      ['4752', 0, 7450],
    ]);
  });
  it('con retenciones mayores: sale a devolver (4709)', () => {
    expect(is(10450, { '473': 15000 })).toEqual([
      ['6300', 10450, 0],
      ['473', 0, 15000],
      ['4709', 4550, 0],
    ]);
  });
  it('sin cuota y con retenciones: Debe 4709 / Haber 473; la 473 acreedora no entra', () => {
    expect(is(0, { '473': 3000, '4730001': -500 })).toEqual([
      ['473', 0, 3000],
      ['4709', 3000, 0],
    ]);
  });
});

describe('aplicación del resultado', () => {
  it('reservaLegalMinima: 10 % del beneficio hasta el 20 % del capital', () => {
    expect(reservaLegalMinima(44550, 300000, 0)).toBe(4455);
    expect(reservaLegalMinima(44550, 300000, 58000)).toBe(2000);
    expect(reservaLegalMinima(44550, 300000, 60000)).toBe(0);
  });

  const CTAS = { c112: '112', c113: '113', c526: '526', c121: '121', c120: '120' };
  const cero = { reservaLegal: 0, reservasVoluntarias: 0, dividendos: 0, compensacionPerdidas: 0, remanente: 0 };

  it('beneficio: Debe 129 y Haber a cada destino con importe', () => {
    const l = lineasAplicacionResultado({ saldos129: m({ '129': -44550 }), destino: { ...cero, reservaLegal: 4455, dividendos: 20000, reservasVoluntarias: 20095 }, cuentas: CTAS });
    cuadra(l);
    expect(resumen(l)).toEqual([
      ['129', 44550, 0],
      ['112', 0, 4455],
      ['526', 0, 20000],
      ['113', 0, 20095],
    ]);
  });
  it('pérdida: Debe 121 / Haber 129', () => {
    expect(resumen(lineasAplicacionResultado({ saldos129: m({ '129': 30000 }), destino: cero, cuentas: CTAS }))).toEqual([
      ['129', 0, 30000],
      ['121', 30000, 0],
    ]);
  });
  it('la 129 de la empresa puede ser una subcuenta larga', () => {
    const l = lineasAplicacionResultado({ saldos129: m({ '1290000000': -1000 }), destino: { ...cero, reservasVoluntarias: 1000 }, cuentas: { ...CTAS, c113: '1130000000' } });
    expect(resumen(l)).toEqual([
      ['1290000000', 1000, 0],
      ['1130000000', 0, 1000],
    ]);
  });
});

describe('los asientos fiscales son normales para balances y cierre', () => {
  it.each(['Liquidación del IVA del 1T de 2027 (modelo 303)', 'Impuesto sobre Sociedades de 2026', 'Aplicación del resultado de 2026'])('%s', (c) => {
    expect(tipoAsiento('AJUSTE_MANUAL', c)).toBe('NORMAL');
  });
});
