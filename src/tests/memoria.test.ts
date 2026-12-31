// Memoria PYMES: lo que sale de la contabilidad se calcula; lo que no, se marca
// como pendiente (nunca se inventa).
import { AsientoSimple, saldosDelEjercicio } from '../services/contabilidadDatos.service';
import { calcularEstadosDesdeSaldos } from '../services/impuestoSociedadesCalculo.service';
import { proponerAplicacion } from '../services/cuentasAnuales.service';
import { generarMemoria, limpiarNotasMemoria, NotasMemoria, PENDIENTE } from '../services/memoria.service';
import { limpiarLegalConfig } from '../services/legalConfig.service';
import type { CuentasAnualesRM } from '../domain/cuentas-anuales.model';
import { calcularBalanceModelo } from '../domain/modelos-cuentas-anuales';

let n = 0;
const asiento = (fecha: string, lineas: Array<[string, number, number]>): AsientoSimple => ({
  numero: ++n,
  fecha,
  concepto: '',
  tipo: 'NORMAL',
  lineas: lineas.map(([subcuenta, debe, haber]) => ({ subcuenta, debe, haber })),
});

const ASIENTOS = [
  asiento('2025-01-10', [['5720001', 3000, 0], ['1000000', 0, 3000]]),
  asiento('2025-06-01', [['2170000', 1000, 0], ['5720001', 0, 1000]]),
  asiento('2025-12-31', [['6810000', 200, 0], ['2817000', 0, 200]]),
  asiento('2026-03-01', [['2170000', 1500, 0], ['5720001', 0, 1500]]),
  asiento('2026-05-01', [['6400000', 1000, 0], ['6420000', 300, 0], ['4650000', 0, 1300]]),
  asiento('2026-06-01', [['6280000', 120, 0], ['6230000', 80, 0], ['4000001', 0, 200]]),
  asiento('2026-12-31', [['6810000', 500, 0], ['2817000', 0, 500]]),
];

function entrada(notas: NotasMemoria = {}, sociedad = {}, asientos: AsientoSimple[] = ASIENTOS) {
  const saldos = saldosDelEjercicio(asientos, 2026);
  const saldosAnterior = saldosDelEjercicio(asientos, 2025);
  const est = calcularEstadosDesdeSaldos(saldos, saldosAnterior);
  const cuentas = {
    sociedad: { denominacion: 'Ejemplo SL', nif: 'B12345678', domicilio: '', ejercicio: 2026, formaJuridica: 'Sociedad de Responsabilidad Limitada' },
    ...est,
    aplicacionResultado: proponerAplicacion(est.pyg.resultadoEjercicio, est.ecpn.capital, 0),
    notasMemoria: '',
  } as CuentasAnualesRM;
  return {
    ejercicio: 2026,
    cuentas,
    sociedad: { denominacion: 'Ejemplo SL', nif: 'B12345678', formaJuridica: 'Sociedad de Responsabilidad Limitada', ...sociedad },
    notas,
    saldos,
    saldosAnterior,
    asientos: asientos.filter((a) => a.fecha.startsWith('2026')),
  };
}

const notaN = (m: ReturnType<typeof generarMemoria>, numero: string) => m.notas.find((x) => x.numero === numero)!;

