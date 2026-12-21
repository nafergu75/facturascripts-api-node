/**
 * FIS-04: IVA soportado no deducible y deduccion parcial por linea por los
 * LIMITES de los arts. 95 y 96 LIVA (p. ej. turismo al 50 %), que no es la
 * prorrata (arts. 102-106 LIVA, que la app no aplica). Cada linea de gasto lleva
 * el % de su IVA que se deduce (100 por defecto). Criterio del manual de IVA
 * 2026 de la AEAT (ejemplo del turismo en el 390): en las casillas de deduccion
 * del 303 y del 390 van la BASE DE LA PARTE DEDUCIBLE y la cuota deducible, y la
 * base de la parte no deducible va en la [232] del 390. Mismo redondeo que el
 * asiento (parteDeducibleCentimos, al centimo y linea a linea); la parte no
 * deducible de la cuota es mas gasto en la cuenta de la linea. El libro de IVA
 * sigue con la base y la cuota enteras.
 * Puro: sin BD (el asiento se escribe en un `tx` falso).
 */
import { agregar303, agregar390, soloParteDeducible } from '../services/impuestosCalculo.service';
import { entrada390Desde } from '../services/borradoresAeat.service';
import { datosContablesGasto } from '../services/expense-invoices.service';
import { contabilizarFacturaGasto } from '../services/accounting-engine.service';
import { construirModelo390 } from '../aeat/oficial/modelo390';
import { validarReglasFiscales } from '../services/ajustesFiscales.service';
import { AJUSTES_FISCALES_POR_DEFECTO } from '../domain/ajustes.model';
import { periodoFiscal } from '../services/nominas/fiscal';
import { notaLibroRecibidas, parteDeducibleCentimos, porcentajeDeducibleDe } from '../domain/iva-deducible.model';
import type { FacturaFiscal } from '../domain/impuestos.model';

const ID = { nif: 'b98765431', razonSocial: 'Ifbiosoluciones, S.L.', actividad: 'Comercio al por mayor', presenta347: true };
const T1T = periodoFiscal(2027, '1T');

type Linea = FacturaFiscal['lineas'][number] & { porcentajeDeducible?: number };
const compra = (id: string, lineas: Linea[], extra: Partial<FacturaFiscal> = {}): FacturaFiscal => ({
  idFactura: id,
  tipo: 'compra',
  cifnif: 'B12345678',
  nombreTercero: 'Proveedor, S.L.',
  fecha: '2027-02-10',
  operacion: 'interior',
  lineas,
  ...extra,
});

const T1 = compra('T1', [
  { tipoIva: 21, base: 1000, cuota: 210, porcentajeDeducible: 50 },
  { tipoIva: 21, base: 300, cuota: 63 },
]);
const T2 = compra('T2', [{ tipoIva: 21, base: 100, cuota: 21, porcentajeDeducible: 0 }]);
const T3 = compra('T3', [{ tipoIva: 21, base: 10.05, cuota: 2.11, porcentajeDeducible: 50 }]);
// C2: la intracomunitaria llega como la guarda el alta (linea al 0 % y sin cuota).
const T5 = compra('T5', [{ tipoIva: 0, base: 1000, cuota: 0, porcentajeDeducible: 50 }], { operacion: 'intracomunitaria', cifnif: 'DE123456789', paisTercero: 'DE' });

const casillas = (fs: FacturaFiscal[]) => agregar303(fs, T1T).casillasOficiales ?? {};
const k = (c: Record<string, number>, n: string) => c[n] ?? 0;

describe('helpers del IVA deducible (FIS-04)', () => {
  it('parteDeducibleCentimos: al céntimo, simétrica en los abonos', () => {
    expect(parteDeducibleCentimos(1005, 50)).toBe(503);
    expect(parteDeducibleCentimos(-1005, 50)).toBe(-503);
    expect(parteDeducibleCentimos(211, 100)).toBe(211);
    expect(parteDeducibleCentimos(211, 0)).toBe(0);
  });
  it('porcentajeDeducibleDe: la marca antigua deducible:false vale 0 %', () => {
    expect(porcentajeDeducibleDe({}, {})).toBe(100);
    expect(porcentajeDeducibleDe({}, { porcentajeDeducible: 50 })).toBe(50);
    expect(porcentajeDeducibleDe({ deducible: false }, { porcentajeDeducible: 50 })).toBe(0);
  });
});

