/**
 * D22: agrupar por mes los asientos de nómina para quien tiene Contabilidad en lectura y
 * NO Nóminas. Función pura (sin BD). Datos inventados.
 */
import { describe, it, expect } from '@jest/globals';
import {
  agruparNominasParaLector,
  cuentaAgregada,
  esAsientoDeNomina,
  grupoVacio,
  leerIdAgrupado,
  mesesCompletos,
  whereNoAsientoDeNomina,
} from '../services/nominas/lecturaAgrupada';
import { tipoAsiento } from '../services/contabilidadDatos.service';
import { esCuentaDeSueldos } from '../services/movimientosNomina';
import type { AsientoInforme, LineaInforme } from '../services/informesContables.calculo';

const l = (cuenta: string, debe: number, haber: number, nombre = '', referencia: string | null = null): LineaInforme => ({ cuenta, nombre, debe, haber, referencia });
const asiento = (id: string, fecha: string, concepto: string, lineas: LineaInforme[], extra: Partial<AsientoInforme> = {}): AsientoInforme => ({
  id, fecha, numero: id.toUpperCase(), concepto, tipo: 'NORMAL', invoiceId: null, invoiceType: null, origen: 'AJUSTE_MANUAL', lineas, ...extra,
});
const nomina = (id: string, fecha: string, sub: string, bruto: number, ss: number, irpf: number, liquido: number) =>
  asiento(id, fecha, `Nómina 03/2026 - trabajador ${sub}`, [
    l('640000', bruto, 0, 'Sueldos y salarios', `NOM 03/2026 ${sub}`),
    l('642000', ss, 0, 'Seguridad Social'),
    l('476000', 0, ss, 'Seguridad Social'),
    l('475101', 0, irpf, 'IRPF'),
    l(sub, 0, liquido, `Remuneraciones pendientes - trabajador ${sub}`),
  ], { origen: 'NOMINA', invoiceType: 'NOMINA', invoiceId: `n-${id}` });

const NOMINAS = [
  nomina('n1', '2026-03-31', '4650001', 2000, 600, 300, 1700),
  nomina('n2', '2026-03-31', '4650002', 1873.45, 562.04, 187.35, 1686.1),
  nomina('n3', '2026-03-31', '4650003', 1200.1, 360.03, 24, 1176.1),
];
const FINIQUITO = nomina('f1', '2026-03-14', '4650004', 987.65, 0, 0, 987.65);
const PAGO = asiento('p1', '2026-04-05', 'Pago nóminas 03/2026', [
  l('4650001', 1700, 0), l('4650002', 1686.1, 0), l('4650003', 1176.1, 0), l('5720001', 0, 4562.2, 'Banco de prueba'),
], { origen: 'NOMINA_PAGO', invoiceType: 'NOMINA_PAGO', invoiceId: '2026-03' });
const VENTA = asiento('v1', '2026-03-10', 'Factura A-1', [l('4300001', 121, 0), l('700000', 0, 100), l('477000', 0, 21)], { origen: 'FACTURA_INGRESO', invoiceType: 'INGRESO', invoiceId: 'i1' });
const APERTURA = asiento('a1', '2026-01-01', 'Apertura ejercicio 2026', [
  l('5720001', 5000, 0), l('4650001', 0, 1500, 'Remuneraciones pendientes - trabajador 4650001', 'x 4650001'), l('4650002', 0, 1400, 'Remuneraciones pendientes - trabajador 4650002'), l('100000', 0, 2100),
], { tipo: 'APERTURA', origen: 'APERTURA' });
const TODOS = [APERTURA, VENTA, FINIQUITO, ...NOMINAS, PAGO];

const cent = (as: AsientoInforme[], campo: 'debe' | 'haber', cuenta = '') =>
  as.reduce((s, a) => s + a.lineas.filter((x) => x.cuenta.startsWith(cuenta)).reduce((t, x) => t + Math.round(x[campo] * 100), 0), 0);

