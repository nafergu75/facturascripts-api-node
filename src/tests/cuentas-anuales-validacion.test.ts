// ARI-05: comprobaciones antes de dar unas cuentas anuales por «Lista para presentar».
//
// Regresion: generar() creaba siempre la version READY, aunque el ejercicio
// estuviera abierto, el balance no cuadrara, faltara el NIF o la memoria tuviera
// datos pendientes; y el XBRL salia igual (con 'SIN-NIF' o descuadrado).
import { validarCuentasAnuales, DatosValidacionCuentas, LIMITES_ART_257 } from '../domain/validacionCuentasAnuales';

const BASE: DatosValidacionCuentas = {
  modelo: 'PYME',
  ejercicio: 2026,
  estadoEjercicio: 'CERRADO',
  descuadre: 0,
  descuadreAnterior: 0,
  nif: 'B12345674',
  pendientesMemoria: [],
  totalActivo: 100000,
  cifraNegocios: 200000,
  plantillaMedia: 3,
};
const v = (cambios: Partial<DatosValidacionCuentas> = {}) => validarCuentasAnuales({ ...BASE, ...cambios });

describe('validarCuentasAnuales', () => {
  it('T1 todo correcto: sin bloqueos ni avisos y con XBRL', () => {
    expect(v()).toEqual({ bloqueos: [], bloqueosNoForzables: [], avisos: [], xbrlPermitido: true, motivoSinXbrl: null });
  });

  it('T2 ejercicio abierto: bloquea, pero el XBRL se puede generar para revisarlo', () => {
    const r = v({ estadoEjercicio: 'ABIERTO' });
    expect(r.bloqueos).toEqual(['El ejercicio 2026 está abierto: cierra el ejercicio y genera una versión nueva para presentarla.']);
    expect(r.xbrlPermitido).toBe(true);
    expect(r.motivoSinXbrl).toBeNull();
  });

  it('T3 balance descuadrado: bloquea y no hay XBRL', () => {
    const r = v({ descuadre: 100 });
    expect(r.bloqueos[0]).toContain('no cuadra (diferencia 100,00 €)');
    expect(r.xbrlPermitido).toBe(false);
    expect(r.motivoSinXbrl).toBe(r.bloqueos[0]);
    // Importes de 4 cifras con punto de miles, como en el resto de las cuentas.
    expect(v({ descuadre: 1234.5 }).bloqueos[0]).toContain('(diferencia 1.234,50 €)');
  });

  it('T4 comparativo de N-1 descuadrado: bloquea y no hay XBRL', () => {
    const r = v({ descuadreAnterior: -50.5 });
    expect(r.bloqueos).toHaveLength(1);
    expect(r.bloqueos[0]).toContain('2025 no cuadra');
    expect(r.bloqueos[0]).toContain('-50,50 €');
    expect(r.xbrlPermitido).toBe(false);
  });

  it('T5 NIF vacio o con el control mal: bloquea y no hay XBRL', () => {
    for (const nif of ['', 'B12345678']) {
      const r = v({ nif });
      expect(r.bloqueos).toHaveLength(1);
      expect(r.bloqueos[0]).toContain('NIF');
      expect(r.xbrlPermitido).toBe(false);
      expect(r.motivoSinXbrl).toBe(r.bloqueos[0]);
    }
  });

  it('T6 pendientes de la memoria: bloquea, pero hay XBRL', () => {
    const r = v({ pendientesMemoria: ['domicilio social', 'NIF'] });
    expect(r.bloqueos).toEqual(['La memoria tiene 2 dato(s) pendiente(s): domicilio social; NIF.']);
    expect(r.xbrlPermitido).toBe(true);
  });

  it('el motivo sin XBRL es el primero que salta (descuadre antes que NIF)', () => {
    const r = v({ descuadre: 10, nif: '' });
    expect(r.bloqueos).toHaveLength(2);
    expect(r.motivoSinXbrl).toBe(r.bloqueos[0]);
    expect(r.motivoSinXbrl).toContain('no cuadra');
  });

  it('T7 PYMES con dos limites superados: aviso sin citar el 257.1, sin bloquear', () => {
    const r = v({ totalActivo: 4_000_001, cifraNegocios: 8_000_001 });
    expect(r.avisos).toHaveLength(1);
    expect(r.avisos[0]).toMatch(/PYMES/);
    expect(r.avisos[0]).not.toMatch(/257/);
    expect(r.bloqueos).toEqual([]);
  });

  it('T8 justo en el limite no cuenta como superado', () => {
    expect(
      v({ totalActivo: LIMITES_ART_257.activo, cifraNegocios: LIMITES_ART_257.cifraNegocios, plantillaMedia: LIMITES_ART_257.plantillaMedia }).avisos,
    ).toEqual([]);
  });

  it('T9 modelo normal: los limites no aplican', () => {
    expect(v({ modelo: 'NORMAL', totalActivo: 10_000_000, cifraNegocios: 20_000_000, plantillaMedia: 300 }).avisos).toEqual([]);
  });

  it('T10 sin plantilla media y con un limite superado: avisa de que falta', () => {
    const r = v({ plantillaMedia: null, totalActivo: 4_000_001 });
    expect(r.avisos).toEqual(['Falta la plantilla media: no se puede comprobar si la sociedad puede usar el modelo PYMES.']);
    // Sin ningun limite superado, la plantilla no cambia nada: no se avisa.
    expect(v({ plantillaMedia: null }).avisos).toEqual([]);
  });

  it('T11 abreviado con dos limites superados: cita el 257.1 y nombra el abreviado', () => {
    const r = v({ modelo: 'ABREVIADO', totalActivo: 4_000_001, plantillaMedia: 51 });
    expect(r.avisos).toHaveLength(1);
    expect(r.avisos[0]).toMatch(/257\.1/);
    expect(r.avisos[0]).toContain('modelo abreviado');
    expect(r.avisos[0]).toContain('2025');
  });

  it('T12 cerrado sin asientos de cierre: no bloquea, pero avisa', () => {
    const r = v({ estadoEjercicio: 'CERRADO_SIN_ASIENTOS' });
    expect(r.bloqueos).toEqual([]);
    expect(r.avisos).toEqual(['El ejercicio está marcado como cerrado sin asientos de cierre: se puede reabrir y sus cifras cambiar.']);
  });

  it('T13 la memoria incompleta es el unico bloqueo que el administrador puede forzar', () => {
    expect(v({ pendientesMemoria: ['plantilla media'] }).bloqueosNoForzables).toEqual([]);
    const r = v({ estadoEjercicio: 'ABIERTO', descuadre: 100, nif: '', pendientesMemoria: ['plantilla media'] });
    expect(r.bloqueos).toHaveLength(4);
    expect(r.bloqueosNoForzables).toHaveLength(3);
    expect(r.bloqueosNoForzables.some((b) => b.startsWith('La memoria tiene'))).toBe(false);
  });
});