describe('303 con IVA no deducible por línea (FIS-04)', () => {
  it('T1: interior al 50 % y al 100 %: [28] 800 (base deducible), [29] 168, [45] 168', () => {
    const c = casillas([T1]);
    expect([k(c, '28'), k(c, '29'), k(c, '45')]).toEqual([800, 168, 168]);
  });

  it('T2: línea al 0 %: nada en [28], [29] ni [45]', () => {
    const c = casillas([T2]);
    expect([k(c, '28'), k(c, '29'), k(c, '45')]).toEqual([0, 0, 0]);
  });

  it('T3: base y cuota deducibles redondeadas al céntimo (502,5 → 503 y 105,5 → 106)', () => {
    const c = casillas([T3]);
    expect([k(c, '28'), k(c, '29')]).toEqual([5.03, 1.06]);
  });

  it('T4: abono simétrico en [40]/[41]', () => {
    const c = casillas([compra('T4', [{ tipoIva: 21, base: -10.05, cuota: -2.11, porcentajeDeducible: 50 }], { rectificativa: true })]);
    expect([k(c, '40'), k(c, '41')]).toEqual([-5.03, -1.06]);
  });

  it('T5: intracomunitaria al 50 %: autodevengo entero, deducción (base y cuota) a la mitad', () => {
    const c = casillas([T5]);
    expect([k(c, '10'), k(c, '11'), k(c, '36'), k(c, '37'), k(c, '46')]).toEqual([1000, 210, 500, 105, 105]);
  });

  it('T6: inversión del sujeto pasivo al 0 %: [12]/[13] enteros, nada deducible', () => {
    const c = casillas([compra('T6', [{ tipoIva: 21, base: 2000, cuota: 420, porcentajeDeducible: 0 }], { isp: true })]);
    expect([k(c, '12'), k(c, '13'), k(c, '28'), k(c, '29'), k(c, '46')]).toEqual([2000, 420, 0, 0, 420]);
  });

  it('pantalla del 303 (ivaDeducible): la misma base y cuota deducibles', () => {
    const m = agregar303([T1, T2], T1T);
    expect(m.ivaDeducible).toEqual([{ tipo: 21, base: 800, cuota: 168 }]);
    expect(m.totalBaseDeducible).toBe(800);
  });

  it('sin porcentaje o al 100 %: soloParteDeducible no cambia nada', () => {
    const f = compra('X', [{ tipoIva: 21, base: 100, cuota: 21 }]);
    expect(soloParteDeducible([f])[0].lineas).toEqual(f.lineas);
  });
});

