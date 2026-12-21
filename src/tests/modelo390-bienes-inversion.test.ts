/**
 * FIS-07: las líneas de bienes de inversión (marca `inversion`, art. 108 LIVA)
 * van en el 390 a sus casillas propias: interiores [50]/[51], importaciones
 * [54]/[55] y adquisiciones intracomunitarias [58]/[59], cada una con su
 * desglose por tipo; y [64] las suma, para cuadrar con [45] de los 303.
 * Sin BD.
 */
jest.mock('../config/database', () => ({ prisma: {} }));

import { describe, it, expect } from '@jest/globals';
import dr390e2026 from '../domain/aeat/dr390-2026.json';
import { construirModelo390 } from '../aeat/oficial/modelo390';
import { validarRegistro, type PaginaOficial } from '../aeat/oficial/diseno';
import { entrada390Desde } from '../services/borradoresAeat.service';
import { agregar303 } from '../services/impuestosCalculo.service';
import { periodoFiscal } from '../services/nominas/fiscal';
import type { FacturaFiscal } from '../domain/impuestos.model';

const PAGINAS_2026 = (dr390e2026 as any).paginas as Record<string, PaginaOficial>;
const campo = (linea: string, pos: number, len: number) => linea.slice(pos - 1, pos - 1 + len);
const imp17 = (euros: number) => String(Math.round(Math.abs(euros) * 100)).padStart(17, '0');

const base = { tipo: 'compra' as const, nombreTercero: 'Proveedor', fecha: '2026-05-12' };
const interior: FacturaFiscal = {
  ...base,
  idFactura: 'A',
  cifnif: 'B12345674',
  operacion: 'interior',
  lineas: [
    { tipoIva: 21, base: 1000, cuota: 210 },
    { tipoIva: 21, base: 5000, cuota: 1050, inversion: true },
  ],
};
const importacion: FacturaFiscal = {
  ...base,
  idFactura: 'B',
  cifnif: 'CN123456',
  operacion: 'exportacion',
  lineas: [{ tipoIva: 21, base: 2000, cuota: 420, inversion: true }],
};
const intra: FacturaFiscal = {
  ...base,
  idFactura: 'C',
  cifnif: 'DE123456789',
  operacion: 'intracomunitaria',
  lineas: [
    { tipoIva: 21, base: 1000, cuota: 210 },
    { tipoIva: 21, base: 3000, cuota: 630, inversion: true },
  ],
};
const facturas = [interior, importacion, intra];

describe('390: bienes de inversión aparte (FIS-07)', () => {
  const { entrada } = entrada390Desde(facturas, 2026, { nif: 'B98765431', razonSocial: 'Empresa, S.L.' } as never);

  it('la entrada separa las líneas de inversión de las corrientes', () => {
    expect(entrada.deducibleInterior).toEqual([{ tipo: 21, base: 1000, cuota: 210 }]);
    expect(entrada.deducibleInteriorInversion).toEqual([{ tipo: 21, base: 5000, cuota: 1050 }]);
    expect(entrada.importaciones ?? []).toEqual([]);
    expect(entrada.importacionesInversion).toEqual([{ tipo: 21, base: 2000, cuota: 420 }]);
    expect(entrada.deducibleIntraBienes).toEqual([{ tipo: 21, base: 1000, cuota: 210 }]);
    expect(entrada.deducibleIntraBienesInversion).toEqual([{ tipo: 21, base: 3000, cuota: 630 }]);
    // El devengado no distingue.
    expect(entrada.adquisicionesIntraBienes).toEqual([{ tipo: 21, base: 4000, cuota: 840 }]);
  });

  const d = construirModelo390(entrada);

  it('casillas de bienes de inversión y total de deducciones', () => {
    expect(d.errores).toEqual([]);
    const c = d.casillas;
    expect([c['605'], c['606'], c['48'], c['49']]).toEqual([1000, 210, 1000, 210]);
    expect([c['613'], c['614'], c['50'], c['51']]).toEqual([5000, 1050, 5000, 1050]);
    expect([c['625'], c['626'], c['54'], c['55']]).toEqual([2000, 420, 2000, 420]);
    expect([c['629'], c['630'], c['56'], c['57']]).toEqual([1000, 210, 1000, 210]);
    expect([c['633'], c['634'], c['58'], c['59']]).toEqual([3000, 630, 3000, 630]);
    expect([c['64'], c['34'], c['65']]).toEqual([2520, 840, -1680]);
  });

  it('cuadra con el 303 del trimestre: [64] del 390 = [45] del 303', () => {
    const m = agregar303(facturas, periodoFiscal(2026, '2T'));
    const c = m.casillasOficiales ?? {};
    expect([c['29'], c['31'], c['35'], c['37'], c['39'], c['45']]).toEqual([210, 1050, 420, 210, 630, 2520]);
    expect([c['10'], c['11']]).toEqual([4000, 840]);
    expect(d.casillas['64']).toBe(c['45']);
  });

  it('fichero: páginas 03000 y 04000 válidas y [51] y [59] en su posición', () => {
    const p3 = d.paginas.find((p) => p.codigo === '03000')!.linea;
    const p4 = d.paginas.find((p) => p.codigo === '04000')!.linea;
    expect(validarRegistro(PAGINAS_2026['03000'], p3)).toEqual([]);
    expect(validarRegistro(PAGINAS_2026['04000'], p4)).toEqual([]);
    expect(campo(p3, 710, 17)).toBe(imp17(1050)); // [51]
    expect(campo(p4, 234, 17)).toBe(imp17(630)); // [59]
  });

  it('sin líneas de inversión, ni las casillas ni los campos nuevos de la entrada', () => {
    const corrientes = facturas.map((f) => ({ ...f, lineas: f.lineas.map(({ inversion: _i, ...l }) => l) }));
    const e2 = entrada390Desde(corrientes, 2026, { nif: 'B98765431', razonSocial: 'Empresa, S.L.' } as never).entrada;
    expect(e2).not.toHaveProperty('deducibleInteriorInversion');
    expect(e2).not.toHaveProperty('importacionesInversion');
    expect(e2).not.toHaveProperty('deducibleIntraBienesInversion');
    const c = construirModelo390(e2).casillas;
    for (const k of ['50', '51', '54', '55', '58', '59']) expect([k, c[k]]).toEqual([k, undefined]);
    expect(c['64']).toBe(2520);
  });
});
