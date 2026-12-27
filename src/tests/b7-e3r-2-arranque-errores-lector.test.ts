/**
 * Bloque 7, tanda E, repaso (B7-E3-R2): en «Traer la contabilidad», si el lector del
 * sumas y saldos o del diario devuelve errores (importe ambiguo, importe que no cabe,
 * fecha ilegible), la hoja se rechaza con ese error. Antes se seguia con la lectura sin
 * esas filas: cuentas o asientos que faltaban sin que nadie lo viera. Sin base de datos.
 */
import { describe, it, expect } from '@jest/globals';
import { clasificarHoja } from '../services/arranque/clasificador';
import { extraerHoja, type Extraccion } from '../services/arranque/extractores';

function extraer(fichero: string, filas: unknown[][]) {
  const c = clasificarHoja({ fichero, hoja: 'Hoja1', filas, formato: 'xlsx' });
  return { tipo: c.tipo, r: extraerHoja(c.tipo, filas, { cabecera: c.cabecera, longitud: null, formato: 'xlsx' }) };
}

const CAB_SS = ['Cuenta', 'Descripción', 'Debe', 'Haber'];
const CAB_DIARIO = ['Asiento', 'Fecha', 'Cuenta', 'Concepto', 'Debe', 'Haber'];

describe('sumas y saldos con errores del lector (B7-E3-R2)', () => {
  it('coma decimal y dos filas en «1200.00»: la hoja sale con el error del importe ambiguo, no con una lectura sin esas cuentas', () => {
    const { tipo, r } = extraer('sumas y saldos.xlsx', [
      CAB_SS,
      ['4300000001', 'Cliente Alfa SL', '1.500,00', '0,00'],
      ['4300000002', 'Cliente Beta SL', '1200.00', '0,00'],
      ['4000000001', 'Proveedor Uno SL', '0,00', '1200.00'],
      ['5720000001', 'Banco', '250,50', '0,00'],
      ['1000000000', 'Capital', '0,00', '1.750,50'],
    ]);
    expect(tipo).toBe('SUMAS_Y_SALDOS');
    expect(r.extraccion).toBeNull();
    expect(r.error).not.toBeNull();
    expect(r.error!.necesitaMapeo).toBe(false);
    expect(r.error!.mensaje).toMatch(/importe ambiguo: «1200\.00»/);
    expect(r.error!.mensaje).toMatch(/2 filas/);
  });

  it('un importe que no cabe: la hoja sale con error', () => {
    const { r } = extraer('sumas y saldos.xlsx', [
      CAB_SS,
      ['4300000001', 'Cliente Alfa SL', '1.500,00', '0,00'],
      ['5720000001', 'Banco', '100.000.000.000,00', '0,00'],
      ['1000000000', 'Capital', '0,00', '1.500,00'],
    ]);
    expect(r.extraccion).toBeNull();
    expect(r.error!.mensaje).toMatch(/demasiado grande/);
  });

  it('un sumas y saldos coherente (todo con coma, o todo con punto) se lee igual que antes', () => {
    for (const fmt of [(n: number) => n.toFixed(2).replace('.', ','), (n: number) => n.toFixed(2)]) {
      const { tipo, r } = extraer('sumas y saldos.xlsx', [
        CAB_SS,
        ['4300000001', 'Cliente Alfa SL', fmt(1200), fmt(0)],
        ['5720000001', 'Banco', fmt(250.5), fmt(0)],
        ['1000000000', 'Capital', fmt(0), fmt(1450.5)],
      ]);
      expect(tipo).toBe('SUMAS_Y_SALDOS');
      expect(r.error).toBeNull();
      const e = r.extraccion as Extract<Extraccion, { tipo: 'SUMAS_Y_SALDOS' }>;
      expect(e.lectura.errores ?? []).toEqual([]);
      // El lector las devuelve ordenadas por código.
      expect(e.lectura.cuentas.map((c) => [c.codigo, c.saldo])).toEqual([
        ['1000000000', -1450.5],
        ['4300000001', 1200],
        ['5720000001', 250.5],
      ]);
    }
  });
});

describe('diario con errores del lector (B7-E3-R2)', () => {
  it('una fecha ilegible: la hoja sale con error, no con el diario sin ese asiento', () => {
    const { tipo, r } = extraer('diario.xlsx', [
      CAB_DIARIO,
      [1, '05/12/2026', '6280000000', 'Luz', '80,50', ''],
      [1, '05/12/2026', '5720000001', 'Luz', '', '80,50'],
      [2, 'ayer por la tarde', '4300000001', 'Factura', '1.210,00', ''],
      [2, 'ayer por la tarde', '7000000000', 'Factura', '', '1.210,00'],
    ]);
    expect(tipo).toBe('DIARIO');
    expect(r.extraccion).toBeNull();
    expect(r.error).not.toBeNull();
    expect(r.error!.necesitaMapeo).toBe(false);
    expect(r.error!.mensaje).toMatch(/fecha/i);
    expect(r.error!.mensaje).toMatch(/fila 4/);
  });

  it('un asiento en «1210.00» y el resto con coma: la hoja sale con el error del importe ambiguo', () => {
    const { r } = extraer('diario.xlsx', [
      CAB_DIARIO,
      [1, '05/12/2026', '6280000000', 'Luz', '80,50', ''],
      [1, '05/12/2026', '5720000001', 'Luz', '', '80,50'],
      [2, '12/12/2026', '4300000001', 'Factura', '1210.00', ''],
      [2, '12/12/2026', '7000000000', 'Factura', '', '1210.00'],
      [3, '20/12/2026', '6290000000', 'Varios', '605,00', ''],
      [3, '20/12/2026', '5720000001', 'Varios', '', '605,00'],
    ]);
    expect(r.extraccion).toBeNull();
    expect(r.error!.mensaje).toMatch(/importe ambiguo: «1210\.00»/);
  });

  it('un diario coherente se lee igual que antes', () => {
    const { tipo, r } = extraer('diario.xlsx', [
      CAB_DIARIO,
      [1, '05/12/2026', '6280000000', 'Luz', '80,50', ''],
      [1, '05/12/2026', '5720000001', 'Luz', '', '80,50'],
      [2, '12/12/2026', '4300000001', 'Factura', '1.210,00', ''],
      [2, '12/12/2026', '7000000000', 'Factura', '', '1.210,00'],
    ]);
    expect(tipo).toBe('DIARIO');
    expect(r.error).toBeNull();
    const e = r.extraccion as Extract<Extraccion, { tipo: 'DIARIO' }>;
    expect(e.lectura.errores ?? []).toEqual([]);
    expect(e.lectura.apuntes.map((a) => a.debe + a.haber)).toEqual([80.5, 80.5, 1210, 1210]);
  });
});
