/**
 * Amortizacion lineal por dias (inmovilizado del arranque): cuota del mes,
 * meses que suman la cuota anual, alta a mitad de mes, baja, tope y bisiestos.
 */
import { describe, it, expect } from '@jest/globals';
import { cuotaAnual, cuotaDelMes, diasDelAnio, mesesEntre, pendienteDeAmortizar, valorNeto, type ActivoParaAmortizar } from '../services/arranque/amortizacion';

const torno: ActivoParaAmortizar = { coste: 10000, valorResidual: 0, amortAcumuladaInicial: 3000, coeficiente: 10, fechaInicioAmortizacion: '2027-01-01' };
const suma = (xs: number[]) => Math.round(xs.reduce((s, x) => s + x, 0) * 100) / 100;

describe('amortización lineal por días', () => {
  it('la cuota anual es (coste - residual) x coeficiente', () => {
    expect(cuotaAnual(torno)).toBe(1000);
    expect(cuotaAnual({ ...torno, valorResidual: 2000 })).toBe(800);
  });

  it('cada mes va por días y los doce suman justo la cuota anual', () => {
    expect(cuotaDelMes(torno, '2027-01')).toBe(84.93); // 1000 x 31 / 365
    expect(cuotaDelMes(torno, '2027-02')).toBe(76.71); // 28 días
    const meses = mesesEntre('2027-01', '2027-12').map((m) => cuotaDelMes(torno, m));
    expect(meses).toHaveLength(12);
    expect(suma(meses)).toBe(1000);
  });

  it('en un año bisiesto el año tiene 366 días y también suma la cuota anual', () => {
    expect(diasDelAnio(2028)).toBe(366);
    expect(diasDelAnio(2027)).toBe(365);
    expect(cuotaDelMes(torno, '2028-02')).toBe(79.23); // 1000 x 29 / 366
    expect(suma(mesesEntre('2028-01', '2028-12').map((m) => cuotaDelMes(torno, m)))).toBe(1000);
  });

  it('un alta a mitad de mes amortiza solo desde ese día; antes, nada', () => {
    const silla = { ...torno, amortAcumuladaInicial: 0, fechaInicioAmortizacion: '2027-03-16' };
    expect(cuotaDelMes(silla, '2027-02')).toBe(0);
    expect(cuotaDelMes(silla, '2027-03')).toBe(43.84); // 16 días
    expect(cuotaDelMes(silla, '2027-04')).toBe(82.19); // 30 días
  });

  it('con baja, el mes de la baja va hasta ese día y después nada', () => {
    const vendido = { ...torno, fechaBaja: '2027-06-10' };
    expect(cuotaDelMes(vendido, '2027-06')).toBe(27.4); // 10 días
    expect(cuotaDelMes(vendido, '2027-07')).toBe(0);
  });

  it('nunca pasa de lo que queda por amortizar', () => {
    const casi = { ...torno, amortAcumuladaInicial: 9950 };
    expect(pendienteDeAmortizar(casi, 0)).toBe(50);
    expect(cuotaDelMes(casi, '2027-01')).toBe(50);
    expect(cuotaDelMes(casi, '2027-02', 50)).toBe(0);
    expect(cuotaDelMes({ ...torno, amortAcumuladaInicial: 9990 }, '2027-01', 0)).toBe(10);
  });

  it('sin coeficiente no amortiza; el valor neto descuenta lo acumulado y lo dotado', () => {
    expect(cuotaDelMes({ ...torno, coeficiente: 0 }, '2027-01')).toBe(0);
    expect(valorNeto(torno, 84.93)).toBe(6915.07);
  });

  it('los meses entre dos periodos cruzan el cambio de año', () => {
    expect(mesesEntre('2026-11', '2027-02')).toEqual(['2026-11', '2026-12', '2027-01', '2027-02']);
    expect(mesesEntre('2027-03', '2027-02')).toEqual([]);
    expect(() => cuotaDelMes(torno, '2027-13')).toThrow();
  });
});