describe('agruparNominasParaLector', () => {
  const r = agruparNominasParaLector(TODOS, { hasta: '2026-12-31' });

  it('las nóminas del mes salen en un solo asiento, con fecha de fin de mes', () => {
    expect(r.map((a) => a.id)).toEqual(['a1', 'v1', 'nominas-2026-03-NOMINA', 'nominas-2026-04-NOMINA_PAGO']);
    const mes = r[2];
    expect(mes).toMatchObject({ fecha: '2026-03-31', numero: 'NOMINAS-2026-03', concepto: 'Nóminas 03/2026 (agrupadas)', tipo: 'NORMAL', invoiceId: null, invoiceType: 'NOMINA', origen: 'NOMINA' });
    expect(mes.lineas.filter((x) => x.cuenta === '465')).toEqual([l('465', 0, 5549.85, 'Remuneraciones pendientes de pago')]);
    expect(r[3]).toMatchObject({ fecha: '2026-04-30', numero: 'PAGO-NOMINAS-2026-04', concepto: 'Pago de nóminas 04/2026 (agrupado)', invoiceId: null });
  });

  it('no queda rastro de ningún trabajador', () => {
    const texto = JSON.stringify(r);
    expect(texto).not.toMatch(/465\d/);
    expect(texto).not.toContain('trabajador');
    expect(texto).not.toMatch(/\b(2000|1873\.45|987\.65)\b/);
    expect(texto).not.toContain('NOM ');
  });

  it('Debe y Haber no cambian ni un céntimo, ni en total ni por cuenta', () => {
    for (const cuenta of ['', '640', '642', '476', '4751', '465', '572', '43']) {
      for (const campo of ['debe', 'haber'] as const) expect([cuenta, campo, cent(r, campo, cuenta)]).toEqual([cuenta, campo, cent(TODOS, campo, cuenta)]);
    }
  });

  it('la venta queda intacta y la apertura solo funde las 465', () => {
    expect(r[1]).toEqual(VENTA);
    expect(r[0]).toEqual({ ...APERTURA, lineas: [APERTURA.lineas[0], l('465', 0, 2900, 'Remuneraciones pendientes de pago'), APERTURA.lineas[3]] });
  });

  it('un mes cortado no enseña nada de ese mes (tampoco el finiquito del 14)', () => {
    const c = agruparNominasParaLector(TODOS.filter((a) => a.fecha <= '2026-03-20'), { hasta: '2026-03-20' });
    expect(c.map((a) => a.id)).toEqual(['a1', 'v1']);
    expect(agruparNominasParaLector(TODOS, { hasta: '2026-03-30' }).map((a) => a.id)).toEqual(['a1', 'v1']);
    // Febrero termina el 28 o el 29.
    const feb = (hasta: string) => agruparNominasParaLector([nomina('b', '2028-02-10', '4650001', 1, 0, 0, 1)], { hasta }).length;
    expect([feb('2028-02-28'), feb('2028-02-29')]).toEqual([0, 1]);
  });

  it('con estado, un grupo por estado, y el id se puede leer', () => {
    const conEstado = [{ ...NOMINAS[0], estado: 'POSTED' }, { ...NOMINAS[1], estado: 'DRAFT' }, { ...NOMINAS[2], estado: 'POSTED' }];
    const g = agruparNominasParaLector(conEstado, { hasta: '2026-03-31' });
    expect(g.map((a) => [a.id, a.estado])).toEqual([['nominas-2026-03-NOMINA-DRAFT', 'DRAFT'], ['nominas-2026-03-NOMINA-POSTED', 'POSTED']]);
    expect(leerIdAgrupado('nominas-2026-03-NOMINA-POSTED')).toEqual({ mes: '2026-03', tipo: 'NOMINA', estado: 'POSTED', corte: null });
    expect(leerIdAgrupado('nominas-2026-04-NOMINA_PAGO')).toEqual({ mes: '2026-04', tipo: 'NOMINA_PAGO', estado: null, corte: null });
    expect(leerIdAgrupado('nominas-2026-13-NOMINA')).toBeNull();
    expect(leerIdAgrupado('cm123')).toBeNull();
  });

  it('con una apertura a mitad de mes, lo anterior a ella va aparte (los saldos parten de la apertura)', () => {
    const mitad = { ...APERTURA, id: 'a2', fecha: '2026-03-20' };
    const g = agruparNominasParaLector([FINIQUITO, mitad, ...NOMINAS], { hasta: '2026-03-31' });
    expect(g.map((a) => [a.id, a.fecha])).toEqual([
      ['nominas-2026-03-NOMINA-hasta-2026-03-19', '2026-03-19'],
      ['a2', '2026-03-20'],
      ['nominas-2026-03-NOMINA', '2026-03-31'],
    ]);
    expect(leerIdAgrupado('nominas-2026-03-NOMINA-hasta-2026-03-19')).toEqual({ mes: '2026-03', tipo: 'NOMINA', estado: null, corte: '2026-03-19' });
    expect(agruparNominasParaLector([FINIQUITO, mitad], { hasta: '2026-03-25' }).map((a) => a.id)).toEqual(['a2']);
  });

  it('para los totales (balance y PyG) agrupa por mes pero conserva las cuentas', () => {
    const g = agruparNominasParaLector(TODOS, { hasta: '2026-12-31', conservarCuentas: true });
    expect(g).toHaveLength(4);
    expect(g[2].lineas.filter((x) => x.cuenta.startsWith('465')).map((x) => x.cuenta)).toEqual(['4650001', '4650002', '4650003', '4650004']);
  });
});