describe('390 con IVA no deducible por línea (FIS-04)', () => {
  it('T7: resumenDeducible y totalCuotaDeducible solo con la parte deducible', () => {
    const d = agregar390([T1, T2], 2027);
    expect(d.resumenDeducible).toEqual([{ tipo: 21, base: 800, cuota: 168 }]);
    expect(d.totalCuotaDeducible).toBe(168);
  });

  it('T7b (C1): una intracomunitaria al 50 % no suma IVA deducible en el resumen (igual que al 100 %)', () => {
    const intra = compra('I', [{ tipoIva: 0, base: 1000, cuota: 0, porcentajeDeducible: 50 }], { operacion: 'intracomunitaria', cifnif: 'DE123456789' });
    const al100 = compra('I', [{ tipoIva: 0, base: 1000, cuota: 0 }], { operacion: 'intracomunitaria', cifnif: 'DE123456789' });
    const d = agregar390([T1, T2, intra], 2027);
    expect(d.totalCuotaDeducible).toBe(168);
    expect(d.resumenDeducible).toEqual([{ tipo: 21, base: 800, cuota: 168 }]);
    expect(agregar390([T1, T2, al100], 2027).totalCuotaDeducible).toBe(168);
  });

  it('T8: entrada390Desde y [232] de la página 7', () => {
    const { entrada } = entrada390Desde([T1, T2, T5], 2027, ID);
    expect(entrada.deducibleInterior).toEqual([{ tipo: 21, base: 800, cuota: 168 }]);
    expect(entrada.adquisicionesIntraBienes).toEqual([{ tipo: 21, base: 1000, cuota: 210 }]);
    expect(entrada.deducibleIntraBienes).toEqual([{ tipo: 21, base: 500, cuota: 105 }]);
    expect(entrada.baseNoDeducible).toBe(1100);
    const d = construirModelo390(entrada);
    expect(d.paginas.some((p) => p.codigo === '07000')).toBe(true);
    expect(d.casillas['232']).toBe(1100);
  });

  it('la marca antigua deducible:false da en [232] lo mismo que antes (toda la base)', () => {
    const { entrada } = entrada390Desde([compra('V', [{ tipoIva: 21, base: 200, cuota: 42 }], { deducible: false })], 2027, ID);
    expect(entrada.baseNoDeducible).toBe(200);
  });

  it('rev:FIS-04 (4): una línea sin IVA que no se autoliquida no entra en [232] aunque traiga %', () => {
    const exenta = compra('E', [{ tipoIva: 0, base: 400, cuota: 0, porcentajeDeducible: 0 }]);
    const fueraUe = compra('F', [{ tipoIva: 0, base: 300, cuota: 0, porcentajeDeducible: 50 }], { operacion: 'exportacion', cifnif: 'US123', paisTercero: 'US' });
    expect(entrada390Desde([exenta, fueraUe], 2027, ID).entrada.baseNoDeducible).toBe(0);
    // Las que llevan IVA o se autoliquidan (T1, T2 y la intracomunitaria T5) siguen igual.
    expect(entrada390Desde([T1, T2, T5, exenta, fueraUe], 2027, ID).entrada.baseNoDeducible).toBe(1100);
  });
});

