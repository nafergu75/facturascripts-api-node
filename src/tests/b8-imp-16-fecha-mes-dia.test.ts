/**
 * B8-IMP-16 (solo el texto): cuando la fecha que no se entiende tiene forma nn/nn/aaaa con
 * el segundo número mayor que 12 («12/20/2026»), el error añade que el fichero parece venir
 * en mes/día. No cambia qué se importa. Sin base de datos.
 */
import { describe, it, expect } from '@jest/globals';
import { leerDiarioDeFilas } from '../services/puestaEnMarcha/lectorContable';

const CAB = ['Asiento', 'Fecha', 'Cuenta', 'Concepto', 'Debe', 'Haber'];
const BIEN: Array<Array<string | number>> = [
  [1, '05/12/2026', '628', 'Luz', 80.5, ''],
  [1, '05/12/2026', '572', 'Luz', '', 80.5],
];
const error = (fecha: string) => leerDiarioDeFilas([CAB, ...BIEN, [2, fecha, '430', 'Factura', 1210, ''], [2, fecha, '700', 'Factura', '', 1210]]).errores?.[0] ?? '';

describe('fecha ilegible que parece mes/día (B8-IMP-16)', () => {
  it.each(['12/20/2026', '1-31-26', '12.20.2026'])('«%s»: el error lo dice, al final', (fecha) => {
    const e = error(fecha);
    expect(e).toMatch(/^Hay 2 apuntes con una fecha que no se entiende \(el primero, fila 4: «/);
    expect(e).toMatch(/sin ellos faltarían asientos\. El fichero parece venir en mes\/día: cámbialo a día\/mes\.$/);
  });

  it.each(['31/02/2026', '20 de diciembre de 2026', 'ayer', '13/20/2026'])('«%s»: no es mes/día, el error queda como estaba', (fecha) => {
    const e = error(fecha);
    expect(e).toMatch(/sin ellos faltarían asientos\.$/);
    expect(e).not.toMatch(/mes\/día/);
  });
});
