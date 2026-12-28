// D22: «Traer la contabilidad de 2026» sin el permiso de Nominas. Ni las cuentas nuevas, ni los
// cambios de nombre, ni las primeras filas de los ficheros dan el nombre o el importe de un
// trabajador, y la 465 fundida suma tambien lo que pasa del tope de 500 diferencias.
// Con el lector de ficheros y vistaDe de verdad. Sin BD, datos inventados.
import { clasificarHoja } from '../services/arranque/clasificador';
import { extraerHoja } from '../services/arranque/extractores';
import { vistaDe, type AnalisisCarga, type VistaCarga } from '../services/arranque/analisis.service';
import { nivelDe } from '../services/arranque/comprobaciones';
import { comprobacionesParaLector, vistaParaLector } from '../services/arranque/paraLector';

const SIN = { verNominas: false };
const CON = { verNominas: true };
/** Nombre, subcuenta o importe de uno de los dos trabajadores inventados. */
const RASTRO = /Fulano|Mengana|46[05]0\d|1[.]?873[.,]45|1200[.]40/;

type Diferencia = AnalisisCarga['repeticion']['comparacion'][number];
const fila = (subcuenta: string, nombre: string, nuevo: number, movimientos2027 = 0): Diferencia => ({ subcuenta, nombre, anterior: 0, nuevo, diferencia: nuevo, movimientos2027 });

/** Un analisis con lo justo para que vistaDe lo pinte. */
function analisis(extra: { plan?: object; hojas?: unknown[]; fueraDelPlan?: string[]; comparacion?: Diferencia[] } = {}): AnalisisCarga {
  return {
    ejercicio: 2027,
    tipoCarga: 'PROVISIONAL',
    ajustes: {},
    datos: { hojas: extra.hojas ?? [], repetidos: [] },
    cuentas: [],
    fueraDelPlan: extra.fueraDelPlan ?? [],
    plan: { cuentasNuevas: [], cuentasExistentes: 0, omitidas: [], longitud: null, avisos: [], terceros: [], resumen: { crear: 0, enlazar: 0 }, ...extra.plan },
    saldos: null,
    diario: null,
    apertura: null,
    cartera: null,
    inmovilizado: null,
    excluidos: [],
    retirados: {},
    bancos: null,
    cargaVigente: { id: 'c0', version: 1 },
    repeticion: { modo: 'REEMPLAZAR', comparacion: extra.comparacion ?? [], ajuste: [], partidasMantenidas: [], activosMantenidos: [], errores: [] },
    comprobaciones: { nivel: 'CORRECTO', mensaje: '', puntos: [], excluidos: [] },
    huella: 'h',
  } as unknown as AnalisisCarga;
}

/** La hoja leida como lo hace prepararDatos. */
function hoja(fichero: string, filas: unknown[][]) {
  const c = clasificarHoja({ fichero, hoja: 'Hoja1', filas, formato: 'xlsx' });
  const r = extraerHoja(c.tipo, filas, { cabecera: c.cabecera, longitud: null, formato: 'xlsx' });
  return { fichero, hoja: 'Hoja1', tipo: c.tipo, columnas: r.columnas, filaTitulos: r.filaTitulos, error: r.error };
}
const conHoja = (h: ReturnType<typeof hoja>) => vistaDe(analisis({ hojas: [h] }));

describe('D22: el plan de la carga sin el permiso de Nominas', () => {
  const vista = vistaDe(
    analisis({
      fueraDelPlan: ['4300009', '4650001', '4650002'],
      plan: {
        cuentasNuevas: [
          { codigo: '4300009', nombre: 'Cliente Nueve' },
          { codigo: '4600007', nombre: 'Anticipo Fulano' },
          { codigo: '4650001', nombre: 'Fulano Uno' },
          { codigo: '4650002', nombre: 'Mengana Dos' },
        ],
        nombres: {
          cambian: [
            { codigo: '4300001', actual: 'Cliente 1', nuevo: 'Cliente Uno SL' },
            { codigo: '4650001', actual: 'Trabajador 1', nuevo: 'Fulano Uno' },
          ],
          seQuedan: [
            { codigo: '465', actual: 'Remuneraciones pendientes de pago', nuevo: 'Sueldos a pagar', motivo: 'Es del plan oficial.' },
            { codigo: '4650002', actual: 'Mengana Dos', nuevo: 'Mengana D.', motivo: 'Lo cambió una persona.' },
          ],
        },
      },
    }),
  );

  it('las cuentas nuevas y las que no estan en el plan llevan una sola 465 y una sola 460', () => {
    const { plan } = vistaParaLector(vista, SIN);
    expect(plan.nuevasMuestra).toEqual([
      { codigo: '4300009', nombre: 'Cliente Nueve' },
      { codigo: '460', nombre: 'Anticipos de remuneraciones' },
      { codigo: '465', nombre: 'Remuneraciones pendientes de pago' },
    ]);
    expect(plan.fueraDelPlan).toEqual(['4300009', '465']);
  });

  it('los cambios de nombre no llevan los de los trabajadores; el de la 465 general, si', () => {
    const { plan } = vistaParaLector(vista, SIN);
    expect(plan.nombresCambian).toEqual([vista.plan.nombresCambian[0]]);
    expect(plan.nombresSeQuedan).toEqual([vista.plan.nombresSeQuedan[0]]);
  });

  it('con Nominas sale todo igual', () => {
    expect(vistaParaLector(vista, CON).plan).toEqual(vista.plan);
  });
});