describe('base y cuota deducibles en el resto de casillas (FIS-04)', () => {
  const inversion = compra('INV', [{ tipoIva: 21, base: 20000, cuota: 4200, porcentajeDeducible: 50, inversion: true }]);
  const isp = compra('ISP', [{ tipoIva: 21, base: 2000, cuota: 420, porcentajeDeducible: 50 }], { isp: true });
  const dua = compra('DUA', [{ tipoIva: 21, base: 1000, cuota: 210, porcentajeDeducible: 50 }], { operacion: 'exportacion', cifnif: 'US123', paisTercero: 'US' });
  const duaInversion = compra('DUAI', [{ tipoIva: 21, base: 8000, cuota: 1680, porcentajeDeducible: 50, inversion: true }], { operacion: 'exportacion', cifnif: 'US123', paisTercero: 'US' });
  const intraInversion = compra('II', [{ tipoIva: 0, base: 6000, cuota: 0, porcentajeDeducible: 50, inversion: true }], { operacion: 'intracomunitaria', cifnif: 'DE123456789', paisTercero: 'DE' });
  const abono = compra('AB', [{ tipoIva: 21, base: -10.05, cuota: -2.11, porcentajeDeducible: 50 }], { rectificativa: true });

  it('bien de inversión al 50 %: [30] y [31] a la mitad; 390 [50]/[51] igual', () => {
    const c = casillas([inversion]);
    expect([k(c, '28'), k(c, '30'), k(c, '31'), k(c, '45')]).toEqual([0, 10000, 2100, 2100]);
    const { entrada } = entrada390Desde([inversion], 2027, ID);
    expect(entrada.deducibleInteriorInversion).toEqual([{ tipo: 21, base: 10000, cuota: 2100 }]);
  });

  it('inversión del sujeto pasivo al 50 %: [12]/[13] enteros y [28]/[29] a la mitad', () => {
    const c = casillas([isp]);
    expect([k(c, '12'), k(c, '13'), k(c, '28'), k(c, '29'), k(c, '46')]).toEqual([2000, 420, 1000, 210, 210]);
  });

  it('importación (DUA) al 50 %: [32] y [33] a la mitad; bien de inversión en [34]/[35]; 390 [52]-[55]', () => {
    const c = casillas([dua, duaInversion]);
    expect([k(c, '32'), k(c, '33'), k(c, '34'), k(c, '35')]).toEqual([500, 105, 4000, 840]);
    const { entrada } = entrada390Desde([dua, duaInversion], 2027, ID);
    expect(entrada.importaciones).toEqual([{ tipo: 21, base: 500, cuota: 105 }]);
    expect(entrada.importacionesInversion).toEqual([{ tipo: 21, base: 4000, cuota: 840 }]);
  });

  it('intracomunitaria de bien de inversión al 50 %: [38] y [39] a la mitad; 390 [58]/[59] igual', () => {
    const c = casillas([intraInversion]);
    expect([k(c, '10'), k(c, '11'), k(c, '38'), k(c, '39')]).toEqual([6000, 1260, 3000, 630]);
    const { entrada } = entrada390Desde([intraInversion], 2027, ID);
    expect(entrada.deducibleIntraBienesInversion).toEqual([{ tipo: 21, base: 3000, cuota: 630 }]);
  });

  it('abono que hereda el 50 %: 390 rectificación de deducciones [639]/[62] con la base deducible', () => {
    const { entrada } = entrada390Desde([abono], 2027, ID);
    expect(entrada.rectificacionDeducciones).toEqual({ base: -5.03, cuota: -1.06 });
  });

  it('el borrador del 390 (fichero oficial): interior al 21 % con la base deducible en [605] y la cuota deducible en [606]', () => {
    const d = construirModelo390(entrada390Desde([T1], 2027, ID).entrada);
    expect([d.casillas['605'], d.casillas['606']]).toEqual([800, 168]);
  });

  // rev:FIS-04 (4cf6c9f): una cuota autoliquidada cuya parte deducible se redondea a 0 no debe volver a
  // calcularse desde la base (el 390 deducia IVA que ni el 303 ni la 472 deducen).
  const intraUe = { operacion: 'intracomunitaria' as const, cifnif: 'DE123456789', paisTercero: 'DE' };
  const intraMinima = compra('IM', [{ tipoIva: 0, base: 1, cuota: 0, porcentajeDeducible: 1 }], intraUe);

  it('rev: intracomunitaria con la parte deducible redondeada a 0: 390 base 0,01 y cuota 0, igual que [36]/[37]', () => {
    const c = casillas([intraMinima]);
    expect([k(c, '10'), k(c, '11'), k(c, '36'), k(c, '37')]).toEqual([1, 0.21, 0.01, 0]);
    const { entrada } = entrada390Desde([intraMinima], 2027, ID);
    expect(entrada.adquisicionesIntraBienes).toEqual([{ tipo: 21, base: 1, cuota: 0.21 }]);
    expect(entrada.deducibleIntraBienes).toEqual([{ tipo: 21, base: 0.01, cuota: 0 }]);
  });

  it('rev: lo mismo en bienes de inversión [58]/[59] y en servicios intracomunitarios', () => {
    const inv = compra('IMI', [{ tipoIva: 0, base: 1, cuota: 0, porcentajeDeducible: 1, inversion: true }], intraUe);
    const serv = compra('IMS', [{ tipoIva: 0, base: 1, cuota: 0, porcentajeDeducible: 1 }], { ...intraUe, tipoGasto: 'SERVICIOS' });
    const c = casillas([inv]);
    expect([k(c, '38'), k(c, '39')]).toEqual([0.01, 0]);
    const { entrada } = entrada390Desde([inv, serv], 2027, ID);
    expect(entrada.deducibleIntraBienesInversion).toEqual([{ tipo: 21, base: 0.01, cuota: 0 }]);
    expect(entrada.deducibleIntraServicios).toEqual([{ tipo: 21, base: 0.01, cuota: 0 }]);
  });

  it('rev: abono intracomunitario con la parte deducible redondeada a 0: rectificación de deducciones con cuota 0', () => {
    const abonoIntra = compra('AIM', [{ tipoIva: 0, base: -1, cuota: 0, porcentajeDeducible: 1 }], { ...intraUe, rectificativa: true });
    const c = casillas([abonoIntra]);
    expect([k(c, '40'), k(c, '41')]).toEqual([-0.01, 0]);
    const { entrada } = entrada390Desde([abonoIntra], 2027, ID);
    expect(entrada.rectificacionDeducciones).toEqual({ base: -0.01, cuota: 0 });
  });

  it('rev: la intracomunitaria al 100 % y al 50 % siguen igual (cuota autoliquidada entera o a la mitad)', () => {
    const al100 = compra('I100', [{ tipoIva: 0, base: 1000, cuota: 0 }], intraUe);
    expect(entrada390Desde([al100], 2027, ID).entrada.deducibleIntraBienes).toEqual([{ tipo: 21, base: 1000, cuota: 210 }]);
    expect(entrada390Desde([T5], 2027, ID).entrada.deducibleIntraBienes).toEqual([{ tipo: 21, base: 500, cuota: 105 }]);
  });

  it('rev (nit): un DUA cuya cuota deducible se redondea a 0 sigue en el 390 con su base deducible, como en [32]/[33]', () => {
    const duaMinimo = compra('DM', [{ tipoIva: 21, base: 1, cuota: 0.21, porcentajeDeducible: 1 }], { operacion: 'exportacion', cifnif: 'US123', paisTercero: 'US' });
    const c = casillas([duaMinimo]);
    expect([k(c, '32'), k(c, '33')]).toEqual([0.01, 0]);
    expect(entrada390Desde([duaMinimo], 2027, ID).entrada.importaciones).toEqual([{ tipo: 21, base: 0.01, cuota: 0 }]);
  });
});

