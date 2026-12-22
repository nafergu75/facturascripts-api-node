/**
 * Prorrata del 390 [118] y del 303 (art. 104.Dos.2 LIVA): porcentaje redondeado
 * al entero superior. En coma flotante, (parte / total) * 100 da 7,000000000000001
 * con un 7 % exacto y Math.ceil lo subía a 8. Pasa con 7, 14, 28, 55 y 56 %
 * (0,6 da 60 justo). El cálculo tiene que ser exacto en enteros.
 */
import { construirModelo390, type Entrada390 } from '../aeat/oficial/modelo390';
import { porcentajeEnteroSuperior } from '../utils/money';

const entrada = (regimenGeneral: number, exentasSinDeduccion: number): Entrada390 => ({
  ejercicio: 2026,
  identificacion: { nif: 'B98765431', razonSocial: 'Ifbiosoluciones, S.L.', actividad: 'Comercio al por mayor', claveActividad: 'A01', epigrafeIae: '6151', presenta347: true, cnae: '6201' },
  devengado: [{ tipo: 21, base: regimenGeneral, cuota: Math.round(regimenGeneral * 21) / 100 }],
  adquisicionesIntraBienes: [],
  adquisicionesIntraServicios: [],
  deducibleInterior: [],
  volumen: { regimenGeneral, intracomunitarias: 0, exportacionesYExentasConDeduccion: 0, exentasSinDeduccion, noSujetas: 0, isp: 0, total: regimenGeneral + exentasSinDeduccion },
  resultadosTrimestrales: [Math.round(regimenGeneral * 21) / 100, 0, 0, 0],
});

const casilla118 = (regimenGeneral: number, exentas: number) =>
  construirModelo390(entrada(regimenGeneral, exentas)).paginas.find((p) => p.codigo === '07000')!.casillas['118'];

describe('prorrata: porcentaje entero superior exacto', () => {
  it('porcentajeEnteroSuperior: divisiones exactas no suben', () => {
    expect(porcentajeEnteroSuperior(60000, 100000)).toBe(60); // 600,00 de 1.000,00
    expect(porcentajeEnteroSuperior(70000, 100000)).toBe(70);
    for (const p of [7, 14, 28, 55, 56]) expect(porcentajeEnteroSuperior(p * 1000, 100000)).toBe(p); // 0,07 * 100 = 7,000000000000001 en flotante
    expect(porcentajeEnteroSuperior(1, 1)).toBe(100);
  });

  it('porcentajeEnteroSuperior: con resto sube al entero siguiente, sin pasar de 100', () => {
    expect(porcentajeEnteroSuperior(600001, 1000000)).toBe(61);
    expect(porcentajeEnteroSuperior(9999000, 10000000)).toBe(100); // 99,99 % -> 100
    expect(porcentajeEnteroSuperior(1, 3)).toBe(34);
    expect(porcentajeEnteroSuperior(2, 3)).toBe(67);
    expect(porcentajeEnteroSuperior(0, 100)).toBe(0);
    expect(porcentajeEnteroSuperior(5, 0)).toBe(0);
  });

  it('390 [118]: los porcentajes exactos que el flotante subía un punto (7, 14, 28, 55 y 56 %)', () => {
    // [118] lleva dos decimales implícitos: 5500 es 55,00 %. Antes salían 800, 1500, 2900, 5600 y 5700.
    for (const p of [7, 14, 28, 55, 56]) expect(casilla118(p * 10, (100 - p) * 10)).toBe(p * 100);
  });

  it('390 [118]: el resto de porcentajes exactos tampoco cambian', () => {
    for (let p = 1; p < 100; p++) expect(casilla118(p, 100 - p)).toBe(p * 100);
  });

  it('390 [118]: con resto redondea al entero superior', () => {
    expect(casilla118(600.01, 399.99)).toBe(6100);
  });
});