// FUGA-4: al anular UNA nómina de un mes bloqueado, su contraasiento cae en otro mes. Sin compensarlo,
// el Haber de la 640 y el Debe de la 465 de ese mes serían el sueldo de esa persona.
describe('contraasientos de nómina', () => {
  const contra = (de: AsientoInforme, fecha: string, extra: Partial<AsientoInforme> = {}): AsientoInforme => ({
    ...de, id: `rev-${de.id}`, fecha, concepto: `Anulación ${de.concepto} (${de.numero})`, ...extra,
    lineas: de.lineas.map((x) => ({ ...x, debe: x.haber, haber: x.debe, referencia: `REV ${de.numero}` })),
  });
  const JUNIO = [nomina('j1', '2026-06-30', '4650001', 2000, 600, 300, 1700), nomina('j3', '2026-06-30', '4650003', 1200.1, 360.03, 24, 1176.1)];
  const deCuenta = (as: AsientoInforme[], cuenta: string) =>
    as.flatMap((a) => a.lineas).filter((x) => x.cuenta.startsWith(cuenta)).map((x) => [x.debe, x.haber]);

  it('restan en la misma columna que el original: el importe de la persona no queda aislado', () => {
    const todos = [...JUNIO, contra(NOMINAS[1], '2026-06-10')];
    const g = agruparNominasParaLector(todos, { hasta: '2026-06-30' });
    expect(g).toHaveLength(1);
    expect(deCuenta(g, '640')).toEqual([[1326.65, 0]]); // 3.200,10 - 1.873,45
    expect(deCuenta(g, '465')).toEqual([[0, 1190]]); // 2.876,10 - 1.686,10
    expect(JSON.stringify(g)).not.toMatch(/1873\.45|1686\.1/);
    // El saldo de cada cuenta es el mismo y el asiento sigue cuadrado.
    for (const c of ['', '640', '642', '465', '4751', '476']) expect([c, cent(g, 'debe', c) - cent(g, 'haber', c)]).toEqual([c, cent(todos, 'debe', c) - cent(todos, 'haber', c)]);
    expect(cent(g, 'debe')).toBe(cent(g, 'haber'));
    expect(g[0].compensadas?.map((c) => c.slice(0, 3)).sort()).toEqual(['465', '475', '476', '640', '642']);
  });

  it('también el de un pago, el de un asiento manual y con las cuentas sin fundir', () => {
    const pagoJunio = { ...PAGO, id: 'p2', fecha: '2026-06-05' };
    const uno = asiento('u1', '2026-05-05', 'Pago nóminas 04/2026', [l('4650002', 555.55, 0), l('5720001', 0, 555.55)], { origen: 'NOMINA_PAGO', invoiceType: 'NOMINA_PAGO' });
    const g = agruparNominasParaLector([pagoJunio, contra(uno, '2026-06-12')], { hasta: '2026-06-30' });
    expect([deCuenta(g, '465'), deCuenta(g, '572')]).toEqual([[[4006.65, 0]], [[0, 4006.65]]]);
    const manual = asiento('m1', '2026-05-05', 'Paga Fulano', [l('640000', 555.55, 0), l('5720001', 0, 555.55)]);
    const m = agruparNominasParaLector([...JUNIO, contra(manual, '2026-06-12', { invoiceType: 'MANUAL_ANULACION' })], { hasta: '2026-06-30' });
    expect(deCuenta(m, '640')).toEqual([[2644.55, 0]]);
    const c = agruparNominasParaLector([...JUNIO, contra(NOMINAS[1], '2026-06-10')], { hasta: '2026-06-30', conservarCuentas: true });
    expect(deCuenta(c, '640')).toEqual([[1326.65, 0]]);
  });

  // FUS-4
  it('las cuentas que quedan a cero no salen; si quedan todas, el asiento va sin líneas y se puede quitar', () => {
    const otra = { ...NOMINAS[0], id: 'j2', fecha: '2026-06-30' };
    const [vacio] = agruparNominasParaLector([otra, contra(NOMINAS[0], '2026-06-10')], { hasta: '2026-06-30' });
    expect([vacio.lineas, grupoVacio(vacio), vacio.compensadas?.length]).toEqual([[], true, 5]);
    const [parte] = agruparNominasParaLector([{ ...otra, lineas: [...otra.lineas, l('649000', 9, 0), l('5720001', 0, 9)] }, contra(NOMINAS[0], '2026-06-10')], { hasta: '2026-06-30' });
    expect([parte.lineas.map((x) => x.cuenta), grupoVacio(parte)]).toEqual([['649000', '5720001'], false]);
    // Sin contraasientos no se quita nada.
    const [sin] = agruparNominasParaLector([FINIQUITO], { hasta: '2026-03-31' });
    expect([sin.lineas.length, grupoVacio(sin)]).toEqual([5, false]);
  });

  it('no se compensa nada más: ni un ajuste a mano, aunque su referencia empiece por REV, ni lo que no es de nómina', () => {
    const ajuste = asiento('ab', '2026-06-10', 'Regularizar sueldos', [l('465', 100, 0, '', 'REV 1'), l('640000', 0, 100, '', 'REV 1')]);
    const g = agruparNominasParaLector([...JUNIO, ajuste], { hasta: '2026-06-30' });
    expect(deCuenta(g, '640')).toEqual([[3200.1, 100]]);
    expect(g[0].compensadas).toBeUndefined();
    const venta = contra(VENTA, '2026-06-10');
    expect(agruparNominasParaLector([venta], { hasta: '2026-06-30' })).toEqual([venta]);
  });
});