// ---------------------------------------------------------------------------
// Criterio del manual de IVA 2026 de la AEAT (ejemplo del turismo en el 390)
// ---------------------------------------------------------------------------

describe('manual de IVA 2026: base de la parte deducible en las casillas de deducción y el resto en [232] (FIS-04)', () => {
  // Turismo de 30.000 € + 6.300 € de IVA, deducible al 50 % (art. 95.Tres.2.º LIVA).
  const turismo = (extra: Partial<Linea> = {}) => compra('TUR', [{ tipoIva: 21, base: 30000, cuota: 6300, porcentajeDeducible: 50, ...extra }]);

  it('ejemplo del manual (bien de inversión): 303 [30]/[31] 15.000/3.150; 390 [50]/[51] y [613]/[614] 15.000/3.150 y [232] 15.000', () => {
    const f = turismo({ inversion: true });
    const c = casillas([f]);
    expect([k(c, '28'), k(c, '29'), k(c, '30'), k(c, '31'), k(c, '45')]).toEqual([0, 0, 15000, 3150, 3150]);
    const { entrada } = entrada390Desde([f], 2027, ID);
    expect(entrada.deducibleInteriorInversion).toEqual([{ tipo: 21, base: 15000, cuota: 3150 }]);
    expect(entrada.baseNoDeducible).toBe(15000);
    const d = construirModelo390(entrada);
    expect([d.casillas['50'], d.casillas['51'], d.casillas['613'], d.casillas['614']]).toEqual([15000, 3150, 15000, 3150]);
    // Bienes corrientes: nada ([605]/[606] es el interior corriente al 21 % en el diseño del 390).
    expect([d.casillas['48'] ?? 0, d.casillas['49'] ?? 0, d.casillas['605'] ?? 0, d.casillas['606'] ?? 0]).toEqual([0, 0, 0, 0]);
    expect(d.casillas['232']).toBe(15000);
    // La base no se cuenta dos veces: deducible + [232] = la base de la factura.
    expect((d.casillas['50'] as number) + (d.casillas['232'] as number)).toBe(30000);
  });

  it('el mismo caso en gasto corriente: 303 [28]/[29] 15.000/3.150; 390 [48]/[49] y [605]/[606] 15.000/3.150 y [232] 15.000', () => {
    const f = turismo();
    const c = casillas([f]);
    expect([k(c, '28'), k(c, '29'), k(c, '30'), k(c, '31'), k(c, '45')]).toEqual([15000, 3150, 0, 0, 3150]);
    const { entrada } = entrada390Desde([f], 2027, ID);
    expect(entrada.deducibleInterior).toEqual([{ tipo: 21, base: 15000, cuota: 3150 }]);
    const d = construirModelo390(entrada);
    expect([d.casillas['48'], d.casillas['49'], d.casillas['605'], d.casillas['606'], d.casillas['232']]).toEqual([15000, 3150, 15000, 3150, 15000]);
    // Pantalla del 303 y resumen del 390, con el mismo criterio.
    expect(agregar303([f], T1T).ivaDeducible).toEqual([{ tipo: 21, base: 15000, cuota: 3150 }]);
    expect(agregar390([f], 2027).resumenDeducible).toEqual([{ tipo: 21, base: 15000, cuota: 3150 }]);
  });

  it('prorrata (arts. 102-106 LIVA): la app no la aplica y no se puede activar; el % por línea es el límite de los arts. 95 y 96', () => {
    // Con prorrata la base iría entera y solo se reduciría la cuota; la app no la tiene, y el ajuste se rechaza.
    expect(() => validarReglasFiscales({ ...AJUSTES_FISCALES_POR_DEFECTO, prorrata: 80 })).toThrow(/prorrata/i);
    // El % por línea NO es una prorrata: reparte la base entre deducción y [232] (art. 95/96), no la deja entera.
    const { entrada } = entrada390Desde([turismo()], 2027, ID);
    const d = construirModelo390(entrada);
    expect(d.casillas['48']).toBe(15000);
    expect(d.casillas['232']).toBe(15000);
    // Sin exentas sin derecho a deducción no hay datos de prorrata en la página 7 ([115]-[118]).
    expect([d.casillas['115'], d.casillas['117'], d.casillas['118']]).toEqual([undefined, undefined, undefined]);
  });

  it('la suma de los cuatro 303 del año cuadra con el 390, casilla a casilla de deducción', () => {
    const intraUe = { operacion: 'intracomunitaria' as const, cifnif: 'DE123456789', paisTercero: 'DE' };
    const fueraUe = { operacion: 'exportacion' as const, cifnif: 'US123', paisTercero: 'US' };
    const facturas = [
      // 1T: turismo (gasto corriente) al 50 % y una línea al 100 %; redondeo al céntimo.
      compra('Q1', [{ tipoIva: 21, base: 1000, cuota: 210, porcentajeDeducible: 50 }, { tipoIva: 21, base: 300, cuota: 63 }], { fecha: '2027-02-10' }),
      compra('Q1b', [{ tipoIva: 21, base: 10.05, cuota: 2.11, porcentajeDeducible: 50 }], { fecha: '2027-03-01' }),
      // 2T: el turismo del manual como bien de inversión y una línea al 0 %.
      compra('Q2', [{ tipoIva: 21, base: 30000, cuota: 6300, porcentajeDeducible: 50, inversion: true }], { fecha: '2027-05-10' }),
      compra('Q2b', [{ tipoIva: 21, base: 100, cuota: 21, porcentajeDeducible: 0 }], { fecha: '2027-06-10' }),
      // 3T: intracomunitaria de bienes y de servicios, DUA corriente y de inversión.
      compra('Q3', [{ tipoIva: 0, base: 1000, cuota: 0, porcentajeDeducible: 50 }], { ...intraUe, fecha: '2027-07-10' }),
      compra('Q3s', [{ tipoIva: 0, base: 333.33, cuota: 0, porcentajeDeducible: 33 }], { ...intraUe, tipoGasto: 'SERVICIOS', fecha: '2027-07-11' }),
      compra('Q3i', [{ tipoIva: 0, base: 6000, cuota: 0, porcentajeDeducible: 50, inversion: true }], { ...intraUe, fecha: '2027-08-11' }),
      compra('Q3d', [{ tipoIva: 21, base: 1000, cuota: 210, porcentajeDeducible: 50 }], { ...fueraUe, fecha: '2027-09-01' }),
      compra('Q3di', [{ tipoIva: 21, base: 8000, cuota: 1680, porcentajeDeducible: 50, inversion: true }], { ...fueraUe, fecha: '2027-09-02' }),
      // 4T: inversión del sujeto pasivo al 50 % y un abono que hereda el 50 %.
      compra('Q4', [{ tipoIva: 21, base: 2000, cuota: 420, porcentajeDeducible: 50 }], { isp: true, fecha: '2027-10-10' }),
      compra('Q4a', [{ tipoIva: 21, base: -10.05, cuota: -2.11, porcentajeDeducible: 50 }], { rectificativa: true, fecha: '2027-11-10' }),
    ];
    const suma303: Record<string, number> = {};
    for (const p of ['1T', '2T', '3T', '4T'] as const) {
      const c = agregar303(facturas, periodoFiscal(2027, p)).casillasOficiales ?? {};
      for (const [n, v] of Object.entries(c)) if (typeof v === 'number') suma303[n] = Math.round(((suma303[n] ?? 0) + v) * 100) / 100;
    }
    const s = (n: string) => suma303[n] ?? 0;
    const d = construirModelo390(entrada390Desde(facturas, 2027, ID).entrada);
    const c390 = (n: string) => Number(d.casillas[n] ?? 0);
    const r2 = (n: number) => Math.round(n * 100) / 100;
    expect([c390('48'), c390('49')]).toEqual([s('28'), s('29')]);
    expect([c390('50'), c390('51')]).toEqual([s('30'), s('31')]);
    expect([c390('52'), c390('53')]).toEqual([s('32'), s('33')]);
    expect([c390('54'), c390('55')]).toEqual([s('34'), s('35')]);
    expect([r2(c390('56') + c390('597')), r2(c390('57') + c390('598'))]).toEqual([s('36'), s('37')]);
    expect([c390('58'), c390('59')]).toEqual([s('38'), s('39')]);
    expect([c390('639'), c390('62')]).toEqual([s('40'), s('41')]);
    expect(c390('64')).toBe(s('45'));
    // Y con la base deducible, no la entera: [48] = 500 + 300 + 5,03 + 1.000 (ISP).
    expect(c390('48')).toBe(1805.03);
    expect(c390('50')).toBe(15000);
  });
});

