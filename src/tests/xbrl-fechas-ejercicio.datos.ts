// Asientos sinteticos para las pruebas de fechas del XBRL (ARI-06).
import type { AsientoSimple } from '../services/contabilidadDatos.service';

let k = 0;
const a = (fecha: string, l: Array<[string, number, number]>): AsientoSimple => ({
  numero: ++k,
  fecha,
  concepto: '',
  tipo: 'NORMAL',
  lineas: l.map(([subcuenta, debe, haber]) => ({ subcuenta, debe, haber })),
});

export const ASIENTOS_XBRL: AsientoSimple[] = [
  a('2025-01-10', [['5720001', 2500, 0], ['1030000', 500, 0], ['1000000', 0, 3000]]),
  a('2025-06-20', [['4300001', 1210, 0], ['7050000', 0, 1000], ['4770000', 0, 210]]),
  a('2026-01-15', [['5720001', 10000, 0], ['1700000', 0, 8000], ['5200000', 0, 2000]]),
  a('2026-02-01', [['4300001', 2420, 0], ['7050000', 0, 2000], ['4770000', 0, 420]]),
  a('2026-03-02', [['2180000', 3000, 0], ['1740000', 0, 2400], ['5240000', 0, 600]]),
  a('2026-04-01', [['5720002', 0, 350.75], ['6230000', 350.75, 0]]),
  a('2026-06-01', [['5800000', 700, 0], ['5720001', 0, 700]]),
  a('2026-07-01', [['6620000', 120.4, 0], ['5720001', 0, 120.4]]),
  a('2026-12-31', [['6300000', 75, 0], ['4752000', 0, 75]]),
];