describe('memoria', () => {
  it('tiene las 12 notas del modelo PYMES', () => {
    const m = generarMemoria(entrada());
    expect(m.notas.map((x) => x.numero)).toEqual(['1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '12']);
  });

  it('marca como pendiente lo que no esta en la contabilidad, sin inventarlo', () => {
    const m = generarMemoria(entrada());
    expect(m.pendientes).toEqual(
      expect.arrayContaining([
        'domicilio social',
        'actividad principal',
        'número medio de personas empleadas en el ejercicio',
        'periodo medio de pago a proveedores',
      ]),
    );
    expect(notaN(m, '12').parrafos[0]).toContain(PENDIENTE);
  });

  const NOTAS_COMPLETAS: NotasMemoria = {
    plantillaMedia: 2,
    periodoMedioPago: 35,
    remuneracionAdministradores: 'no han percibido remuneración.',
    partesVinculadas: 'No hay operaciones con partes vinculadas.',
    hechosPosteriores: 'no se han producido.',
    capitalTitulos: '3.000 participaciones de 1 € de valor nominal, numeradas del 1 al 3.000.',
  };
  const SOCIEDAD_COMPLETA = {
    domicilioSocial: 'Calle Mayor 1',
    codigoPostal: '46001',
    municipio: 'Valencia',
    provincia: 'Valencia',
    actividad: 'la fabricación de muebles',
    cnae: '3109',
    registroMercantilProvincia: 'Valencia',
    datosRegistrales: 'tomo 1, folio 2, hoja V-3',
    fechaConstitucion: '2025-01-10',
  };

  it('con los datos completos ya no queda nada pendiente', () => {
    const m = generarMemoria(entrada(NOTAS_COMPLETAS, SOCIEDAD_COMPLETA));
    expect(m.pendientes).toEqual([]);
    expect(notaN(m, '1').parrafos[0]).toContain('Calle Mayor 1, 46001 Valencia, (Valencia)');
    expect(notaN(m, '12').parrafos[0]).toBe('La plantilla media del ejercicio ha sido de 2 personas.');
    // Sin punto doble aunque el texto ya termine en punto.
    expect(notaN(m, '7').parrafos[0]).toContain('euros. 3.000 participaciones de 1 € de valor nominal, numeradas del 1 al 3.000.');
    expect(notaN(m, '7').parrafos[0]).not.toContain('..');
  });

  it('sin el numero y valor nominal de las participaciones sigue pendiente (ARI-05)', () => {
    const { capitalTitulos: _sin, ...notas } = NOTAS_COMPLETAS;
    const m = generarMemoria(entrada(notas, SOCIEDAD_COMPLETA));
    expect(m.pendientes).toEqual(['número y valor nominal de las acciones o participaciones']);
    const conPunto = generarMemoria(entrada({ ...NOTAS_COMPLETAS, capitalTitulos: '3.000 participaciones de 1 €' }, SOCIEDAD_COMPLETA));
    expect(notaN(conPunto, '7').parrafos[0]).toContain('3.000 participaciones de 1 €.');
  });

  it('nota 10 con subvenciones: sin la entidad y la finalidad queda pendiente; con ellas, no (ARI-05)', () => {
    const conSubvencion = [...ASIENTOS, asiento('2026-02-01', [['5720001', 5000, 0], ['1300000', 0, 5000]])];
    const sinDato = generarMemoria(entrada(NOTAS_COMPLETAS, SOCIEDAD_COMPLETA, conSubvencion));
    expect(sinDato.pendientes).toEqual(['entidad que concede cada subvención y su finalidad']);
    const detalle = 'Subvención de 5.000 € de la Generalitat Valenciana para la compra de maquinaria';
    const conDato = generarMemoria(entrada({ ...NOTAS_COMPLETAS, subvencionesDetalle: detalle }, SOCIEDAD_COMPLETA, conSubvencion));
    expect(conDato.pendientes).toEqual([]);
    expect(notaN(conDato, '10').parrafos).toContain(`${detalle}.`);
    // Sin subvenciones el dato no se pide.
    expect(notaN(generarMemoria(entrada(NOTAS_COMPLETAS, SOCIEDAD_COMPLETA)), '10').parrafos.join(' ')).not.toContain(PENDIENTE);
  });

  it('un texto propio quita de pendientes los datos de esa nota, y solo de esa (ARI-05)', () => {
    const m = generarMemoria(entrada({ textos: { '12': 'Sin hechos posteriores.' } }));
    expect(m.pendientes).not.toContain('hechos posteriores al cierre, o indicar que no los hay');
    expect(m.pendientes).not.toContain('número medio de personas empleadas en el ejercicio');
    expect(m.pendientes).toContain('domicilio social');
    expect(m.pendientes).toContain('periodo medio de pago a proveedores');
    // Nota 1 sustituida: se van sus pendientes (domicilio incluido), no los de las demas.
    const m1 = generarMemoria(entrada({ textos: { '1': 'Texto propio de la nota 1.' } }));
    expect(m1.pendientes).not.toContain('domicilio social');
    expect(m1.pendientes).not.toContain('actividad principal');
    expect(m1.pendientes).toContain('número medio de personas empleadas en el ejercicio');
  });

  it('cada dato pendiente aparece en una sola nota (lo necesita el texto propio de nota())', () => {
    // falta() no repite un dato ya pendiente. Si dos notas pidieran el mismo dato y la
    // primera tuviera texto propio, se perderia el de la segunda: no debe pasar.
    const m = generarMemoria(entrada({}, { denominacion: '', nif: '', formaJuridica: '' }));
    expect(new Set(m.pendientes).size).toBe(m.pendientes.length);
    const conteo = new Map<string, number>();
    for (const nota of m.notas) {
      for (const p of nota.parrafos) {
        for (const dato of m.pendientes) if (p.includes(`${PENDIENTE} ${dato}`)) conteo.set(dato, (conteo.get(dato) ?? 0) + 1);
      }
    }
    for (const dato of m.pendientes) expect([dato, conteo.get(dato)]).toEqual([dato, 1]);
  });

  it('nota 4: movimiento del inmovilizado material con su amortizacion', () => {
    const t = notaN(generarMemoria(entrada()), '4').tablas[0];
    const fila = (texto: string) => t.filas.find((f) => f.texto === texto)!.valores[0];
    expect(fila('Coste: saldo inicial')).toBe(1000);
    expect(fila('(+) Entradas')).toBe(1500);
    expect(fila('Coste: saldo final')).toBe(2500);
    expect(fila('Amortización y deterioro acumulados: saldo inicial')).toBe(200);
    expect(fila('(+) Dotaciones')).toBe(500);
    expect(fila('Valor neto contable')).toBe(1800);
  });

  it('notas 5 y 6: un banco en descubierto es deuda y no resta del efectivo, como en el balance', () => {
    const e = entrada();
    e.saldos.balance.clear();
    for (const [cuenta, saldo] of [['5720001', 1000], ['5720002', -400], ['570', 300], ['570000', -250], ['1000000', -650]] as Array<[string, number]>) e.saldos.balance.set(cuenta, saldo);
    const m = generarMemoria(e);
    const fila = (nota: string, texto: RegExp) => notaN(m, nota).tablas[0].filas.find((f) => texto.test(f.texto))!.valores[0];
    const partida = (codigo: string) => calcularBalanceModelo(e.saldos.balance, 0, 0).partidas.find((p) => p.codigo === codigo)!.importe;
    expect(fila('5', /^Efectivo/)).toBe(1050);
    expect(partida('B.VII')).toBe(1050);
    expect(fila('6', /entidades de crédito a corto/)).toBe(400);
    expect(partida('D.II')).toBe(400);
  });

  it('notas 5 y 6: cada subcuenta de cliente y proveedor por su saldo, como el balance', () => {
    const asientos = [
      ...ASIENTOS,
      asiento('2026-07-01', [['43000001', 1000, 0], ['7000000', 0, 1000]]),
      asiento('2026-07-02', [['5720001', 200, 0], ['43000002', 0, 200]]), // cliente que nos ha pagado de mas
      asiento('2026-07-03', [['6000000', 500, 0], ['40000001', 0, 500]]),
      asiento('2026-07-04', [['40000002', 50, 0], ['5720001', 0, 50]]), // proveedor al que hemos pagado de mas
      asiento('2026-07-05', [['6940000', 100, 0], ['4900000', 0, 100]]), // deterioro de clientes
      asiento('2026-07-06', [['5720001', 300, 0], ['4380000', 0, 300]]), // anticipo de un cliente: no es pasivo financiero
    ];
    const e = entrada({}, {}, asientos);
    const m = generarMemoria(e);
    const fila = (nota: string, texto: string) => notaN(m, nota).tablas[0].filas.find((f) => f.texto === texto)!.valores[0];
    const balance = calcularBalanceModelo(e.saldos.balance, 0, 0).partidas;
    const partida = (codigo: string) => balance.find((p) => p.codigo === codigo)!.importe;
    // Clientes = B.III.1 del balance (1000 - 100 de deterioro), sin restar el cliente acreedor ni el anticipo.
    expect(fila('5', 'Clientes por ventas y prestaciones de servicios')).toBe(900);
    expect(partida('B.III.1')).toBe(900);
    // Proveedores = D.IV.1 (los 200 del ejemplo base + 500), sin restar el proveedor deudor.
    expect(fila('6', 'Proveedores')).toBe(700);
    expect(partida('D.IV.1')).toBe(700);
    // El proveedor deudor va a otros creditos y el cliente acreedor a otros acreedores.
    expect(fila('5', 'Otros créditos e inversiones a corto plazo')).toBe(50);
    expect(fila('6', 'Otros acreedores y deudas a corto plazo')).toBe(1500); // 1300 de la 465 del ejemplo base + 200
  });

  it('nota 9: desglose de personal y servicios exteriores', () => {
    const t = notaN(generarMemoria(entrada()), '9').tablas[0];
    const fila = (texto: string) => t.filas.find((f) => f.texto === texto)?.valores[0];
    expect(fila('Sueldos y salarios')).toBe(1000);
    expect(fila('Cargas sociales')).toBe(300);
    expect(fila('Suministros')).toBe(120);
    expect(fila('Servicios de profesionales independientes')).toBe(80);
  });

  it('un texto propio sustituye la nota automatica', () => {
    const m = generarMemoria(entrada({ textos: { '3': 'Primer párrafo.\n\nSegundo párrafo.' } }));
    expect(notaN(m, '3').parrafos).toEqual(['Primer párrafo.', 'Segundo párrafo.']);
  });
});

describe('limpieza de entradas', () => {
  it('notas de la memoria: solo campos conocidos y numeros validos', () => {
    const r = limpiarNotasMemoria({ plantillaMedia: '3', periodoMedioPago: -5, hackeo: 'x', textos: { '3': 'ok', '99': 'no' } } as never);
    expect(r.plantillaMedia).toBe(3);
    expect(r.periodoMedioPago).toBeNull();
    expect(r).not.toHaveProperty('hackeo');
    expect(r.textos).toEqual({ '3': 'ok' });
  });

  it('numero y valor nominal de las participaciones: texto recortado o null (ARI-05)', () => {
    expect(limpiarNotasMemoria({ capitalTitulos: '  3.000 part.  ' }).capitalTitulos).toBe('3.000 part.');
    expect(limpiarNotasMemoria({}).capitalTitulos).toBeNull();
  });

  it('entidad y finalidad de las subvenciones: texto recortado o null (ARI-05)', () => {
    expect(limpiarNotasMemoria({ subvencionesDetalle: '  IVACE, maquinaria  ' }).subvencionesDetalle).toBe('IVACE, maquinaria');
    expect(limpiarNotasMemoria({}).subvencionesDetalle).toBeNull();
  });

  it('configuracion legal: no deja tocar companyId ni id y valida formatos', () => {
    const r = limpiarLegalConfig({ companyId: 'otra', id: 'x', nif: 'b-12 345 678', domicilioSocial: '  Calle Mayor 1 ', tipoSociedad: 'sl' });
    expect(r).toEqual({ nif: 'B12345678', domicilioSocial: 'Calle Mayor 1', tipoSociedad: 'SL' });
    expect(() => limpiarLegalConfig({ tipoSociedad: 'XX' })).toThrow(/tipoSociedad/);
    expect(() => limpiarLegalConfig({ fechaConstitucion: '10/01/2025' })).toThrow(/AAAA-MM-DD/);
  });
});
