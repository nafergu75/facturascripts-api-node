// Plantillas de las facturas de venta: catalogo, plantilla de cada serie y lo
// que cambia cada una (envases, ceramica, descuento, IVA por tipo, diseno del PDF).
import {
  admiteCeramica,
  admiteDescuento,
  admiteEnvases,
  admitePesoBruto,
  admiteTextoAdicional,
  catalogoPlantillas,
  dibujoDe,
  ivaPorTipo,
  motivoPlantillaSerie,
  normalizarPlantillaId,
  plantillaAutomatica,
  plantillaAutomaticaSerieA,
  plantillaAutomaticaSerieB,
  plantillaDisenada,
  plantillaDisponible,
  plantillaEfectivaSerie,
  PLANTILLAS_VENTA,
  SERIE_FACTURA_DE_PROFORMA,
  serieFacturaDeProforma,
  type ContextoPlantillas,
} from '../domain/plantillasFactura';

/** Empresa espanola que repercute el IEEPNR, espanola que no, espanola que vende ceramica y extranjera. */
const CON_IEEPNR = { espanola: true, repercuteIeepnr: true };
const SIN_IEEPNR = { espanola: true, repercuteIeepnr: false };
const CERAMICA = { espanola: true, repercuteIeepnr: false, vendeCeramica: true };
const FUERA = { espanola: false, repercuteIeepnr: false };