// ---------------------------------------------------------------------------
// Asiento
// ---------------------------------------------------------------------------

const linea = (o: { cuenta: string; base: number; tipoIva: number; iva: number; pct?: number }) => ({
  id: `l-${o.cuenta}-${o.base}`,
  descripcion: 'Línea',
  cantidad: 1,
  precioUnitario: o.base,
  baseLine: o.base,
  descuentoPorcentaje: 0,
  descuentoImporte: 0,
  tipoIva: o.tipoIva,
  ivaImporte: o.iva,
  tipoRetencion: 0,
  retencionImporte: 0,
  accountCode: o.cuenta,
  ...(o.pct !== undefined ? { porcentajeDeducible: o.pct } : {}),
});

type Factura = Parameters<typeof datosContablesGasto>[0];
const factura = (lineas: ReturnType<typeof linea>[], extra: Partial<Factura> = {}): Factura => {
  const base = lineas.reduce((a, l) => a + Math.round(l.baseLine * 100), 0) / 100;
  const iva = lineas.reduce((a, l) => a + Math.round(l.ivaImporte * 100), 0) / 100;
  return {
    numeroCompleto: 'G-2027/1',
    numeroFacturaProveedor: 'P-1',
    fechaEmision: '2027-02-10',
    fechaRegistro: null,
    tipoGasto: 'COMPRA',
    tipoIva: 21,
    tipoRetencion: 0,
    baseTotal: base,
    ivaTotal: iva,
    retencionTotal: 0,
    totalFactura: Math.round((base + iva) * 100) / 100,
    lineas: lineas as unknown as Factura['lineas'],
    ...extra,
  } as Factura;
};