describe('qué es un asiento de nómina', () => {
  const manual = (cuenta: string, extra: Partial<AsientoInforme> = {}) => asiento('m', '2026-03-10', 'Paga de Fulano de Tal', [l(cuenta, 100, 0, 'Fulano de Tal'), l('572000', 0, 100, 'Fulano de Tal')], extra);

  it('los de la app y cualquier asiento normal con una cuenta de sueldos', () => {
    expect(esAsientoDeNomina(NOMINAS[0])).toBe(true);
    expect(esAsientoDeNomina(PAGO)).toBe(true);
    expect(esAsientoDeNomina({ ...VENTA, invoiceType: null, origen: 'NOMINA' })).toBe(true);
    for (const c of ['640', '6400001', '641000', '4650009', '465', '460000']) expect([c, esAsientoDeNomina(manual(c))]).toEqual([c, true]);
    expect(esAsientoDeNomina(manual('640000', { origen: 'HISTORICO' }))).toBe(true);
    // La Seguridad Social de la empresa, también (R2-FUGA-3): puede ir en un asiento por persona.
    expect(esAsientoDeNomina(asiento('ss', '2026-03-31', 'SS empresa Fulano', [l('6420001', 611.11, 0), l('4760000', 0, 611.11)]))).toBe(true);
    for (const c of ['476000', '475101', '430001', '600000']) expect([c, esAsientoDeNomina(manual(c))]).toEqual([c, false]);
  });

  it('la apertura, la regularización y el cierre no lo son', () => {
    for (const tipo of ['APERTURA', 'REGULARIZACION', 'CIERRE'] as const) expect(esAsientoDeNomina(manual('640000', { tipo }))).toBe(false);
  });

  // FUS-2: en TiDB el startsWith de Prisma distingue mayúsculas. Se simula con el de JavaScript.
  it.each(['Apertura ejercicio 2026', 'cierre ejercicio 2026', 'CIERRE EJERCICIO 2026', 'REGULARIZACIÓN EJERCICIO 2026', ' Cierre contable 2026', ' CIERRE CONTABLE 2026'])(
    'la condición de Prisma reconoce «%s» como especial, igual que el código',
    (concepto) => {
      const prefijos = [...JSON.stringify(whereNoAsientoDeNomina()).matchAll(/"descripcion":\{"startsWith":"([^"]*)"/g)].map((m) => m[1]);
      expect([concepto, tipoAsiento('IMPORTACION', concepto) !== 'NORMAL', prefijos.some((p) => concepto.startsWith(p))]).toEqual([concepto, true, true]);
      expect(prefijos.some((p) => 'Pago Fulano, cierre ejercicio 2026'.startsWith(p))).toBe(false);
    },
  );

  it('el concepto y los nombres de un asiento manual o de la gestoría no salen; el pago va con los pagos', () => {
    const g = agruparNominasParaLector([manual('640000'), { ...manual('4650009', { origen: 'HISTORICO' }), id: 'h' }], { hasta: '2026-03-31' });
    expect(g.map((a) => a.id)).toEqual(['nominas-2026-03-NOMINA', 'nominas-2026-03-NOMINA_PAGO']);
    expect(JSON.stringify(g)).not.toContain('Fulano');
  });

  it('mismas cuentas de sueldos que las que tapan los movimientos del banco (D23), y además la 642', () => {
    expect([esAsientoDeNomina(manual('6420001')), esCuentaDeSueldos('6420001')]).toEqual([true, false]);
    for (const c of ['640', '641', '649', '460', '465', '466', '476', '544']) {
      expect([c, esAsientoDeNomina(manual(`${c}0001`))]).toEqual([c, esCuentaDeSueldos(`${c}0001`)]);
    }
  });
});

describe('cuentas y meses', () => {
  it('las subcuentas 640, 641, 642, 465 y 460 se funden en la de tres dígitos; las demás no cambian', () => {
    expect(['4650001', '4659999', '465', '460000', '460', '6400001', '640000', '6410002', '642000', '4300001', '466001'].map(cuentaAgregada)).toEqual(['465', '465', '465', '460', '460', '640', '640', '641', '642', '4300001', '466001']);
  });

  it('meses completos de un periodo: desde el día 1 del primer mes hasta el fin del último mes entero', () => {
    expect(mesesCompletos('2026-01-01', '2026-12-31')).toEqual({ desde: '2026-01-01', hasta: '2026-12-31' });
    expect(mesesCompletos('2026-03-15', '2026-04-20')).toEqual({ desde: '2026-03-01', hasta: '2026-03-31' });
    expect(mesesCompletos('2026-03-15', '2026-03-31')).toEqual({ desde: '2026-03-01', hasta: '2026-03-31' });
    expect(mesesCompletos('2026-03-01', '2026-03-30')).toBeNull();
    expect(mesesCompletos('2026-01-05', '2026-01-20')).toBeNull();
  });
});