describe('D22: las primeras filas de los ficheros sin el permiso de Nominas', () => {
  const DIARIO = [
    ['Asiento', 'Fecha', 'Cuenta', 'Concepto', 'Debe', 'Haber'],
    [1, '31/01/2026', '4650001', 'Nómina Fulano Uno', '', '1.873,45'],
    [1, '31/01/2026', '6400000', 'Nómina Fulano Uno', '1.873,45', ''],
  ];

  it('los ejemplos de las columnas del diario no dan ni el nombre ni el importe, y los titulos siguen', () => {
    const v = conHoja(hoja('diario.xlsx', DIARIO));
    expect(v.hojas[0].tipo).toBe('DIARIO');
    expect(JSON.stringify(v)).toMatch(RASTRO);
    const vista = vistaParaLector(v, SIN);
    expect(JSON.stringify(vista)).not.toMatch(RASTRO);
    expect(vista.hojas[0].columnas!.map((c) => c.titulo)).toEqual(DIARIO[0]);
    // La forma del dato se conserva: basta para saber que columna es cada una.
    expect(vista.hojas[0].columnas!.map((c) => c.ejemplo)).toEqual(['0', '00/00/0000', '0000000', 'xxxxxx xxxxxx xxx', '0.000,00', '0.000,00']);
  });

  it('una hoja sin reconocer: ni en la muestra ni en las columnas para elegir', () => {
    const v = conHoja(hoja('resumen.xlsx', [['Trabajador', 'Enero', 'Febrero'], ['Fulano Uno', '1.873,45', '1.873,45'], ['Mengana Dos', '1.100,00', '1.100,00']]));
    expect(v.hojas[0].error!.muestra).toHaveLength(3);
    const vista = vistaParaLector(v, SIN);
    expect(JSON.stringify(vista)).not.toMatch(RASTRO);
    expect(vista.hojas[0].error!.muestra).toEqual([['Trabajador', 'Enero', 'Febrero'], ['xxxxxx xxx', '0.000,00', '0.000,00'], ['xxxxxxx xxx', '0.000,00', '0.000,00']]);
  });

  it('sin fila de titulos, la primera fila de datos no se toma por titulos', () => {
    const v = conHoja(hoja('sin titulos.xlsx', [['4650001', 'Fulano Uno', 'pendiente', 1873.45], ['4650002', 'Mengana Dos', 'pendiente', 1100]]));
    expect(JSON.stringify(v)).toMatch(RASTRO);
    expect(JSON.stringify(vistaParaLector(v, SIN))).not.toMatch(RASTRO);
  });

  it('el error de un importe mal escrito dice la fila, sin el importe', () => {
    const h = hoja('sumas y saldos.xlsx', [
      ['Cuenta', 'Descripción', 'Debe', 'Haber'],
      ['4300001', 'Cliente Uno', '1.500,00', '0,00'],
      ['4300002', 'Cliente Dos', '2.500,00', '0,00'],
      ['4650001', 'Fulano Uno', '0,00', '1200.40'],
    ]);
    const v = conHoja(h);
    expect(v.hojas[0].error!.mensaje).toMatch(/fila 4: importe ambiguo: «1200\.40»/);
    const punto = { clave: 'hoja:sumas y saldos.xlsx:Hoja1', nivel: 'ERROR' as const, texto: `sumas y saldos.xlsx › Hoja1: ${h.error!.mensaje}` };
    const con = { ...v, comprobaciones: { ...v.comprobaciones, puntos: [punto] } };
    const vista = vistaParaLector(con, SIN);
    expect(JSON.stringify(vista)).not.toMatch(RASTRO);
    expect(vista.hojas[0].error!.mensaje).toMatch(/fila 4: importe ambiguo: «0000\.00» lleva el punto/);
    expect(vista.comprobaciones.puntos[0].texto).toMatch(/^sumas y saldos\.xlsx › Hoja1: .*fila 4: importe ambiguo: «0000\.00»/);
  });

  it('el mensaje de las comprobaciones, que copia ese error, tampoco da el importe', () => {
    const texto = 'sumas y saldos.xlsx › Hoja1: no se han podido leer los importes (fila 4: importe ambiguo: «1200.40» lleva el punto como separador)';
    const puntos = [{ clave: 'hoja:sumas y saldos.xlsx:Hoja1', nivel: 'ERROR' as const, texto }];
    const c = { ...nivelDe(puntos, 2026), puntos };
    expect(c.mensaje).toContain('«1200.40»');
    const vista = comprobacionesParaLector(c, SIN);
    expect(JSON.stringify(vista)).not.toContain('1200.40');
    expect(vista.mensaje).toBe(c.mensaje.replace('1200.40', '0000.00'));
    expect(comprobacionesParaLector(c, CON)).toEqual(c);
  });

  it('con Nominas sale todo igual', () => {
    const v = conHoja(hoja('diario.xlsx', DIARIO));
    expect(vistaParaLector(v, CON).hojas).toEqual(v.hojas);
  });
});