async function contabilizar(f: Factura, s: { pais: string; nifCif: string }, cuentaAcreedor: string) {
  const datos = datosContablesGasto(f, { id: 's1', nombreFiscal: 'Proveedor', ...s }, { estadoAsiento: 'POSTED', cuentaAcreedor });
  let apuntes: Array<{ accountCode: string; accountName: string; debe: number; haber: number }> = [];
  let libro: Array<{ baseImponible: number; tipoIva: number; cuotaIva: number }> = [];
  const tx = {
    journalEntry: {
      create: jest.fn(async ({ data }: any) => {
        apuntes = data.lineas.createMany.data;
        return { id: 'as1' };
      }),
    },
    vATBook: { createMany: jest.fn(async ({ data }: any) => (libro = data)) },
    retentionBook: { createMany: jest.fn(async () => ({})) },
  };
  await contabilizarFacturaGasto('c1', 'f1', { ...datos, sinLibroIva: false, fechaComprobada: true, numeroFacturaProveedor: null, cuentaAcreedor }, tx as any);
  const saldo = (cuenta: string, nombre?: RegExp) =>
    Math.round(apuntes.filter((a) => a.accountCode === cuenta && (!nombre || nombre.test(a.accountName))).reduce((x, a) => x + a.debe * 100 - a.haber * 100, 0)) / 100;
  return { apuntes, libro, saldo };
}

