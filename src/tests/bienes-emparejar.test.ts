/**
 * Que fila del fichero es cada bien al repetir «Traer la contabilidad de 2026»,
 * cuando hay varios con el mismo nombre y la misma cuenta. Lo que no puede pasar
 * en silencio: que uno vendido vuelva en uso, o que dos se cambien los datos.
 */
import { describe, it, expect } from '@jest/globals';
import { emparejarActivos } from '../services/arranque/definitiva';

interface Opciones { baja?: string; amortizado?: boolean; coeficiente?: number }
const bien = (id: string, fechaAlta: string, coste: number, amortAcumuladaInicial: number, o: Opciones = {}) => ({
  id, descripcion: 'Torno CNC', subcuentaBien: '2130000000', fechaAlta, coste, amortAcumuladaInicial,
  coeficiente: o.coeficiente ?? 10, valorResidual: 0, fechaBaja: o.baja ?? null, dotaciones: o.amortizado ? [{ id: `d-${id}` }] : [],
});
const fila = (fechaAlta: string | undefined, coste: number, amortAcumulada: number) => ({ descripcion: 'Torno CNC', cuentaBien: '2130000000', ...(fechaAlta ? { fechaAlta } : {}), coste, amortAcumulada });
type Bien = ReturnType<typeof bien>;
/** «A>0»: el bien A es la fila 0. */
const resultado = (previos: Bien[], filas: ReturnType<typeof fila>[]) => {
  const r = emparejarActivos(previos, filas, 2027);
  const parejas = (xs: Array<{ id: string; fila: number | null }>) => xs.map((x) => `${x.id}>${x.fila}`).sort();
  return { siguen: parejas(r.siguen), rehechos: parejas(r.rehechos), cambian: r.cambian.map((x) => x.id), deBaja: r.deBaja.map((x) => x.id) };
};
/** El resultado no puede depender del orden en que la base devuelva los bienes. */
const enLosDosOrdenes = (previos: Bien[], filas: ReturnType<typeof fila>[]) => {
  const r = resultado(previos, filas);
  expect(resultado([...previos].reverse(), filas)).toEqual(r);
  return r;
};

