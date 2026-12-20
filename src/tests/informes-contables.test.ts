/**
 * Informes contables sin BD: periodo, sumas y saldos, mayor, diario, mayor de
 * clientes y proveedores, y la descarga en PDF y Excel.
 */
import { describe, it, expect } from '@jest/globals';
import * as XLSX from 'xlsx';
import {
  asientosParaTerceros,
  calcularDiario,
  calcularMayor,
  calcularMayorTerceros,
  calcularSumasYSaldos,
  crearNombrador,
  crearResolvedorTercero,
  cuentaEnFiltro,
  movimientosDelPeriodo,
  resolverPeriodo,
  SIN_IDENTIFICAR,
  type AsientoInforme,
  type ContextoTerceros,
  type Periodo,
} from '../services/informesContables.calculo';
import { nombreFichero, tablaAPdf, tablaAXlsx, textoPeriodo, type TablaInforme } from '../services/informesContables.documentos';
import { comprobarTopeFilas, MAX_DESCARGA, MAX_FILAS_PANTALLA } from '../services/topesDescarga';
import { saldosDelEjercicio, tipoAsiento, type AsientoSimple } from '../services/contabilidadDatos.service';
import { HttpError } from '../utils/http-errors';

let n = 0;
const asiento = (
  fecha: string,
  lineas: Array<[string, number, number, string?]>,
  extra: Partial<AsientoInforme> = {},
): AsientoInforme => ({
  id: `a${++n}`,
  fecha,
  numero: `AS-${String(n).padStart(3, '0')}`,
  concepto: `Asiento ${n}`,
  tipo: 'NORMAL',
  invoiceId: null,
  invoiceType: null,
  lineas: lineas.map(([cuenta, debe, haber, referencia]) => ({ cuenta, nombre: '', debe, haber, referencia: referencia ?? null })),
  ...extra,
});

/**
 * 2025: dos ventas (cliente A y B), cobro de la de A, regularizacion y cierre.
 * 2026: apertura, compra al proveedor S y cobro de la de B.
 */
function libro(): AsientoInforme[] {
  n = 0;
  return [
    asiento('2025-01-10', [['430', 121, 0, 'A-1'], ['700', 0, 100], ['477', 0, 21]], { invoiceId: 'fA1', invoiceType: 'INGRESO', concepto: 'Factura A-1' }),
    asiento('2025-02-01', [['572', 121, 0], ['430', 0, 121]], { concepto: 'Cobro factura fA1' }),
    asiento('2025-03-01', [['430', 242, 0, 'A-2'], ['700', 0, 200], ['477', 0, 42]], { invoiceId: 'fA2', invoiceType: 'INGRESO' }),
    asiento('2025-12-31', [['700', 300, 0], ['129', 0, 300]], { tipo: 'REGULARIZACION', concepto: 'Regularizacion ejercicio 2025' }),
    asiento('2025-12-31', [['129', 300, 0], ['477', 63, 0], ['430', 0, 242], ['572', 0, 121]], { tipo: 'CIERRE', concepto: 'Cierre ejercicio 2025' }),
    asiento('2026-01-01', [['430', 242, 0], ['572', 121, 0], ['477', 0, 63], ['129', 0, 300]], { tipo: 'APERTURA', concepto: 'Apertura ejercicio 2026' }),
    asiento('2026-02-01', [['629', 50, 0], ['400', 0, 50, 'P-7']], { invoiceId: 'fP7', invoiceType: 'GASTO' }),
    asiento('2026-03-01', [['572', 242, 0], ['430', 0, 242, 'A-2']]),
  ];
}

