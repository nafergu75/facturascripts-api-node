/**
 * D46: un fichero de nominas sin la columna de Seguridad Social del trabajador,
 * la de IRPF o la de Seguridad Social de la empresa se RECHAZA (antes entraba
 * con un aviso «se toma 0», y esas nominas descuadraban el 111, el 190 y el
 * coste). El mensaje dice cuales faltan. Una columna presente con ceros sigue
 * valiendo. Lo mismo para las filas ya revisadas que llegan como JSON.
 * Sin base de datos: el lector es puro. Los NIF son inventados.
 */
import { letraNif } from '../utils/nif';
import { HttpError } from '../utils/http-errors';
import { TITULOS_PLANTILLA, filasDesdeJson, leerNominasDeFilas } from '../services/nominas/lector';

const nif = (n: number) => `${String(n).padStart(8, '0')}${letraNif(n)}`;

const SS_TRAB = 'Seguridad Social del trabajador';
const IRPF = 'Retención IRPF';
const SS_EMP = 'Seguridad Social de la empresa';

/** Lee y devuelve el error (o null si se ha leido). */
function rechazo(filas: unknown[][], opciones: Parameters<typeof leerNominasDeFilas>[1] = {}): HttpError | null {
  try {
    leerNominasDeFilas(filas, opciones);
    return null;
  } catch (e) {
    if (e instanceof HttpError) return e;
    throw e;
  }
}

describe('D46: columnas de Seguridad Social e IRPF obligatorias en el fichero de nominas', () => {
  it('sin ninguna de las tres columnas el fichero se rechaza y el mensaje las nombra', () => {
    const e = rechazo([
      ['Trabajador', 'NIF', 'Mes', 'Total devengado', 'Líquido a percibir'],
      ['Uno', nif(46000001), '03/2026', 1000, 1000],
    ]);
    expect(e).not.toBeNull();
    expect(e!.statusCode).toBe(400);
    expect(e!.message).toContain(SS_TRAB);
    expect(e!.message).toContain(IRPF);
    expect(e!.message).toContain(SS_EMP);
    const d = e!.details as { necesitaMapeo?: boolean; columnas?: unknown[]; filaCabecera?: number };
    expect(d.necesitaMapeo).toBe(true);
    expect(d.columnas).toHaveLength(5);
    expect(d.filaCabecera).toBe(1);
  });

  it.each([
    ['IRPF', ['Trabajador', 'NIF', 'Mes', 'Total devengado', 'SS trabajador', 'Líquido a percibir', 'SS empresa'], IRPF, [SS_TRAB, SS_EMP]],
    ['Seguridad Social del trabajador', ['Trabajador', 'NIF', 'Mes', 'Total devengado', 'IRPF', 'Líquido a percibir', 'SS empresa'], SS_TRAB, [IRPF, SS_EMP]],
    ['Seguridad Social de la empresa', ['Trabajador', 'NIF', 'Mes', 'Total devengado', 'SS trabajador', 'IRPF', 'Líquido a percibir'], SS_EMP, [SS_TRAB, IRPF]],
  ])('si falta solo la de %s, el mensaje nombra esa y no las otras', (_n, titulos, falta, estan) => {
    const e = rechazo([titulos, ['Uno', nif(46000002), '03/2026', 1000, 0, 0, 1000]]);
    expect(e).not.toBeNull();
    expect(e!.statusCode).toBe(400);
    expect(e!.message).toContain(falta);
    for (const otra of estan) expect(e!.message).not.toContain(otra);
  });

  it('con el mapeo a mano tambien: sin esas columnas en el mapeo, 400 que dice cuales faltan', () => {
    const filas = [['Col1', 'Col2', 'Col3', 'Col4'], [nif(46000003), 'Uno', 1000, 1000]];
    const e = rechazo(filas, { mapeo: { nif: 0, nombre: 1, bruto: 2, liquido: 3 }, filaCabecera: 1, ejercicio: 2026, mes: 1 });
    expect(e).not.toBeNull();
    expect(e!.statusCode).toBe(400);
    expect(e!.message).toMatch(/Faltan columnas en el mapeo/);
    expect(e!.message).toContain(SS_TRAB);
    expect(e!.message).toContain(IRPF);
    expect(e!.message).toContain(SS_EMP);
    expect((e!.details as { necesitaMapeo?: boolean }).necesitaMapeo).toBe(true);
  });

  it('las tres columnas presentes y a cero (sin retencion ni cotizacion) se leen sin error', () => {
    const l = leerNominasDeFilas([
      ['Trabajador', 'NIF', 'Mes', 'Total devengado', 'SS trabajador', 'IRPF', 'Líquido a percibir', 'SS empresa'],
      ['Uno', nif(46000004), '03/2026', 1000, 0, 0, 1000, 0],
    ]);
    expect(l.filas[0]).toMatchObject({ brutoDinerario: 1000, ssTrabajador: 0, irpf: 0, ssEmpresa: 0, liquido: 1000, errores: [] });
    expect(l.avisos.join(' ')).not.toMatch(/se toma 0/);
  });

  it('la plantilla (con todas las columnas) se sigue leyendo sin errores', () => {
    const titulos = TITULOS_PLANTILLA.map(([, t]) => t);
    const valores: Record<string, unknown> = { Trabajador: 'Uno', NIF: nif(46000005), Mes: '03/2026', 'Total devengado': 2000, 'SS trabajador': 127, IRPF: 300, 'Líquido a percibir': 1573, 'SS empresa': 600 };
    const l = leerNominasDeFilas([titulos, titulos.map((t) => valores[t] ?? '')]);
    expect(l.filas[0]).toMatchObject({ brutoDinerario: 2000, ssTrabajador: 127, irpf: 300, ssEmpresa: 600, liquido: 1573, errores: [] });
  });

  describe('filas ya revisadas (JSON)', () => {
    const base = { nif: nif(46000006), nombre: 'Uno', ejercicio: 2026, mes: 3, brutoDinerario: 1000, liquido: 1000 };

    it('una fila sin esas claves es un error de la fila que dice cuales faltan', () => {
      const [f] = filasDesdeJson([base]);
      const errores = f.errores.join(' ');
      expect(errores).toContain(SS_TRAB);
      expect(errores).toContain(IRPF);
      expect(errores).toContain(SS_EMP);
    });

    it('vacia o nula cuenta como ausente; solo se nombra la que falta', () => {
      const [f] = filasDesdeJson([{ ...base, ssTrabajador: 0, irpf: '', ssEmpresa: 0 }]);
      const errores = f.errores.join(' ');
      expect(errores).toContain(IRPF);
      expect(errores).not.toContain(SS_TRAB);
      expect(errores).not.toContain(SS_EMP);
      const [g] = filasDesdeJson([{ ...base, ssTrabajador: null, irpf: 0, ssEmpresa: 0 }]);
      expect(g.errores.join(' ')).toContain(SS_TRAB);
    });

    it('con las tres claves a cero la fila vale', () => {
      const [f] = filasDesdeJson([{ ...base, ssTrabajador: 0, irpf: 0, ssEmpresa: 0 }]);
      expect(f.errores).toEqual([]);
    });
  });
});
