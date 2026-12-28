// Importes de una factura en su moneda y en la de cuenta (puro).
// - EUR -> EUR: identico al calculo de siempre (copia literal, sin redondear nada).
// - Divisa: la base se convierte por tipo de IVA y la cuota se calcula sobre la
//   base ya convertida (art. 79.Once LIVA); los centimos se reparten por linea.
import {
  calcularImportesFactura,
  calcularLineasDoc,
  convertirLineas,
  cuotaDeBase,
  lineasEspejo,
  repartirCentimos,
  totalesDeLineas,
  type LineaEntrada,
} from '../domain/importesFactura';
import { desgloseIvaPorTipo } from '../services/accounting-engine.service';
import { redondear2 } from '../utils/money';

/**
 * El calculo de siempre (copia de income-invoices.service antes de las divisas), con
 * el redondeo que se le pase: la regla vigente (A-1) o la de D2.
 */
/**
 * La regla vigente (A-1): la de D2 en positivo y, en negativo, el signo por el redondeo
 * del valor absoluto (mitad lejos de cero).
 */
const reglaVigente = (n: number): number => {
  const r = (Math.sign(n) * Math.round(Number((Math.abs(n) * 100).toPrecision(15)))) / 100;
  return r === 0 ? 0 : r;
};

/** La regla de D2 tal como quedó al principio: mitad hacia arriba, también en negativo (-0,525 daba -0,52). */
const reglaD2 = (n: number): number => {
  const r = Math.round(Number((n * 100).toPrecision(15))) / 100;
  return r === 0 ? 0 : r;
};

function calcularTotalesAntiguo(lineas: LineaEntrada[], round2: (n: number) => number = reglaVigente) {
  let baseTotal = 0;
  let ivaTotal = 0;
  let retencionTotal = 0;
  const lineasConTotales = lineas.map((l) => {
    const tipoIva = l.tipoIva ?? 21;
    const tipoRetencion = l.tipoRetencion ?? 0;
    const descuentoPorcentaje = l.descuentoPorcentaje ?? 0;
    const pvpSinDescuento = round2(l.cantidad * l.precioUnitario);
    const descuentoImporte = round2((pvpSinDescuento * descuentoPorcentaje) / 100);
    const baseLine = round2(pvpSinDescuento - descuentoImporte);
    const ivaImporte = round2((baseLine * tipoIva) / 100);
    const retencionImporte = round2((baseLine * tipoRetencion) / 100);
    baseTotal = round2(baseTotal + baseLine);
    ivaTotal = round2(ivaTotal + ivaImporte);
    retencionTotal = round2(retencionTotal + retencionImporte);
    return { baseLine, ivaImporte, retencionImporte, descuentoImporte };
  });
  return { baseTotal, ivaTotal, retencionTotal, totalFactura: round2(baseTotal + ivaTotal - retencionTotal), lineasConTotales };
}