const p = (q: Parameters<typeof resolverPeriodo>[0]): Periodo => {
  const r = resolverPeriodo(q);
  if (typeof r === 'string') throw new Error(r);
  return r;
};
const nombre = crearNombrador(new Map([['430', 'Clientes'], ['572', 'Bancos'], ['700', 'Ventas']]));
const ctxClientes: ContextoTerceros = {
  tipo: 'clientes',
  facturas: [
    { id: 'fA1', numero: 'A-1', terceroId: 'cliA' },
    { id: 'fA2', numero: 'A-2', terceroId: 'cliB' },
  ],
  fichas: [
    { id: 'cliA', nombre: 'Alfa SL', nif: 'B11111111' },
    { id: 'cliB', nombre: 'Beta SA', nif: 'A22222222' },
  ],
};

describe('periodo del informe', () => {
  it('ejercicio completo o desde/hasta dentro del mismo año', () => {
    expect(p({ ejercicio: '2025' })).toEqual({ desde: '2025-01-01', hasta: '2025-12-31', ejercicio: 2025 });
    expect(p({ desde: '2026-02-01', hasta: '2026-03-31' })).toEqual({ desde: '2026-02-01', hasta: '2026-03-31', ejercicio: 2026 });
    expect(p({ hasta: '2026-06-30' })).toEqual({ desde: '2026-01-01', hasta: '2026-06-30', ejercicio: 2026 });
  });
  it('rechaza periodos que cruzan de año o fechas mal escritas', () => {
    expect(resolverPeriodo({ desde: '2025-06-01', hasta: '2026-05-31' })).toMatch(/mismo ejercicio/);
    expect(resolverPeriodo({ desde: '01/02/2026' })).toMatch(/AAAA-MM-DD/);
    expect(resolverPeriodo({})).toMatch(/ejercicio/);
    expect(resolverPeriodo({ desde: '2026-05-01', hasta: '2026-04-01' })).toMatch(/posterior/);
  });
  it('texto del periodo', () => {
    expect(textoPeriodo('2025-01-01', '2025-12-31')).toBe('Ejercicio 2025');
    expect(textoPeriodo('2026-02-01', '2026-03-31')).toBe('Del 01/02/2026 al 31/03/2026');
  });
});

describe('balance de sumas y saldos', () => {
  it('un ejercicio cerrado no sale a cero: regularizacion y cierre fuera, y cuadra', () => {
    const r = calcularSumasYSaldos(movimientosDelPeriodo(libro(), p({ ejercicio: 2025 })), 'subcuenta', nombre);
    expect(r.cuadra).toBe(true);
    expect(r.totales.debe).toBe(r.totales.haber);
    const ventas = r.filas.find((f) => f.cuenta === '700')!;
    expect(ventas).toMatchObject({ nombre: 'Ventas', debe: 0, haber: 300, saldoAcreedor: 300 });
    expect(r.filas.find((f) => f.cuenta === '430')).toMatchObject({ debe: 363, haber: 121, saldoDeudor: 242 });
    expect(r.filas.find((f) => f.cuenta === '129')).toBeUndefined();
  });

  it('con apertura: el saldo inicial del 1 de enero es cero y la apertura es un movimiento', () => {
    const r = calcularSumasYSaldos(movimientosDelPeriodo(libro(), p({ ejercicio: 2026 })), 'subcuenta', nombre);
    expect(r.cuadra).toBe(true);
    expect(r.filas.every((f) => f.saldoInicial === 0)).toBe(true);
    expect(r.filas.find((f) => f.cuenta === '572')).toMatchObject({ debe: 363, saldoDeudor: 363 });
  });

  it('a mitad de año los saldos iniciales suman cero y no se cuenta dos veces lo anterior a la apertura', () => {
    const mov = movimientosDelPeriodo(libro(), p({ desde: '2026-02-15', hasta: '2026-12-31' }));
    expect(mov.saldosIniciales.get('430')).toBe(242);
    expect(mov.saldosIniciales.get('400')).toBe(-50);
    const total = [...mov.saldosIniciales.values()].reduce((s, v) => s + v, 0);
    expect(Math.abs(total)).toBeLessThan(0.005);
  });

  it('agrupa por 3 digitos', () => {
    const libroSub = [asiento('2026-01-05', [['4300000001', 10, 0], ['4300000002', 5, 0], ['7000000000', 0, 15]])];
    const r = calcularSumasYSaldos(movimientosDelPeriodo(libroSub, p({ ejercicio: 2026 })), 3, nombre);
    expect(r.filas.map((f) => [f.cuenta, f.debe, f.haber])).toEqual([
      ['430', 15, 0],
      ['700', 0, 15],
    ]);
  });

  it('sin apertura, lo de gastos e ingresos de años anteriores va a la 129', () => {
    const sinCierre = [
      asiento('2025-05-01', [['572', 100, 0], ['700', 0, 100]]),
      asiento('2026-01-10', [['572', 10, 0], ['700', 0, 10]]),
    ];
    const mov = movimientosDelPeriodo(sinCierre, p({ ejercicio: 2026 }));
    expect(mov.saldosIniciales.get('700')).toBeUndefined();
    expect(mov.saldosIniciales.get('129')).toBe(-100);
    expect(mov.saldosIniciales.get('572')).toBe(100);
  });
});