it('D22: las partidas de la cartera sin cliente ni proveedor no dan las de un trabajador', () => {
  const punto = {
    clave: 'cartera:sin-tercero',
    nivel: 'ERROR' as const,
    texto: '3 partidas de la cartera no tienen un cliente o proveedor.',
    detalle: ['Fila 3: F-1 · Cliente Raro · 4300099', 'Fila 4: NOM-12 · Fulano Uno · 00000000T · 4650001', 'Fila 5: NOM-12 · Mengana Dos · 4650002'],
  };
  const c = { puntos: [punto] };
  expect(comprobacionesParaLector(c, SIN).puntos[0].detalle).toEqual([punto.detalle[0], '465 Remuneraciones pendientes de pago: el detalle por trabajador está en Nóminas.']);
  expect(comprobacionesParaLector(c, CON)).toEqual(c);
});

describe('D22: la 465 fundida con mas de 500 diferencias', () => {
  // 499 clientes, tres trabajadores (solo el primero cabe en las 500) y una cuenta mas.
  const clientes = Array.from({ length: 499 }, (_, i) => fila(`43${String(i + 1).padStart(5, '0')}`, `Cliente ${i + 1}`, 1));
  const comparacion = [...clientes, fila('4650001', 'Fulano Uno', -1000.11, 1), fila('4650002', 'Mengana Dos', -1000.22, 1), fila('4650003', 'Fulano Tres', -1000.33), fila('4750000', 'HP acreedora', -50)];
  const vista = vistaDe(analisis({ comparacion }));

  it('suma a todos los trabajadores y el total cuenta la 465 una vez', () => {
    const r = vistaParaLector(vista, SIN).repeticion!;
    expect(r.diferencias).toHaveLength(500);
    expect(r.diferencias[499]).toEqual({ subcuenta: '465', nombre: 'Remuneraciones pendientes de pago', anterior: 0, nuevo: -3000.66, diferencia: -3000.66, movimientos2027: 2 });
    expect(r.totalDiferencias).toBe(501);
    expect(JSON.stringify(r)).not.toMatch(RASTRO);
  });

  it('si todos los trabajadores van detras de las 500, la 465 sale igual', () => {
    const lejos = vistaDe(analisis({ comparacion: [fila('4000001', 'Proveedor Uno', -1), ...comparacion] }));
    const r = vistaParaLector(lejos, SIN).repeticion!;
    expect(r.diferencias.at(-1)).toMatchObject({ subcuenta: '465', nuevo: -3000.66 });
    expect(r.totalDiferencias).toBe(502);
  });

  // FUS-3: la 465 de tres cifras va en la misma fila que las de los trabajadores y se contaba aparte.
  it('la 465 general y las de los trabajadores son una sola diferencia', () => {
    const general = [fila('465', 'Sueldos a pagar', -5), fila('4650001', 'Fulano Uno', -1), fila('4650002', 'Mengana Dos', -2)];
    const una = { subcuenta: '465', nombre: 'Remuneraciones pendientes de pago', anterior: 0, nuevo: -8, diferencia: -8, movimientos2027: 0 };
    expect(vistaParaLector(vistaDe(analisis({ comparacion: general })), SIN).repeticion).toMatchObject({ diferencias: [una], totalDiferencias: 1 });
    // Tambien si la general va detras de las 500 primeras, y sin trabajadores se queda como estaba.
    const lejos = vistaParaLector(vistaDe(analisis({ comparacion: [fila('4000001', 'Proveedor Uno', -1), ...clientes, ...general] })), SIN).repeticion!;
    expect([lejos.diferencias.at(-1), lejos.totalDiferencias]).toEqual([una, 501]);
    expect(vistaParaLector(vistaDe(analisis({ comparacion: general.slice(0, 1) })), SIN).repeticion).toMatchObject({ diferencias: [{ subcuenta: '465', nuevo: -5 }], totalDiferencias: 1 });
  });

  it('con Nominas, las 500 primeras y su total, sin ningun dato de mas', () => {
    expect(vistaParaLector(vista, CON).repeticion).toEqual({
      modo: 'REEMPLAZAR',
      textoModo: 'La apertura del 1-1-2027 se sustituye por la nueva.',
      diferencias: comparacion.slice(0, 500),
      totalDiferencias: 503,
      partidasQueSiguen: 0,
      activosQueSiguen: 0,
    });
  });

  it('un borrador guardado antes de este cambio se sigue viendo, con lo que cabia en las 500', () => {
    const antiguo = JSON.parse(JSON.stringify(vista)) as VistaCarga & { repeticion: Record<string, unknown> };
    delete antiguo.repeticion!.trabajadores;
    expect(vistaParaLector(antiguo as VistaCarga, SIN).repeticion!.diferencias.at(-1)).toMatchObject({ subcuenta: '465', nuevo: -1000.11 });
  });
});
