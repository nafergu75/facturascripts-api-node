/**
 * MC-02 / ARI-01: el Libro de Inventarios salia vacio en un ejercicio cerrado,
 * porque sumaba tambien la regularizacion y el cierre (que dejan todo a cero).
 * Aqui el calculo es el real; solo se simula la lectura de asientos.
 */
const findMany = jest.fn();
jest.mock('../config/database', () => ({ prisma: { journalEntry: { findMany: (...a: unknown[]) => findMany(...a) } } }));

import { describe, it, expect, beforeEach } from '@jest/globals';
import { generarLibroInventarios, saldosInventario } from '../services/cuentasAnuales.service';
import { saldosDelEjercicio, tipoAsiento, type AsientoSimple } from '../services/contabilidadDatos.service';
import { calcularAsientosCierre } from '../services/cierreEjercicio.service';
import { contenidoLibro } from '../services/booksService';
import { PGC_BASE } from '../domain/pgc-model';

type L = [cuenta: string, debe: number, haber: number];
interface Fila { id: string; fecha: Date; numeroAsiento: string; descripcion: string; origen: string; lineas: Array<{ accountCode: string; debe: number; haber: number }> }
let n = 0;
const fila = (fecha: string, origen: string, descripcion: string, lineas: L[]): Fila => ({
  id: `a${++n}`,
  fecha: new Date(`${fecha}T00:00:00Z`),
  numeroAsiento: `N${n}`,
  descripcion,
  origen,
  lineas: lineas.map(([accountCode, debe, haber]) => ({ accountCode, debe, haber })),
});

const APERTURA_2025 = fila('2025-01-01', 'APERTURA', 'Apertura ejercicio 2025', [['57200000', 10000, 0], ['10000000', 0, 3000], ['12900000', 0, 7000]]);
const VENTA = fila('2025-03-01', 'AJUSTE_MANUAL', 'Venta cobrada', [['57200000', 1210, 0], ['70000000', 0, 1000], ['47700000', 0, 210]]);
const GASTO = fila('2025-04-01', 'AJUSTE_MANUAL', 'Gasto a crédito', [['62900000', 400, 0], ['47200000', 84, 0], ['41000001', 0, 484]]);
const REGULARIZACION = fila('2025-12-31', 'REGULARIZACION', 'Regularización ejercicio 2025', [['70000000', 1000, 0], ['62900000', 0, 400], ['12900000', 0, 600]]);
const CIERRE = fila('2025-12-31', 'CIERRE', 'Cierre ejercicio 2025', [
  ['10000000', 3000, 0], ['12900000', 7600, 0], ['47700000', 210, 0], ['41000001', 484, 0], ['57200000', 0, 11210], ['47200000', 0, 84],
]);
const APERTURA_2026 = fila('2026-01-01', 'APERTURA', 'Apertura ejercicio 2026', [
  ['10000000', 0, 3000], ['12900000', 0, 7600], ['47700000', 0, 210], ['41000001', 0, 484], ['57200000', 11210, 0], ['47200000', 84, 0],
]);
const CERRADO = [APERTURA_2025, VENTA, GASTO, REGULARIZACION, CIERRE, APERTURA_2026];
const SIN_CERRAR = [APERTURA_2025, VENTA, GASTO];
const INVENTARIO_2025 = { '10000000': -3000, '12900000': -7600, '41000001': -484, '47200000': 84, '47700000': -210, '57200000': 11210 };

const usar = (filas: Fila[]) =>
  findMany.mockImplementation(async (arg: unknown) => {
    const lt = (arg as { where?: { fecha?: { lt?: Date } } })?.where?.fecha?.lt;
    return filas.filter((f) => !lt || f.fecha < lt).sort((a, b) => a.fecha.getTime() - b.fecha.getTime());
  });
const mapa = (p: Array<{ codigo?: string; importe: number }>) => Object.fromEntries(p.map((x) => [x.codigo, x.importe]));
const simples = (filas: Fila[]): AsientoSimple[] =>
  filas.map((f) => ({ idasiento: f.id, fecha: f.fecha.toISOString().slice(0, 10), numero: f.numeroAsiento, concepto: f.descripcion, tipo: tipoAsiento(f.origen, f.descripcion), lineas: f.lineas.map((l) => ({ subcuenta: l.accountCode, debe: l.debe, haber: l.haber })) }));
const texto = (l: Array<string | { texto: string; columnas?: string[] }>) => l.map((x) => (typeof x === 'string' ? x : [x.texto, ...(x.columnas ?? [])].join('  '))).join('\n');

beforeEach(() => {
  findMany.mockReset();
});