describe('libro mayor', () => {
  it('ordena por fecha del asiento y lleva el saldo acumulado', () => {
    const datos = libro();
    // Se graba despues un asiento con fecha anterior: tiene que salir en su sitio.
    datos.push(asiento('2025-01-20', [['430', 10, 0], ['700', 0, 10]]));
    const [c430] = calcularMayor(movimientosDelPeriodo(datos, p({ ejercicio: 2025 })), { cuenta: '430' }, nombre);
    expect(c430.movimientos.map((m) => [m.fecha, m.saldo])).toEqual([
      ['2025-01-10', 121],
      ['2025-01-20', 131],
      ['2025-02-01', 10],
      ['2025-03-01', 252],
    ]);
    expect(c430).toMatchObject({ saldoInicial: 0, totalDebe: 373, totalHaber: 121, saldoFinal: 252, nombre: 'Clientes' });
  });

  it('en el mismo dia, la venta sale antes que su cobro aunque el numero del cobro vaya antes', () => {
    // Por el numero, «COBRO-00012» iria antes que «FAC-ING-A-10» y el saldo pasaria por −121.
    const datos = [
      asiento('2026-05-03', [['572', 121, 0], ['430', 0, 121, 'A-10']], { numero: 'COBRO-00012', origen: 'TESORERIA', concepto: 'Cobro factura A-10' }),
      asiento('2026-05-03', [['430', 121, 0, 'A-10'], ['700', 0, 100], ['477', 0, 21]], { numero: 'FAC-ING-A-10', origen: 'FACTURA_INGRESO', invoiceId: 'fA10', invoiceType: 'INGRESO' }),
      asiento('2026-05-03', [['430', 50, 0, 'A-10'], ['700', 0, 50]], { numero: 'AJ-0001', origen: 'AJUSTE_MANUAL' }),
    ];
    const [c430] = calcularMayor(movimientosDelPeriodo(datos, p({ ejercicio: 2026 })), { cuenta: '430' }, nombre);
    expect(c430.movimientos.map((m) => [m.asiento, m.saldo])).toEqual([
      ['AJ-0001', 50],
      ['FAC-ING-A-10', 171],
      ['COBRO-00012', 50],
    ]);
    const ctx: ContextoTerceros = { ...ctxClientes, facturas: [{ id: 'fA10', numero: 'A-10', terceroId: 'cliA' }] };
    const [t] = calcularMayorTerceros(datos, p({ ejercicio: 2026 }), ctx, nombre);
    expect(t.movimientos.map((m) => [m.asiento, m.saldo])).toEqual([
      ['AJ-0001', 50],
      ['FAC-ING-A-10', 171],
      ['COBRO-00012', 50],
    ]);
    expect(calcularDiario(datos, nombre).asientos.map((a) => a.numero)).toEqual(['AJ-0001', 'FAC-ING-A-10', 'COBRO-00012']);
  });

  it('parte del saldo inicial cuando el periodo empieza a mitad de año', () => {
    const [c572] = calcularMayor(movimientosDelPeriodo(libro(), p({ desde: '2026-02-01', hasta: '2026-12-31' })), { cuenta: '572' }, nombre);
    expect(c572.saldoInicial).toBe(121);
    expect(c572.movimientos).toHaveLength(1);
    expect(c572.saldoFinal).toBe(363);
  });

  it('rango de cuentas', () => {
    expect(cuentaEnFiltro('4300000001', { desde: '400', hasta: '430' })).toBe(true);
    expect(cuentaEnFiltro('4770000000', { desde: '400', hasta: '430' })).toBe(false);
    expect(cuentaEnFiltro('3990000000', { desde: '400', hasta: '430' })).toBe(false);
    const cuentas = calcularMayor(movimientosDelPeriodo(libro(), p({ ejercicio: 2026 })), { desde: '400', hasta: '477' }, nombre);
    expect(cuentas.map((c) => c.cuenta)).toEqual(['400', '430', '477']);
  });
});