describe('plantillas de factura de venta', () => {
  it('catalogo: default, A, B y C, todas con diseno; la A y la B no estan disponibles en una empresa extranjera', () => {
    expect(PLANTILLAS_VENTA).toEqual(['default', 'A', 'B', 'C']);
    const es = catalogoPlantillas(SIN_IEEPNR);
    expect(es.map((p) => [p.id, p.disponible])).toEqual([['default', true], ['A', true], ['B', true], ['C', true]]);
    const fuera = catalogoPlantillas(FUERA);
    expect(fuera.find((p) => p.id === 'A')).toMatchObject({ disponible: false, soloEmpresaEspanola: true, envases: true, calculoIva: 'tipo' });
    expect(fuera.find((p) => p.id === 'default')).toMatchObject({ nombre: 'Estándar', descripcion: 'La de siempre', envases: false, calculoIva: 'linea', disponible: true });
    expect(fuera.find((p) => p.id === 'B')).toMatchObject({ disenada: true, disponible: false, soloEmpresaEspanola: true, envases: false, ceramica: true, descuento: false, calculoIva: 'tipo' });
    expect(fuera.find((p) => p.id === 'C')).toMatchObject({ disenada: true, disponible: true, envases: false, ceramica: false, descuento: true, calculoIva: 'linea' });
    expect(['default', 'A', 'B', 'C'].map(plantillaDisenada)).toEqual([true, true, true, true]);
  });

  it('catalogo: seriesAutomaticas dice que serie A, B o C (y sus proformas PA, PB o PC) usa cada plantilla sin elegirla', () => {
    const series = (ctx: ContextoPlantillas) => Object.fromEntries(catalogoPlantillas(ctx).map((p) => [p.id, p.seriesAutomaticas]));
    expect(series(CON_IEEPNR)).toEqual({ default: ['B', 'PB'], A: ['A', 'PA'], B: [], C: ['C', 'PC'] });
    expect(series(SIN_IEEPNR)).toEqual({ default: ['A', 'B', 'PA', 'PB'], A: [], B: [], C: ['C', 'PC'] });
    expect(series(CERAMICA)).toEqual({ default: ['A', 'PA'], A: [], B: ['B', 'PB'], C: ['C', 'PC'] });
    expect(series({ ...CERAMICA, repercuteIeepnr: true })).toEqual({ default: [], A: ['A', 'PA'], B: ['B', 'PB'], C: ['C', 'PC'] });
    // Fuera de Espana la A y la B no estan: sus series usan la estandar.
    expect(series({ ...FUERA, repercuteIeepnr: true, vendeCeramica: true })).toEqual({ default: ['A', 'B', 'PA', 'PB'], A: [], B: [], C: ['C', 'PC'] });
  });

  it('catalogo: automaticaSerieA marca la A solo si la empresa es espanola y repercute el IEEPNR', () => {
    const automatica = (ctx: typeof CON_IEEPNR) => catalogoPlantillas(ctx).filter((p) => p.automaticaSerieA).map((p) => p.id);
    expect(automatica(CON_IEEPNR)).toEqual(['A']);
    expect(automatica(SIN_IEEPNR)).toEqual(['default']);
    expect(automatica(FUERA)).toEqual(['default']);
    expect(plantillaAutomaticaSerieA({ espanola: false, repercuteIeepnr: true })).toBe('default');
  });

  it('plantillaAutomaticaSerieB: la B solo si la empresa es espanola y vende ceramica', () => {
    expect(plantillaAutomaticaSerieB(CERAMICA)).toBe('B');
    expect(plantillaAutomaticaSerieB(SIN_IEEPNR)).toBe('default');
    expect(plantillaAutomaticaSerieB({ ...CERAMICA, vendeCeramica: false })).toBe('default');
    expect(plantillaAutomaticaSerieB({ ...CERAMICA, espanola: false })).toBe('default');
  });

  it('normalizarPlantillaId: lo desconocido pasa a default', () => {
    expect(normalizarPlantillaId('A')).toBe('A');
    expect(normalizarPlantillaId('a')).toBe('default');
    expect(normalizarPlantillaId('B2')).toBe('default');
    expect(normalizarPlantillaId(undefined)).toBe('default');
    expect(normalizarPlantillaId(null)).toBe('default');
  });

  it('plantilla efectiva de la serie: la elegida o, automatica, la A en la serie A de una empresa espanola que repercute el IEEPNR', () => {
    expect(plantillaEfectivaSerie({ codigo: 'A', plantilla: null }, CON_IEEPNR)).toBe('A');
    // Una empresa que no repercute el IEEPNR (no vende envases) sigue con la de siempre en su serie A.
    expect(plantillaEfectivaSerie({ codigo: 'A', plantilla: null }, SIN_IEEPNR)).toBe('default');
    expect(plantillaEfectivaSerie({ codigo: 'A', plantilla: null }, FUERA)).toBe('default');
    for (const codigo of ['R', 'P', 'RT', 'D', 'BB']) expect(plantillaEfectivaSerie({ codigo, plantilla: null }, CON_IEEPNR)).toBe('default');
    // La serie B usa sola la B (ceramica) si la empresa vende ceramica, y solo en Espana; la C, la C (servicios).
    expect(plantillaEfectivaSerie({ codigo: 'B', plantilla: null }, CERAMICA)).toBe('B');
    expect(plantillaEfectivaSerie({ codigo: 'B', plantilla: null }, SIN_IEEPNR)).toBe('default');
    expect(plantillaEfectivaSerie({ codigo: 'B', plantilla: null }, { ...FUERA, vendeCeramica: true })).toBe('default');
    expect(plantillaEfectivaSerie({ codigo: 'C', plantilla: null }, FUERA)).toBe('C');
    expect(plantillaEfectivaSerie({ codigo: 'B', plantilla: 'default' }, CERAMICA)).toBe('default');
    expect(plantillaAutomatica(' b ', CERAMICA)).toBe('B');
    expect(plantillaAutomatica(' b ', SIN_IEEPNR)).toBe('default');
    // Elegida a mano, la B vale aunque la empresa no diga que vende ceramica.
    expect(plantillaEfectivaSerie({ codigo: 'B', plantilla: 'B' }, SIN_IEEPNR)).toBe('B');
    expect(plantillaEfectivaSerie({ codigo: 'A', plantilla: 'default' }, CON_IEEPNR)).toBe('default');
    // Elegida a mano, la A vale aunque no se repercuta (el IEEPNR sale a 0).
    expect(plantillaEfectivaSerie({ codigo: 'B', plantilla: 'A' }, SIN_IEEPNR)).toBe('A');
    expect(plantillaEfectivaSerie({ codigo: 'P', plantilla: 'C' }, SIN_IEEPNR)).toBe('C');
    // Elegida la A y la empresa pasa a ser extranjera: la estandar.
    expect(plantillaEfectivaSerie({ codigo: 'A', plantilla: 'A' }, FUERA)).toBe('default');
  });

  it('motivoPlantillaSerie: por que cada serie usa su plantilla (la casilla, el codigo, elegida o solo en Espana)', () => {
    const motivo = (codigo: string, ctx: ContextoPlantillas, plantilla: string | null = null) => motivoPlantillaSerie({ codigo, plantilla }, ctx);
    // Serie A: la A si la empresa repercute el IEEPNR; si no, la estandar por la casilla sin marcar.
    expect(motivo('A', CON_IEEPNR)).toBe('ieepnr');
    expect(motivo('A', SIN_IEEPNR)).toBe('sinIeepnr');
    expect(motivo(' a ', SIN_IEEPNR)).toBe('sinIeepnr');
    // Serie B: la B si vende ceramica; si no (o sin el dato), la estandar por la casilla sin marcar.
    expect(motivo('B', CERAMICA)).toBe('ceramica');
    expect(motivo('B', SIN_IEEPNR)).toBe('sinCeramica');
    expect(motivo('B', { ...CERAMICA, vendeCeramica: false })).toBe('sinCeramica');
    // Serie C, la C; el resto, la estandar.
    expect(motivo('C', SIN_IEEPNR)).toBe('serieC');
    expect(motivo('C', FUERA)).toBe('serieC');
    for (const codigo of ['R', 'P', 'RT', 'BB', 'F2027']) expect(motivo(codigo, { ...CERAMICA, repercuteIeepnr: true })).toBe('estandar');
    // Elegida a mano: manda, salvo la A o la B en una empresa extranjera.
    expect(motivo('A', SIN_IEEPNR, 'default')).toBe('elegida');
    expect(motivo('B', SIN_IEEPNR, 'B')).toBe('elegida');
    expect(motivo('P', FUERA, 'C')).toBe('elegida');
    expect(motivo('A', FUERA, 'A')).toBe('soloEspana');
    // Fuera de Espana, la A y la B automaticas usan la estandar, como cualquier otra serie, aunque las casillas digan que si.
    expect(motivo('A', { ...FUERA, repercuteIeepnr: true })).toBe('estandar');
    expect(motivo('B', { ...FUERA, vendeCeramica: true })).toBe('estandar');
    expect(motivo('A', FUERA)).toBe('estandar');
    // El motivo cuadra con la plantilla que usa la serie.
    const usaEstandar = ['sinIeepnr', 'sinCeramica', 'soloEspana', 'estandar'];
    for (const ctx of [CON_IEEPNR, SIN_IEEPNR, CERAMICA, FUERA, { ...CERAMICA, repercuteIeepnr: true }]) {
      for (const codigo of ['A', 'B', 'C', 'R']) {
        const m = motivo(codigo, ctx);
        if (m !== 'elegida') expect([m, plantillaEfectivaSerie({ codigo, plantilla: null }, ctx) === 'default']).toEqual([m, usaEstandar.includes(m)]);
      }
    }
  });

  it('proformas PA, PB y PC: la plantilla automatica de la A, la B y la C, por el codigo', () => {
    const auto = (codigo: string, ctx: ContextoPlantillas) => plantillaEfectivaSerie({ codigo, plantilla: null }, ctx);
    // PA como la A: la A si la empresa repercute el IEEPNR; si no, la estandar.
    expect(auto('PA', CON_IEEPNR)).toBe('A');
    expect(auto('PA', SIN_IEEPNR)).toBe('default');
    // PB como la B: la B si vende ceramica; si no, la estandar.
    expect(auto('PB', CERAMICA)).toBe('B');
    expect(auto('PB', CON_IEEPNR)).toBe('default');
    // PC, siempre la C.
    expect(auto('PC', SIN_IEEPNR)).toBe('C');
    expect(auto('PC', FUERA)).toBe('C');
    // Fuera de Espana, PA y PB pasan a la estandar aunque las casillas digan que si.
    expect(auto('PA', { ...FUERA, repercuteIeepnr: true })).toBe('default');
    expect(auto('PB', { ...FUERA, vendeCeramica: true })).toBe('default');
    // Sin mirar mayusculas ni espacios; elegida a mano, manda la elegida.
    expect(plantillaAutomatica(' pa ', CON_IEEPNR)).toBe('A');
    expect(plantillaAutomatica('pb', CERAMICA)).toBe('B');
    expect(plantillaEfectivaSerie({ codigo: 'PA', plantilla: 'default' }, CON_IEEPNR)).toBe('default');
    expect(plantillaEfectivaSerie({ codigo: 'PC', plantilla: 'B' }, CERAMICA)).toBe('B');
    // Otras series de proformas siguen con la estandar.
    for (const codigo of ['P', 'PF', 'PX', 'PAB', 'APC']) expect(auto(codigo, { ...CERAMICA, repercuteIeepnr: true })).toBe('default');
  });

  it('proformas PA, PB y PC: el motivo de su plantilla es el de la A, la B y la C', () => {
    const motivo = (codigo: string, ctx: ContextoPlantillas, plantilla: string | null = null) => motivoPlantillaSerie({ codigo, plantilla }, ctx);
    expect(motivo('PA', CON_IEEPNR)).toBe('ieepnr');
    expect(motivo('PA', SIN_IEEPNR)).toBe('sinIeepnr');
    expect(motivo('PB', CERAMICA)).toBe('ceramica');
    expect(motivo('PB', SIN_IEEPNR)).toBe('sinCeramica');
    expect(motivo('PC', SIN_IEEPNR)).toBe('serieC');
    expect(motivo('PC', FUERA)).toBe('serieC');
    expect(motivo('PA', { ...FUERA, repercuteIeepnr: true })).toBe('estandar');
    expect(motivo('PB', { ...FUERA, vendeCeramica: true })).toBe('estandar');
    expect(motivo('PA', SIN_IEEPNR, 'A')).toBe('elegida');
    expect(motivo('PB', FUERA, 'B')).toBe('soloEspana');
    expect(motivo('P', CON_IEEPNR)).toBe('estandar');
    // El motivo cuadra con la plantilla que usa la serie.
    const usaEstandar = ['sinIeepnr', 'sinCeramica', 'soloEspana', 'estandar'];
    for (const ctx of [CON_IEEPNR, SIN_IEEPNR, CERAMICA, FUERA, { ...CERAMICA, repercuteIeepnr: true }]) {
      for (const codigo of ['PA', 'PB', 'PC', 'P']) {
        const m = motivo(codigo, ctx);
        expect([codigo, m, plantillaEfectivaSerie({ codigo, plantilla: null }, ctx) === 'default']).toEqual([codigo, m, usaEstandar.includes(m)]);
      }
    }
  });

  it('serieFacturaDeProforma: PA a la A, PB a la B y PC a la C; el resto, ninguna', () => {
    expect(['PA', 'PB', 'PC'].map(serieFacturaDeProforma)).toEqual(['A', 'B', 'C']);
    expect(serieFacturaDeProforma(' pc ')).toBe('C');
    expect(serieFacturaDeProforma('pa')).toBe('A');
    for (const codigo of ['P', 'PF', 'PX', 'A', 'C', 'PAB', '', null, undefined]) expect(serieFacturaDeProforma(codigo)).toBeNull();
    expect(SERIE_FACTURA_DE_PROFORMA).toEqual({ PA: 'A', PB: 'B', PC: 'C' });
  });

  it('la A lleva envases y la B ceramica; las dos, texto adicional, peso bruto, IVA por tipo, sin descuento y su propio diseno', () => {
    const todas = ['default', 'A', 'B', 'C'];
    expect(todas.map(admiteEnvases)).toEqual([false, true, false, false]);
    expect(todas.map(admiteCeramica)).toEqual([false, false, true, false]);
    expect(todas.map(admiteTextoAdicional)).toEqual([false, true, true, false]);
    expect(todas.map(admitePesoBruto)).toEqual([false, true, true, false]);
    expect(todas.map(admiteDescuento)).toEqual([true, false, false, true]);
    expect(todas.map(ivaPorTipo)).toEqual([false, true, true, false]);
    expect([...todas, 'otra'].map(dibujoDe)).toEqual(['estandar', 'A', 'B', 'estandar', 'estandar']);
    expect(plantillaDisponible('A', false)).toBe(false);
    expect(plantillaDisponible('B', false)).toBe(false);
    expect(plantillaDisponible('C', false)).toBe(true);
  });
});