/** Generador pseudoaleatorio reproducible (mulberry32). */
function aleatorio(semilla: number) {
  let a = semilla;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function facturaAleatoria(r: () => number): LineaEntrada[] {
  const n = 1 + Math.floor(r() * 6);
  return Array.from({ length: n }, (_, i) => ({
    descripcion: `L${i}`,
    cantidad: [1, 2, 3, 0.5, 1.25, 7, -1][Math.floor(r() * 7)],
    precioUnitario: Math.round(r() * 1_000_000) / 10_000,
    descuentoPorcentaje: [0, 0, 5, 10, 12.5, 33][Math.floor(r() * 6)],
    tipoIva: [0, 4, 5, 10, 21][Math.floor(r() * 5)],
    tipoRetencion: [0, 0, 7, 15, 19][Math.floor(r() * 5)],
  }));
}

const linea = (precio: number, iva = 21, extra: Partial<LineaEntrada> = {}): LineaEntrada => ({
  descripcion: 'x',
  cantidad: 1,
  precioUnitario: precio,
  tipoIva: iva,
  ...extra,
});

describe('EUR -> EUR: igual que siempre', () => {
  it('1.000 facturas aleatorias dan lo mismo que el calculo antiguo, y la cuenta es copia del documento', () => {
    const r = aleatorio(20261008);
    for (let k = 0; k < 1000; k++) {
      const lineas = facturaAleatoria(r);
      const antiguo = calcularTotalesAntiguo(lineas);
      const nuevo = calcularImportesFactura(lineas, { tipoCambio: 1, mismaMoneda: true });
      expect(nuevo.doc).toEqual({
        baseTotal: antiguo.baseTotal,
        ivaTotal: antiguo.ivaTotal,
        retencionTotal: antiguo.retencionTotal,
        totalFactura: antiguo.totalFactura,
      });
      expect(nuevo.cuenta).toEqual(nuevo.doc);
      nuevo.lineas.forEach((l, i) => {
        expect(l.doc).toEqual({ ...antiguo.lineasConTotales[i], precioUnitario: lineas[i].precioUnitario });
        expect(l.cuenta).toEqual(l.doc);
      });
    }
  });
});

describe('conversion a la moneda de cuenta', () => {
  it('1.000 USD al 21 % a 1,1490: base 870,32, IVA 182,77, total 1.053,09', () => {
    const r = calcularImportesFactura([linea(1000)], { tipoCambio: 1.149, mismaMoneda: false });
    expect(r.doc).toEqual({ baseTotal: 1000, ivaTotal: 210, retencionTotal: 0, totalFactura: 1210 });
    expect(r.cuenta).toEqual({ baseTotal: 870.32, ivaTotal: 182.77, retencionTotal: 0, totalFactura: 1053.09 });
  });

  it('dos tipos de IVA: se convierte la base de cada tipo (no el total)', () => {
    const r = calcularImportesFactura([linea(999.99, 21), linea(100, 10)], { tipoCambio: 1.149, mismaMoneda: false });
    const por = Object.fromEntries(desgloseIvaPorTipo(r.lineas.map((l) => ({ tipoIva: l.tipoIva, ...l.cuenta }))).map((d) => [d.tipoIva, d]));
    expect(por[21]).toMatchObject({ base: 870.31, cuota: 182.77 });
    expect(por[10]).toMatchObject({ base: 87.03, cuota: 8.7 });
    expect(r.cuenta.baseTotal).toBe(957.34);
    expect(r.cuenta.ivaTotal).toBe(191.47);
    expect(r.cuenta.totalFactura).toBe(1148.81);
    // Dividir el total daria un centimo mas: es la diferencia esperada.
    expect(redondear2(1319.99 / 1.149)).toBe(1148.82);
  });

  it('reparto de centimos: 33,33 / 33,33 / 33,34 USD al 21 %', () => {
    const r = calcularImportesFactura([linea(33.33), linea(33.33), linea(33.34)], { tipoCambio: 1.149, mismaMoneda: false });
    expect(r.lineas.map((l) => l.cuenta.baseLine)).toEqual([29.01, 29.01, 29.01]);
    expect(r.cuenta.baseTotal).toBe(87.03);
    expect(r.lineas.map((l) => l.cuenta.ivaImporte)).toEqual([6.1, 6.09, 6.09]);
    expect(r.cuenta.ivaTotal).toBe(18.28);
  });

  it('retencion: por tipo de retencion sobre las bases convertidas', () => {
    const r = calcularImportesFactura([linea(1000, 21, { tipoRetencion: 15 }), linea(500, 21, { tipoRetencion: 15 })], {
      tipoCambio: 1.149,
      mismaMoneda: false,
    });
    expect(r.cuenta.baseTotal).toBe(1305.48);
    expect(r.cuenta.retencionTotal).toBe(redondear2(1305.48 * 0.15));
    expect(r.cuenta.totalFactura).toBe(redondear2(r.cuenta.baseTotal + r.cuenta.ivaTotal - r.cuenta.retencionTotal));
  });

  it('precio y descuento en cuenta: solo informativos', () => {
    const r = calcularImportesFactura([linea(114.9, 21, { cantidad: 2, descuentoPorcentaje: 10 })], { tipoCambio: 1.149, mismaMoneda: false });
    expect(r.lineas[0].cuenta.precioUnitario).toBe(100);
    expect(r.lineas[0].cuenta.descuentoImporte).toBe(redondear2(22.98 / 1.149));
  });

  it('tipo PENDIENTE (borrador sin tipo): la moneda de cuenta queda a cero', () => {
    const r = calcularImportesFactura([linea(1000)], { tipoCambio: null, mismaMoneda: false });
    expect(r.doc.totalFactura).toBe(1210);
    expect(r.cuenta).toEqual({ baseTotal: 0, ivaTotal: 0, retencionTotal: 0, totalFactura: 0 });
  });

  it('invariantes con facturas aleatorias en divisa: cabecera = suma de lineas, total = base + IVA - retencion, libro de IVA = cabecera', () => {
    const rnd = aleatorio(7);
    for (let k = 0; k < 500; k++) {
      const tc = [1.149, 0.8573, 8.9415, 1.0712, 25.31][k % 5];
      const r = calcularImportesFactura(facturaAleatoria(rnd), { tipoCambio: tc, mismaMoneda: false });
      const suma = totalesDeLineas(r.lineas.map((l) => l.cuenta));
      expect(r.cuenta).toEqual(suma);
      expect(r.cuenta.totalFactura).toBe(redondear2(r.cuenta.baseTotal + r.cuenta.ivaTotal - r.cuenta.retencionTotal));
      const libro = desgloseIvaPorTipo(r.lineas.map((l) => ({ tipoIva: l.tipoIva, ...l.cuenta })));
      expect(redondear2(libro.reduce((s, d) => s + d.base, 0))).toBe(r.cuenta.baseTotal);
      expect(redondear2(libro.reduce((s, d) => s + d.cuota, 0))).toBe(r.cuenta.ivaTotal);
      // La cuota de cada tipo es la de su base convertida.
      for (const d of libro) expect(d.cuota).toBe(redondear2((d.base * d.tipoIva) / 100));
    }
  });
});

describe('repartirCentimos', () => {
  it('ajusta al objetivo y desempata por el menor indice', () => {
    expect(repartirCentimos(0.03, [0.01, 0.01, 0.01])).toEqual([0.01, 0.01, 0.01]);
    expect(repartirCentimos(0.04, [0.0133, 0.0133, 0.0133])).toEqual([0.02, 0.01, 0.01]);
    expect(repartirCentimos(0.02, [0.0133, 0.0133, 0.0133])).toEqual([0, 0.01, 0.01]);
    expect(repartirCentimos(5, [])).toEqual([]);
  });

  it('admite signos mezclados y la suma siempre es el objetivo', () => {
    const r = repartirCentimos(-1.01, [-0.505, -0.505, 0.001]);
    expect(redondear2(r.reduce((s, x) => s + x, 0))).toBe(-1.01);
    expect(r.every((x) => !Object.is(x, -0))).toBe(true);
  });

  it('convertirLineas exige un tipo positivo', () => {
    expect(() => convertirLineas(calcularLineasDoc([linea(1)]).lineas, 0)).toThrow();
  });
});

describe('rectificativa total: lineas espejo', () => {
  it('original + rectificativa = 0 exacto en las dos monedas, tambien con precio 0,125', () => {
    for (const lineas of [[linea(1000), linea(999.99, 10)], [linea(0.125, 21, { cantidad: 3 }), linea(0.125, 4, { cantidad: 1 })]]) {
      for (const [tipoCambio, mismaMoneda] of [
        [1, true],
        [1.149, false],
      ] as const) {
        const original = calcularImportesFactura(lineas, { tipoCambio, mismaMoneda });
        const espejo = lineasEspejo(original);
        for (const lado of ['doc', 'cuenta'] as const) {
          for (const k of ['baseTotal', 'ivaTotal', 'retencionTotal', 'totalFactura'] as const) {
            expect(redondear2(original[lado][k] + espejo[lado][k])).toBe(0);
          }
          original.lineas.forEach((l, i) => {
            expect(redondear2(l[lado].baseLine + espejo.lineas[i][lado].baseLine)).toBe(0);
            expect(redondear2(l[lado].ivaImporte + espejo.lineas[i][lado].ivaImporte)).toBe(0);
            expect(espejo.lineas[i][lado].precioUnitario).toBe(l[lado].precioUnitario);
          });
        }
        expect(espejo.lineas.map((l) => l.cantidad)).toEqual(lineas.map((l) => -l.cantidad));
      }
    }
  });
});

// A-1: el redondeo simétrico ya no es solo de las rectificativas; `simetrico` no cambia nada.
describe('redondeo simétrico (en todas las facturas; `simetrico` ya no cambia nada)', () => {
  // Solo lineas en positivo: las facturaAleatoria pueden traer alguna con cantidad -1.
  const enPositivo = (ls: LineaEntrada[]) => ls.map((l) => ({ ...l, cantidad: Math.abs(l.cantidad) }));

  it('en positivo da exactamente lo mismo que el cálculo de siempre (1.000 facturas aleatorias)', () => {
    const r = aleatorio(20261013);
    for (let k = 0; k < 1000; k++) {
      const lineas = enPositivo(facturaAleatoria(r));
      expect(calcularImportesFactura(lineas, { tipoCambio: 1, mismaMoneda: true, simetrico: true })).toEqual(
        calcularImportesFactura(lineas, { tipoCambio: 1, mismaMoneda: true }),
      );
    }
  });

  it('-2,50 € al 21 % da -0,53 de IVA, con y sin `simetrico`', () => {
    const l = [linea(-2.5)];
    // A-1: antes, sin `simetrico`, daba -0,52 (mitad hacia arriba) y no anulaba el 0,53 de una línea de +2,50.
    expect(calcularImportesFactura(l, { tipoCambio: 1, mismaMoneda: true }).doc.ivaTotal).toBe(-0.53);
    expect(calcularImportesFactura(l, { tipoCambio: 1, mismaMoneda: true, simetrico: true }).doc).toEqual({ baseTotal: -2.5, ivaTotal: -0.53, retencionTotal: 0, totalFactura: -3.03 });
  });

  it('la rectificativa recalculada de 1 × 1,005 € es el espejo exacto de la original', () => {
    const original = calcularImportesFactura([linea(1.005)], { tipoCambio: 1, mismaMoneda: true });
    const rect = calcularImportesFactura([{ ...linea(1.005), cantidad: -1 }], { tipoCambio: 1, mismaMoneda: true, simetrico: true });
    expect(rect.doc.totalFactura).toBe(-original.doc.totalFactura);
    expect(rect.lineas[0].doc.baseLine).toBe(-original.lineas[0].doc.baseLine);
    expect(rect.lineas[0].doc.ivaImporte).toBe(-original.lineas[0].doc.ivaImporte);
    // Igual que las líneas espejo que se copian de la original.
    expect(rect.doc).toEqual(lineasEspejo(original).doc);
  });

  it('cientos de líneas en negativo: la rectificativa y su original suman cero', () => {
    const r = aleatorio(13102026);
    for (let k = 0; k < 300; k++) {
      const lineas = enPositivo(facturaAleatoria(r));
      const original = calcularImportesFactura(lineas, { tipoCambio: 1, mismaMoneda: true });
      const rect = calcularImportesFactura(lineas.map((l) => ({ ...l, cantidad: -l.cantidad })), { tipoCambio: 1, mismaMoneda: true, simetrico: true });
      expect(redondear2(original.doc.totalFactura + rect.doc.totalFactura)).toBe(0);
      expect(redondear2(original.doc.ivaTotal + rect.doc.ivaTotal)).toBe(0);
    }
  });
});

describe('D2 (B9-3-01): los empates de medio céntimo suben', () => {
  const doc = (l: LineaEntrada, simetrico = false) => calcularImportesFactura([l], { tipoCambio: 1, mismaMoneda: true, simetrico }).doc;

  it('IVA: 21,50 al 21 % son 4,515 → 4,52 (total 26,02)', () => {
    expect(doc(linea(21.5))).toEqual({ baseTotal: 21.5, ivaTotal: 4.52, retencionTotal: 0, totalFactura: 26.02 });
  });

  it('IVA: 1.430,50 al 21 % son 300,405 → 300,41', () => {
    expect(doc(linea(1430.5)).ivaTotal).toBe(300.41);
  });

  it('retención: 33,30 al 15 % son 4,995 → 5,00', () => {
    expect(doc({ ...linea(33.3), tipoRetencion: 15 }).retencionTotal).toBe(5);
  });

  it('base de línea: 1 × 2,135 son 2,14', () => {
    expect(doc(linea(2.135)).baseTotal).toBe(2.14);
  });

  it('controles: lo que no es empate no se mueve', () => {
    expect(doc(linea(100)).ivaTotal).toBe(21);
    expect(doc(linea(1.005)).baseTotal).toBe(1.01);
    expect(doc(linea(33.3)).ivaTotal).toBe(6.99);
  });

  // A-1: esta prueba fijaba «-0,525 → -0,52» y «-4,515 → -4,51» (mitad hacia arriba en negativo).
  // Con esa convención y D2, una línea de 21,50 (IVA 4,52) y su descuento de -21,50 (IVA -4,51)
  // dejaban un céntimo de IVA. Ahora la mitad va lejos de cero y el negativo es el espejo del positivo.
  it('en negativo, la mitad va lejos de cero también sin `simetrico`: -0,525 → -0,53 y -4,515 → -4,52', () => {
    expect(doc(linea(-2.5)).ivaTotal).toBe(-0.53);
    expect(doc(linea(-21.5)).ivaTotal).toBe(-4.52);
  });

  it('en negativo con simétrico (rectificativas): -21,50 al 21 % son -4,52', () => {
    expect(doc(linea(-21.5), true).ivaTotal).toBe(-4.52);
  });
});

// A-1: con D2 el positivo subía en el empate (21,50 al 21 % = 4,52) y su espejo negativo
// no (-4,515 daba -4,51): una línea y su descuento en negativo dejaban un céntimo de IVA.
// Regla única: mitad lejos de cero, también en las facturas normales.
describe('A-1: una línea y su espejo negativo se anulan al céntimo', () => {
  const normal = (lineas: LineaEntrada[], extra: { cuotaPorTipo?: boolean } = {}) => calcularImportesFactura(lineas, { tipoCambio: 1, mismaMoneda: true, ...extra });
  const CERO = { baseTotal: 0, ivaTotal: 0, retencionTotal: 0, totalFactura: 0 };

  it('100,00 + 21,50 − 21,50 al 21 %: IVA 21,00 y total 121,00', () => {
    expect(calcularLineasDoc([linea(100), linea(21.5), linea(-21.5)]).totales).toEqual({ baseTotal: 100, ivaTotal: 21, retencionTotal: 0, totalFactura: 121 });
  });

  it('21,50 − 21,50 al 21 %: 0 / 0 / 0', () => {
    expect(calcularLineasDoc([linea(21.5), linea(-21.5)]).totales).toEqual(CERO);
  });

  it('retención y base de línea: 33,30 − 33,30 al 15 % y 2,135 − 2,135 se anulan', () => {
    expect(normal([linea(33.3, 21, { tipoRetencion: 15 }), linea(-33.3, 21, { tipoRetencion: 15 })]).doc).toEqual(CERO);
    expect(normal([linea(2.135), linea(-2.135)]).doc).toEqual(CERO);
  });

  it('plantilla A (cuota por tipo): −1.430,50 al 21 % son −300,41, como 1.430,50 da 300,41', () => {
    expect(cuotaDeBase(1430.5, 21)).toBe(300.41);
    expect(cuotaDeBase(-1430.5, 21)).toBe(-300.41);
    expect(normal([linea(-1430.5)], { cuotaPorTipo: true }).doc.ivaTotal).toBe(-300.41);
  });

  it('2.000 facturas aleatorias: con el espejo negativo de todas sus líneas, base, IVA, retención y total quedan a 0 (documento y cuenta)', () => {
    const r = aleatorio(20261228);
    for (let k = 0; k < 2000; k++) {
      const lineas = facturaAleatoria(r).map((l) => (r() < 0.3 ? { ...l, precioUnitario: Math.round(l.precioUnitario * 100) / 100 + 0.005 } : l));
      const conEspejo = [...lineas, ...lineas.map((l) => ({ ...l, cantidad: -l.cantidad }))];
      const cuotaPorTipo = k % 3 === 0;
      const enDivisa = k % 4 === 0;
      const res = calcularImportesFactura(conEspejo, { tipoCambio: enDivisa ? 1.149 : 1, mismaMoneda: !enDivisa, cuotaPorTipo });
      expect(res.doc).toEqual(CERO);
      expect(res.cuenta).toEqual(CERO);
    }
  });

  it('2.000 facturas aleatorias sin negativos: dan lo mismo que con la regla de D2 (mitad hacia arriba)', () => {
    const r = aleatorio(28122026);
    for (let k = 0; k < 2000; k++) {
      const lineas = facturaAleatoria(r).map((l) => ({ ...l, cantidad: Math.abs(l.cantidad), ...(r() < 0.3 ? { precioUnitario: Math.round(l.precioUnitario * 100) / 100 + 0.005 } : {}) }));
      const d2 = calcularTotalesAntiguo(lineas, reglaD2);
      const nuevo = normal(lineas);
      expect(nuevo.doc).toEqual({ baseTotal: d2.baseTotal, ivaTotal: d2.ivaTotal, retencionTotal: d2.retencionTotal, totalFactura: d2.totalFactura });
      nuevo.lineas.forEach((l, i) => expect(l.doc).toEqual({ ...d2.lineasConTotales[i], precioUnitario: lineas[i].precioUnitario }));
    }
  });
});