describe('libro diario', () => {
  it('sin regularizacion ni cierre salvo que se pidan, y debe = haber', () => {
    const sin = calcularDiario(movimientosDelPeriodo(libro(), p({ ejercicio: 2025 })).asientos, nombre);
    expect(sin.asientos).toHaveLength(3);
    const con = calcularDiario(movimientosDelPeriodo(libro(), p({ ejercicio: 2025 }), { incluirCierre: true }).asientos, nombre);
    expect(con.asientos.map((a) => a.tipo)).toEqual(['NORMAL', 'NORMAL', 'NORMAL', 'REGULARIZACION', 'CIERRE']);
    expect(con.totalDebe).toBe(con.totalHaber);
  });
});

describe('mayor de clientes y proveedores', () => {
  it('identifica al cliente por la factura enlazada, la referencia o el concepto', () => {
    const r = crearResolvedorTercero(ctxClientes);
    const [venta, cobro, , , , , , cobroB] = libro();
    expect(r.clave(venta, venta.lineas[0])).toBe('cliA');
    expect(r.clave(cobro, cobro.lineas[1])).toBe('cliA'); // "Cobro factura fA1"
    expect(r.clave(cobroB, cobroB.lineas[1])).toBe('cliB'); // referencia A-2
    expect(r.factura(cobroB, cobroB.lineas[1])).toBe('A-2');
    const suelto = asiento('2026-05-01', [['4300000007', 0, 30], ['572', 30, 0]]);
    expect(r.clave(suelto, suelto.lineas[0])).toBe('subcuenta:4300000007');
    const generico = asiento('2026-05-01', [['430', 0, 30], ['572', 30, 0]]);
    expect(r.clave(generico, generico.lineas[0])).toBe(SIN_IDENTIFICAR);
  });

  it('saldos por cliente en un ejercicio y arrastre al siguiente sin depender de la apertura', () => {
    const e2025 = calcularMayorTerceros(libro(), p({ ejercicio: 2025 }), ctxClientes, nombre);
    expect(e2025.map((t) => [t.nombre, t.saldoInicial, t.debe, t.haber, t.saldoFinal])).toEqual([
      ['Alfa SL', 0, 121, 121, 0],
      ['Beta SA', 0, 242, 0, 242],
    ]);
    const e2026 = calcularMayorTerceros(libro(), p({ ejercicio: 2026 }), ctxClientes, nombre);
    // La apertura (430 en una linea) no crea un "sin identificar": se usa la historia.
    expect(e2026.map((t) => [t.id, t.saldoInicial, t.haber, t.saldoFinal])).toEqual([['cliB', 242, 242, 0]]);
    expect(e2026[0].movimientos[0]).toMatchObject({ fecha: '2026-03-01', factura: 'A-2', saldo: 0 });
  });

  it('proveedores: saldo acreedor en positivo', () => {
    const ctx: ContextoTerceros = { tipo: 'proveedores', facturas: [{ id: 'fP7', numero: 'P-7', terceroId: 'prS' }], fichas: [{ id: 'prS', nombre: 'Suministros SL', nif: null }] };
    const [s] = calcularMayorTerceros(libro(), p({ ejercicio: 2026 }), ctx, nombre);
    expect(s).toMatchObject({ id: 'prS', haber: 50, saldoFinal: 50, cuentas: ['400'] });
  });

  it('se respeta la apertura de una empresa sin historia anterior', () => {
    const inicio = [
      asiento('2026-01-01', [['4300000001', 500, 0], ['129', 0, 500]], { tipo: 'APERTURA' }),
      asiento('2026-02-01', [['572', 200, 0], ['4300000001', 0, 200]]),
    ];
    expect(asientosParaTerceros(inicio, '2026-12-31')).toHaveLength(2);
    const [t] = calcularMayorTerceros(inicio, p({ desde: '2026-01-15', hasta: '2026-12-31' }), { ...ctxClientes, facturas: [] }, nombre);
    expect(t).toMatchObject({ id: 'subcuenta:4300000001', saldoInicial: 500, haber: 200, saldoFinal: 300 });
  });
});