/** Cuadro mes a mes como lo hace la app: cada cuota con lo ya dotado antes. */
function cuadro(a: ActivoParaAmortizar, desde: string, hasta: string): Array<{ periodo: string; importe: number }> {
  let dotado = 0;
  const out: Array<{ periodo: string; importe: number }> = [];
  for (const periodo of mesesEntre(desde, hasta)) {
    const importe = cuotaDelMes(a, periodo, dotado);
    if (importe > 0) out.push({ periodo, importe });
    dotado = suma([dotado, importe]);
  }
  return out;
}

describe('B9-3-05-R1: con importes pequeños el último mes de la vida útil absorbe el resto', () => {
  // Coeficientes como los guarda el alta con «vidaUtil»: 100/años redondeado hacia arriba a tres decimales.
  const casos: Array<[number, number, number]> = [
    [100, 3, 33.334],
    [160, 3, 33.334],
    [100, 12, 8.334],
    [300, 11, 9.091],
  ];
  it.each(casos)('%d € a %d años: la vida útil suma el coste entero y el mes siguiente no dota nada', (coste, anios, coeficiente) => {
    const bien: ActivoParaAmortizar = { coste, valorResidual: 0, amortAcumuladaInicial: 0, coeficiente, fechaInicioAmortizacion: '2027-01-01' };
    const meses = cuadro(bien, '2027-01', `${2027 + anios}-03`);
    expect(meses.filter((m) => m.periodo >= `${2027 + anios}-01`)).toEqual([]);
    expect(suma(meses.map((m) => m.importe))).toBe(coste);
  });

  it('también si la amortización empieza el día 1 de otro mes (100 € a 3 años desde marzo)', () => {
    const bien: ActivoParaAmortizar = { coste: 100, valorResidual: 0, amortAcumuladaInicial: 0, coeficiente: 33.334, fechaInicioAmortizacion: '2027-03-01' };
    const meses = cuadro(bien, '2027-03', '2030-06');
    expect(meses.filter((m) => m.periodo >= '2030-03')).toEqual([]);
    expect(suma(meses.map((m) => m.importe))).toBe(100);
  });

  it('control: los bienes que ya cuadran no cambian (10.000 € a 3 años y 10.000 € al 10 %)', () => {
    const tres: ActivoParaAmortizar = { coste: 10000, valorResidual: 0, amortAcumuladaInicial: 0, coeficiente: 33.334, fechaInicioAmortizacion: '2027-01-01' };
    const m3 = cuadro(tres, '2027-01', '2030-03');
    expect(m3).toHaveLength(36);
    expect(m3[35]).toEqual({ periodo: '2029-12', importe: 282.91 }); // 283,11 de diciembre menos los 0,20 que sobran
    expect(suma(m3.map((m) => m.importe))).toBe(10000);
    const diez: ActivoParaAmortizar = { coste: 10000, valorResidual: 0, amortAcumuladaInicial: 0, coeficiente: 10, fechaInicioAmortizacion: '2027-01-01' };
    const m10 = cuadro(diez, '2027-01', '2037-03');
    expect(m10).toHaveLength(120);
    expect(m10[119].importe).toBe(84.7); // diciembre de un bisiesto: 1000 x 31 / 366
    expect(suma(m10.map((m) => m.importe))).toBe(10000);
  });

  it('control: un coeficiente escrito a mano que se queda corto no se completa solo (33,33 % sobre 10.000 deja 1 €)', () => {
    const corto: ActivoParaAmortizar = { coste: 10000, valorResidual: 0, amortAcumuladaInicial: 0, coeficiente: 33.33, fechaInicioAmortizacion: '2027-01-01' };
    const meses = cuadro(corto, '2027-01', '2030-03');
    expect(meses.filter((m) => m.periodo >= '2030-01')).toEqual([{ periodo: '2030-01', importe: 1 }]);
  });
});