describe('Libro de Inventarios (MC-02)', () => {
  it('ejercicio cerrado: el inventario de cierre lleva los saldos, con el resultado en la 129, y suma cero', async () => {
    usar(CERRADO);
    const libro = await generarLibroInventarios('e', 2025);
    expect(mapa(libro.balanceCierre)).toEqual(INVENTARIO_2025);
    expect(libro.balanceCierre.map((p) => p.codigo)).toEqual(Object.keys(INVENTARIO_2025).sort());
    expect(libro.balanceCierre.reduce((a, p) => a + p.importe, 0)).toBe(0);
    expect(libro.balanceCierre.some((p) => /^[67]/.test(p.codigo ?? ''))).toBe(false);
  });

  it('el balance inicial sale del asiento de apertura del ejercicio', async () => {
    usar(CERRADO);
    const libro = await generarLibroInventarios('e', 2025);
    expect(mapa(libro.balanceApertura)).toEqual({ '10000000': -3000, '12900000': -7000, '57200000': 10000 });
    expect(libro.origenApertura).toBe('ASIENTO_APERTURA');
  });

  it('el año siguiente abre con el inventario de cierre', async () => {
    usar(CERRADO);
    const libro = await generarLibroInventarios('e', 2026);
    expect(mapa(libro.balanceApertura)).toEqual(INVENTARIO_2025);
    expect(libro.origenApertura).toBe('ASIENTO_APERTURA');
    expect(mapa(libro.balanceCierre)).toEqual(INVENTARIO_2025);
  });

  it('sin asiento de apertura: el balance inicial es el cierre del año anterior, y el resultado antiguo va a la 120', async () => {
    usar(SIN_CERRAR);
    const libro = await generarLibroInventarios('e', 2026);
    expect(libro.origenApertura).toBe('CIERRE_ANTERIOR');
    expect(mapa(libro.balanceApertura)).toEqual(INVENTARIO_2025);
    expect(mapa(libro.balanceCierre)).toEqual({ '10000000': -3000, '12000000': -600, '12900000': -7000, '41000001': -484, '47200000': 84, '47700000': -210, '57200000': 11210 });
  });

  it('antes de cerrar da lo mismo que despues', async () => {
    usar(SIN_CERRAR);
    expect(mapa((await generarLibroInventarios('e', 2025)).balanceCierre)).toEqual(INVENTARIO_2025);
  });

  it('primer ejercicio: sin balance inicial', async () => {
    usar([VENTA, GASTO]);
    const libro = await generarLibroInventarios('e', 2025);
    expect(libro.balanceApertura).toEqual([]);
    expect(libro.origenApertura).toBe('NINGUNA');
    expect(mapa(libro.balanceCierre)).toEqual({ '12900000': -600, '41000001': -484, '47200000': 84, '47700000': -210, '57200000': 1210 });
  });

  it('con perdidas la 129 queda deudora', async () => {
    usar([
      fila('2025-01-01', 'APERTURA', 'Apertura ejercicio 2025', [['57200000', 1000, 0], ['10000000', 0, 1000]]),
      fila('2025-05-01', 'AJUSTE_MANUAL', 'Gasto', [['62900000', 300, 0], ['57200000', 0, 300]]),
    ]);
    expect(mapa((await generarLibroInventarios('e', 2025)).balanceCierre)).toEqual({ '10000000': -1000, '12900000': 300, '57200000': 700 });
  });

  it.each([
    ['el propio año', SIN_CERRAR, 2025],
    ['con resultado de años anteriores', SIN_CERRAR, 2026],
  ])('coincide con la apertura que calcula el cierre (%s)', (_t, filas, ejercicio) => {
    const asientos = simples(filas);
    const inventario = [...saldosInventario(saldosDelEjercicio(asientos, ejercicio)).entries()]
      .filter(([, v]) => v !== 0)
      .map(([cuenta, v]) => ({ cuenta, debe: v > 0 ? v : 0, haber: v < 0 ? -v : 0 }))
      .sort((a, b) => a.cuenta.localeCompare(b.cuenta));
    const apertura = calcularAsientosCierre(asientos, ejercicio)
      .apertura.map((l) => ({ cuenta: l.cuenta, debe: l.debe, haber: l.haber }))
      .sort((a, b) => a.cuenta.localeCompare(b.cuenta));
    expect(inventario).toEqual(apertura);
  });

  it('las partidas llevan el nombre de la cuenta, no «Subcuenta …»', async () => {
    usar([...SIN_CERRAR, fila('2025-06-01', 'AJUSTE_MANUAL', 'Rara', [['99990000', 5, 0], ['57200000', 0, 5]])]);
    const p = (await generarLibroInventarios('e', 2025)).balanceCierre;
    const de = (codigo: string) => p.find((x) => x.codigo === codigo)?.descripcion;
    expect(de('57200000')).toBe(PGC_BASE.find((x) => x.code === '572')!.name);
    expect(de('12900000')).toBe(PGC_BASE.find((x) => x.code === '129')!.name);
    expect(de('99990000')).toBe('Subcuenta 99990000');
  });

  it('el PDF del libro de un ejercicio cerrado ya no dice «sin saldos»', async () => {
    usar(CERRADO);
    const txt = texto(await contenidoLibro('INVENTARIOS_CUENTAS_ANUALES', { companyId: 'e', label: '2025', closingDate: '2025-12-31' }));
    expect(txt).not.toContain('(sin saldos');
    expect(txt).toContain('Saldo deudor');
    expect(txt).toContain('Saldo acreedor');
    expect(txt).toContain('11.210,00');
    expect(txt).toContain('7.600,00');
    expect(txt).toContain('TOTALES  11.294,00  11.294,00');
    expect(txt).not.toContain('AVISO: el inventario no cuadra');
  });
});