describe('descarga en PDF y Excel', () => {
  const tabla: TablaInforme = {
    titulo: 'Libro mayor',
    periodo: 'Ejercicio 2026',
    empresa: { nombre: 'Empresa Ñandú SL', nif: 'B12345678' },
    apaisado: true,
    columnas: [
      { titulo: 'Fecha', tipo: 'fecha', ancho: 1.7 },
      { titulo: 'Concepto', tipo: 'texto', ancho: 6 },
      { titulo: 'Debe', tipo: 'importe', ancho: 2 },
      { titulo: 'Haber', tipo: 'importe', ancho: 2 },
    ],
    filas: [
      { celdas: ['572', 'Bancos', null, null], estilo: 'seccion' },
      { celdas: ['2026-03-01', 'Cobro de una factura con un concepto larguísimo que no cabe en la columna del informe', 1234.5, 0] },
      { celdas: [null, 'Total', 1234.5, 0], estilo: 'total' },
    ],
    notas: ['Nota de prueba.'],
    fichero: 'libro mayor 572 ñ',
  };

  it('el Excel guarda los importes como numeros y las fechas como fechas', () => {
    const wb = XLSX.read(tablaAXlsx(tabla), { type: 'buffer' });
    const ws = wb.Sheets[wb.SheetNames[0]];
    expect(ws['A1'].v).toContain('Empresa Ñandú SL');
    expect(ws['C5'].v).toBe('Debe');
    expect(ws['C7']).toMatchObject({ t: 'n', v: 1234.5 });
    expect(ws['A7'].t === 'n' || ws['A7'].t === 'd').toBe(true);
    expect(ws['!autofilter']).toBeDefined();
  });

  it('genera un PDF/A', async () => {
    const pdf = await tablaAPdf(tabla);
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
    expect(pdf.length).toBeGreaterThan(5000);
  });

  it('nombre de fichero sin tildes ni espacios', () => {
    expect(nombreFichero('Mayor de clientes 2026', 'pdf')).toBe('Mayor_de_clientes_2026.pdf');
    expect(nombreFichero(tabla.fichero, 'xlsx')).toBe('libro_mayor_572_n.xlsx');
  });
});