describe('asiento con IVA no deducible (FIS-04)', () => {
  it('T9: la parte no deducible va a la cuenta de la línea; la 472 solo la deducible; el libro entero', async () => {
    const f = factura(
      [linea({ cuenta: '621', base: 1000, tipoIva: 21, iva: 210, pct: 50 }), linea({ cuenta: '629', base: 300, tipoIva: 21, iva: 63, pct: 100 })],
      { tipoGasto: 'SERVICIO_PROFESIONAL' },
    );
    expect(f.totalFactura).toBe(1573);
    const { saldo, libro, apuntes } = await contabilizar(f, { pais: 'ES', nifCif: 'B12345678' }, '4100001');
    expect(saldo('621')).toBe(1105);
    expect(saldo('629')).toBe(300);
    expect(saldo('472', /IVA soportado 21 %/)).toBe(168);
    expect(saldo('4100001')).toBe(-1573);
    const debe = apuntes.reduce((a, x) => a + Math.round(x.debe * 100), 0);
    const haber = apuntes.reduce((a, x) => a + Math.round(x.haber * 100), 0);
    expect(debe).toBe(haber);
    expect(libro).toHaveLength(1);
    expect(libro[0]).toMatchObject({ tipoIva: 21, baseImponible: 1300, cuotaIva: 273 });
  });

  it('T10: intracomunitaria al 50 %: 600 1.105, 472 autoliquidado 105, 477 210', async () => {
    const f = factura([linea({ cuenta: '600', base: 1000, tipoIva: 0, iva: 0, pct: 50 })]);
    const { saldo } = await contabilizar(f, { pais: 'DE', nifCif: 'DE123456789' }, '4000001');
    expect(saldo('600')).toBe(1105);
    expect(saldo('472', /autoliquidado 21 %/)).toBe(105);
    expect(saldo('477')).toBe(-210);
    expect(saldo('4000001')).toBe(-1000);
  });

  it('T11: coherencia al céntimo con el 303 (T3): 472 1,06 y gasto 11,10', async () => {
    const f = factura([linea({ cuenta: '600', base: 10.05, tipoIva: 21, iva: 2.11, pct: 50 })]);
    const { saldo } = await contabilizar(f, { pais: 'ES', nifCif: 'B12345678' }, '4000001');
    expect(saldo('472')).toBe(casillas([T3])['29']);
    expect(saldo('472')).toBe(1.06);
    expect(saldo('600')).toBe(11.1);
  });

  it('sin porcentaje: el asiento de siempre (600 la base, 472 toda la cuota)', async () => {
    const f = factura([linea({ cuenta: '600', base: 100, tipoIva: 21, iva: 21 })]);
    const { saldo } = await contabilizar(f, { pais: 'ES', nifCif: 'B12345678' }, '4000001');
    expect([saldo('600'), saldo('472')]).toEqual([100, 21]);
  });
});

describe('libro de facturas recibidas (C3)', () => {
  it('avisa del IVA no deducible que llevan las cuotas', () => {
    expect(notaLibroRecibidas({ autoliquidado: 0, noDeducible: 0, noDeducibleAutoliquidado: 0 })).toBeNull();
    expect(notaLibroRecibidas({ autoliquidado: 0, noDeducible: 105, noDeducibleAutoliquidado: 0 })).toBe(
      'Las cuotas incluyen 105,00 € de IVA no deducible: no está en la 472 ni en el 303.',
    );
    expect(notaLibroRecibidas({ autoliquidado: 231.01, noDeducible: 0, noDeducibleAutoliquidado: 0 })).toBe(
      'Las cuotas no incluyen 231,01 € de IVA autoliquidado (adquisiciones intracomunitarias e inversión del sujeto pasivo): está en la 472 (y en la 477) y en el 303.',
    );
    expect(notaLibroRecibidas({ autoliquidado: 210, noDeducible: 0, noDeducibleAutoliquidado: 105 })).toBe(
      'Las cuotas no incluyen 210,00 € de IVA autoliquidado (adquisiciones intracomunitarias e inversión del sujeto pasivo): está en la 477 y en el IVA devengado del 303; en la 472 y en el IVA deducible del 303, solo la parte deducible (105,00 € no lo son).',
    );
  });
});