describe('varios bienes con el mismo nombre y la misma cuenta', () => {
  it('uno vendido al que la gestoría corrige la fecha, y coincide con la del otro: para, no vuelve en uso', () => {
    const r = enLosDosOrdenes(
      [bien('A', '2022-01-01', 5000, 2000), bien('C', '2024-01-01', 5000, 1000, { baja: '2027-02-10' })],
      [fila('2022-01-01', 5000, 2500), fila('2022-01-01', 5000, 1500)],
    );
    expect(r).toMatchObject({ siguen: [], deBaja: ['C'] });
  });

  it('uno vendido no coge la fila de otro si el fichero trae la suya, aunque cambie su amortización', () => {
    const filas = [fila('2022-01-01', 5000, 2500), fila('2023-01-01', 5000, 2000)];
    // El de 2023 ya no se llama igual en la app, o no venía antes.
    expect(resultado([bien('A', '2022-01-01', 5000, 2000, { baja: '2027-02-10' })], filas)).toMatchObject({ siguen: [], deBaja: ['A'] });
    expect(resultado([bien('A', '2022-01-01', 5000, 2000, { amortizado: true })], filas)).toMatchObject({ siguen: [], cambian: ['A'] });
  });

  it('si la gestoría corrige la fecha de uno y coincide con la del otro, con los mismos importes, no para', () => {
    const filas = [fila('2024-01-01', 5000, 2000), fila('2024-01-01', 5000, 1000)];
    const B = bien('B', '2024-01-01', 5000, 1000, { amortizado: true });
    expect(enLosDosOrdenes([bien('A', '2022-01-01', 5000, 2000, { amortizado: true }), B], filas)).toEqual({ siguen: ['A>0', 'B>1'], rehechos: [], cambian: [], deBaja: [] });
    expect(enLosDosOrdenes([bien('A', '2022-01-01', 5000, 2000, { baja: '2027-02-10' }), { ...B, dotaciones: [] }], filas)).toEqual({ siguen: ['A>0'], rehechos: ['B>1'], cambian: [], deBaja: [] });
  });

  it('uno en uso es la fila con su fecha, aunque otra nueva tenga su coste y su amortización de antes', () => {
    const A = bien('A', '2022-01-01', 5000, 2000);
    expect(resultado([A], [fila('2022-01-01', 5000, 2500), fila('2023-01-01', 5000, 2000)]).rehechos).toEqual(['A>0']);
    expect(resultado([A], [fila('2023-01-01', 5000, 0), fila('2022-01-01', 5200, 2500)]).rehechos).toEqual(['A>1']);
  });

  it('solo es seguro cuál es cuál si la fecha lo dice, si no cambia nada o si todos tienen los mismos datos', () => {
    const seguros = (previos: Bien[], filas: ReturnType<typeof fila>[]) => emparejarActivos(previos, filas, 2027).rehechos.map((x) => x.seguro);
    const dos = (b: Opciones) => [bien('A', '2022-01-01', 5000, 2000), bien('B', '2024-01-01', 5000, 1500, b)];
    const sinFecha = [fila(undefined, 5000, 2500), fila(undefined, 5000, 2000)];
    expect(seguros(dos({ coeficiente: 20 }), [fila('2022-01-01', 5000, 2500), fila('2024-01-01', 5000, 2000)])).toEqual([true, true]);
    expect(seguros(dos({ coeficiente: 20 }), sinFecha)).toEqual([false, false]);
    expect(seguros(dos({}), sinFecha)).toEqual([true, true]);
    expect(seguros(dos({ coeficiente: 20 }), [fila(undefined, 5000, 1500), fila(undefined, 5000, 2000)])).toEqual([true, true]);
    // La gestoría corrige la fecha de uno y queda igual que la del otro: ninguno de los dos está claro.
    expect(seguros(dos({ coeficiente: 20 }), [fila('2024-01-01', 5000, 2500), fila('2024-01-01', 5000, 2000)])).toEqual([false, false]);
    // Uno solo de antes y dos en el fichero sin fecha: no se sabe cuál es.
    expect(seguros([bien('A', '2022-01-01', 5000, 2000)], sinFecha)).toEqual([false]);
  });

  it('con la misma fecha y distinto coste, el coste dice cuál es cada uno: no se cambian los datos', () => {
    const A = bien('A', '2022-01-10', 5000, 1000, { coeficiente: 25 });
    const B = bien('B', '2022-01-10', 8000, 2000);
    const claras = (previos: Bien[], filas: ReturnType<typeof fila>[]) => {
      const r = [previos, [...previos].reverse()].map((p) => emparejarActivos(p, filas, 2027).rehechos.map((x) => `${x.id}>${x.fila} ${x.seguro}`).sort());
      expect(r[1]).toEqual(r[0]);
      return r[0];
    };
    for (const fecha of ['2022-01-10', undefined]) expect(claras([A, B], [fila(fecha, 5000, 1500), fila(fecha, 8000, 2800)])).toEqual(['A>0 true', 'B>1 true']);
    // La gestoría corrige la fecha de uno, o no la trae.
    for (const fecha of ['2024-01-10', undefined]) expect(claras([A, B], [fila(fecha, 5000, 1500), fila('2022-01-10', 8000, 2800)])).toEqual(['A>0 true', 'B>1 true']);
    // Uno ya no viene: la fila que queda es del que tiene su coste.
    for (const fecha of ['2022-01-10', undefined]) expect(claras([A, B], [fila(fecha, 8000, 2800)])).toEqual(['B>0 true']);
    // El que se dio de baja en 2026 y ya no viene no crea dudas.
    expect(claras([bien('C', '2022-01-10', 8000, 500, { baja: '2026-12-15', coeficiente: 5 }), B], [fila(undefined, 8000, 2800)])).toEqual(['B>0 true']);
  });

  it('uno vendido se queda con su fila aunque la gestoría quite la del otro, que tiene otro coste', () => {
    const A = bien('A', '2022-01-10', 900, 300);
    const B = bien('B', '2022-01-10', 3000, 900, { baja: '2027-02-10' });
    for (const fecha of ['2022-01-10', undefined]) {
      expect(enLosDosOrdenes([A, B], [fila(fecha, 3000, 900)])).toEqual({ siguen: ['B>0'], rehechos: [], cambian: [], deBaja: [] });
      expect(enLosDosOrdenes([A, B], [fila(fecha, 3000, 1200)])).toMatchObject({ siguen: [], deBaja: ['B'] });
      expect(enLosDosOrdenes([A, B], [fila(fecha, 900, 500), fila(fecha, 3000, 900)])).toEqual({ siguen: ['B>1'], rehechos: ['A>0'], cambian: [], deBaja: [] });
    }
  });

  it('uno vendido que el fichero trae igual no para la carga, aunque falte otro o le corrijan la fecha', () => {
    const baja = { baja: '2027-02-10' };
    // Sin fechas, y el tercero ya no viene.
    for (const altas of [['2022-01-10', '2023-01-10', '2021-01-10'], ['2026-12-31', '2026-12-31', '2026-12-31']]) {
      for (const amortizado of [1500, 1600]) {
        expect(enLosDosOrdenes([bien('V', altas[0], 5000, 2000, baja), bien('E', altas[1], 5000, 1500), bien('Q', altas[2], 8000, 3000)], [fila(undefined, 5000, 2000), fila(undefined, 5000, amortizado)])).toEqual({ siguen: ['V>0'], rehechos: ['E>1'], cambian: [], deBaja: [] });
      }
    }
    // Con fechas, y la del otro corregida; también si eran idénticos.
    for (const [antes, ahora] of [[1000, 1500], [2000, 1990]]) {
      expect(enLosDosOrdenes([bien('V', '2022-01-10', 5000, 2000, baja), bien('E', '2022-01-10', 5000, antes)], [fila('2022-01-10', 5000, 2000), fila('2022-01-15', 5000, ahora)])).toEqual({ siguen: ['V>0'], rehechos: ['E>1'], cambian: [], deBaja: [] });
    }
  });

  it('uno en uso no desaparece si le corrigen el coste y queda como el que se dio de baja en 2026, que ya no viene', () => {
    for (const amortizado of [465.16, 420]) {
      expect(enLosDosOrdenes([bien('V', '2024-06-01', 900, amortizado, { baja: '2026-11-15' }), bien('E', '2024-06-01', 1089, 562.84)], [fila('2024-06-01', 900, 465.16)])).toEqual({ siguen: [], rehechos: ['E>0'], cambian: [], deBaja: [] });
    }
  });

  it('con uno vendido o amortizado de por medio, los datos solo pasan si está claro de quién es la fila', () => {
    const seguros = (previos: Bien[], filas: ReturnType<typeof fila>[]) => emparejarActivos(previos, filas, 2027).rehechos.map((x) => `${x.id}>${x.fila} ${x.seguro}`);
    // La única fila es la del vendido en todo: el porcentaje del otro no le vale.
    const V = bien('V', '2022-01-10', 5000, 2000, { baja: '2027-02-10', coeficiente: 25 });
    expect(seguros([V, bien('E', '2022-01-10', 5000, 1000)], [fila('2022-01-10', 5000, 2000)])).toEqual(['E>0 false']);
    expect(seguros([V, bien('E', '2023-01-10', 5000, 1000)], [fila(undefined, 5000, 2000)])).toEqual(['E>0 false']);
    // El otro sigue con una fila igual en todo, pero si la gestoría ha sumado a los dos la amortización de 2026, esa
    // es la de este (1.000 + 1.000): mejor preguntar que cambiarles el porcentaje sin decirlo.
    const E = bien('E', '2022-01-10', 5000, 1000, { coeficiente: 25 });
    expect(seguros([bien('A', '2022-01-10', 5000, 2000, { amortizado: true }), E], [fila('2022-01-10', 5000, 2000), fila('2022-01-15', 5000, 1500)])).toEqual(['E>1 false']);
    expect(seguros([bien('A', '2022-01-10', 5000, 2000, { baja: '2027-02-10' }), E], [fila('2022-01-10', 5000, 2000), fila('2022-01-10', 5000, 1500)])).toEqual(['E>1 false']);
  });

  it('uno de baja en 2026 que el fichero trae igual tampoco para la carga si al otro, de otro coste, le corrigen la fecha', () => {
    for (const amortizado of [2000, 5000]) {
      for (const fecha of ['2022-01-15', undefined]) {
        expect(enLosDosOrdenes([bien('V', '2022-01-10', 5000, amortizado, { baja: '2026-12-15' }), bien('E', '2022-01-10', 8000, 3000)], [fila('2022-01-10', 5000, amortizado), fila(fecha, 8000, 3800)])).toEqual({ siguen: ['V>0'], rehechos: ['E>1'], cambian: [], deBaja: [] });
      }
    }
  });

  it('si la única fila es la de uno de baja en 2026 en todo, el otro no le pone su porcentaje', () => {
    const V = bien('V', '2022-01-10', 5000, 2000, { baja: '2026-12-15' });
    for (const [alta, fecha] of [['2022-01-10', '2022-01-10'], ['2023-05-05', undefined]] as const) {
      const r = emparejarActivos([V, bien('E', alta, 8000, 3000, { coeficiente: 25 })], [fila(fecha, 5000, 2000)], 2027);
      expect(r.rehechos.filter((x) => x.seguro)).toEqual([]);
    }
  });

  it('400 con el mismo nombre se emparejan en menos de dos segundos', () => {
    const fecha = (i: number) => new Date(Date.UTC(2020, 0, 1 + i)).toISOString().slice(0, 10);
    const n = [...Array(400).keys()];
    const antes = Date.now();
    const r = emparejarActivos(n.map((i) => bien(`B${i}`, fecha(i), 1000, 100)), n.map((i) => fila(fecha(i), 1000, 200)), 2027);
    expect(r.rehechos).toHaveLength(400);
    expect(Date.now() - antes).toBeLessThan(2000);
  }, 60_000);
});