describe('tope de filas del diario y del mayor (ARI-14)', () => {
  const tablaDe = (filas: number): TablaInforme => ({
    titulo: 'Libro diario',
    periodo: 'Ejercicio 2026',
    empresa: { nombre: 'X', nif: '' },
    columnas: [{ titulo: 'Concepto', tipo: 'texto', ancho: 1 }],
    filas: Array.from({ length: filas }, () => ({ celdas: ['x'] })),
    fichero: 'diario',
  });
  const lanza = (filas: number, formato: unknown): HttpError | null => {
    try {
      comprobarTopeFilas(tablaDe(filas), formato, 'El libro diario');
      return null;
    } catch (e) {
      return e as HttpError;
    }
  };

  it('PDF: 2.000 filas pasan; con 2.001, 400 que propone el Excel', () => {
    expect(MAX_DESCARGA.pdf).toBe(2000);
    expect(lanza(2000, 'pdf')).toBeNull();
    const e = lanza(2001, 'pdf')!;
    expect(e).toBeInstanceOf(HttpError);
    expect(e.statusCode).toBe(400);
    expect(e.details).toEqual({ codigo: 'DEMASIADAS_FILAS', filas: 2001, maximo: 2000 });
    expect(e.message).toContain('El libro diario de este periodo tiene 2.001 filas');
    expect(e.message).toContain('2.000');
    expect(e.message).toContain('descarga el Excel, que admite hasta 20.000');
  });

  it('Excel: tope de 20.000, sin proponer otra descarga (xlsx y excel)', () => {
    expect(lanza(20000, 'xlsx')).toBeNull();
    for (const f of ['xlsx', 'excel']) {
      const e = lanza(20001, f)!;
      expect(e.details).toEqual({ codigo: 'DEMASIADAS_FILAS', filas: 20001, maximo: 20000 });
      expect(e.message).toContain('el Excel admite 20.000 como mucho');
      expect(e.message).not.toContain('descarga el Excel');
    }
  });

  it('pantalla (json o sin formato): tope de 20.000', () => {
    expect(MAX_FILAS_PANTALLA).toBe(20000);
    expect(lanza(20000, undefined)).toBeNull();
    expect(lanza(20000, 'json')).toBeNull();
    const e = lanza(20001, undefined)!;
    expect(e.message).toContain('la pantalla admite 20.000');
    expect(e.details).toMatchObject({ codigo: 'DEMASIADAS_FILAS', maximo: 20000 });
  });
});

/**
 * ARI-14 / CAL-04: cargar los asientos desde la ultima apertura <= F (la fecha
 * mas antigua que mira el calculo) da los mismos saldos que con toda la
 * historia. Sin BD, con aperturas dentro del periodo, una apertura por concepto
 * y un ajuste de apertura posterior a la apertura.
 */
describe('corte por la ultima apertura: mismo resultado que con toda la historia', () => {
  let k = 0;
  const as = (fecha: string, concepto: string, lineas: Array<[string, number, number]>, origen = 'AJUSTE_MANUAL'): AsientoInforme => ({
    id: `e${++k}`,
    fecha,
    numero: `E-${String(k).padStart(3, '0')}`,
    concepto,
    tipo: tipoAsiento(origen, concepto),
    invoiceId: null,
    invoiceType: null,
    origen,
    lineas: lineas.map(([cuenta, debe, haber]) => ({ cuenta, nombre: '', debe, haber, referencia: null })),
  });
  const todos: AsientoInforme[] = [
    as('2024-03-01', 'Capital', [['572', 1000, 0], ['100', 0, 1000]]),
    as('2024-06-01', 'Gasto', [['600', 200, 0], ['572', 0, 200]]),
    as('2025-01-01', 'Apertura ejercicio 2025', [['572', 800, 0], ['129', 200, 0], ['100', 0, 1000]], 'APERTURA'),
    as('2025-05-10', 'Venta', [['572', 500, 0], ['700', 0, 500]]),
    as('2025-12-31', 'Regularizacion ejercicio 2025', [['700', 500, 0], ['129', 0, 500]], 'REGULARIZACION'),
    as('2026-01-01', '  Apertura ejercicio 2026', [['572', 1300, 0], ['100', 0, 1000], ['129', 0, 300]]),
    as('2026-01-15', 'Ajuste de la apertura', [['572', 10, 0], ['129', 0, 10]], 'APERTURA_AJUSTE'),
    as('2026-02-05', 'Venta', [['572', 40, 0], ['700', 0, 40]]),
    // Apertura dentro del periodo de febrero (p. ej. tras traer la contabilidad de la gestoria).
    as('2026-02-10', 'Apertura ejercicio 2026 (gestoría)', [['572', 1400, 0], ['100', 0, 1100], ['129', 0, 300]], 'APERTURA'),
    as('2026-02-15', 'Venta', [['572', 250, 0], ['700', 0, 250]]),
    as('2026-03-20', 'Gasto', [['629', 30, 0], ['572', 0, 30]]),
  ];
  const simple = (a: AsientoInforme): AsientoSimple => ({
    idasiento: a.id,
    fecha: a.fecha,
    numero: a.numero,
    concepto: a.concepto,
    tipo: a.tipo,
    lineas: a.lineas.map((l) => ({ subcuenta: l.cuenta, debe: l.debe, haber: l.haber })),
  });
  /** Lo que hace ultimaAperturaHasta en la base: la apertura mas reciente <= F. */
  const aperturaHasta = (f: string): string | null =>
    todos.filter((a) => a.tipo === 'APERTURA' && a.fecha <= f).reduce<string | null>((m, a) => (!m || a.fecha > m ? a.fecha : m), null);
  const desdeCorte = (f: string) => {
    const x = aperturaHasta(f);
    return x ? todos.filter((a) => a.fecha >= x) : todos;
  };
  const fechas = ['2024-12-31', '2025-01-01', '2025-06-30', '2025-12-31', '2026-01-01', '2026-01-31', '2026-02-01', '2026-02-10', '2026-02-28', '2026-03-31', '2026-12-31'];
  const comoObjeto = (s: ReturnType<typeof saldosDelEjercicio>) => ({ balance: Object.fromEntries(s.balance), pyg: Object.fromEntries(s.pyg), resultadoAnteriores: s.resultadoAnteriores });

  it('el corte de verdad recorta (si no, la prueba no probaria nada)', () => {
    expect(desdeCorte('2026-02-28').length).toBeLessThan(todos.length);
    expect(aperturaHasta('2026-02-28')).toBe('2026-02-10');
  });

  it('saldosDelEjercicio: igual para cualquier corte F <= hasta y ejercicio >= año de hasta', () => {
    for (const f of fechas) {
      for (const h of fechas.filter((x) => x >= f)) {
        for (const ej of [Number(h.slice(0, 4)), Number(h.slice(0, 4)) + 1]) {
          const completo = saldosDelEjercicio(todos.filter((a) => a.fecha <= h).map(simple), ej);
          const cortado = saldosDelEjercicio(desdeCorte(f).filter((a) => a.fecha <= h).map(simple), ej);
          expect({ f, h, ej, ...comoObjeto(cortado) }).toEqual({ f, h, ej, ...comoObjeto(completo) });
        }
      }
    }
  });

  it('movimientosDelPeriodo: igual con F = desde, con y sin la regularizacion y el cierre', () => {
    for (const desde of fechas) {
      for (const hasta of fechas.filter((x) => x >= desde && x.slice(0, 4) === desde.slice(0, 4))) {
        const periodo = { desde, hasta, ejercicio: Number(desde.slice(0, 4)) };
        for (const incluirCierre of [false, true]) {
          const completo = movimientosDelPeriodo(todos, periodo, { incluirCierre });
          const cortado = movimientosDelPeriodo(desdeCorte(desde), periodo, { incluirCierre });
          expect({ desde, hasta, incluirCierre, saldos: Object.fromEntries(cortado.saldosIniciales), ids: cortado.asientos.map((a) => a.id) }).toEqual({
            desde,
            hasta,
            incluirCierre,
            saldos: Object.fromEntries(completo.saldosIniciales),
            ids: completo.asientos.map((a) => a.id),
          });
        }
      }
    }
  });
});
