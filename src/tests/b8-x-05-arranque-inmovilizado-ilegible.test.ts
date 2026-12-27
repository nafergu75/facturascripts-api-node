/**
 * B8-X-05 (resto de B7-E3-R2): en la hoja de inmovilizado de «Traer la contabilidad», un
 * coste, una amortización acumulada o un valor residual que no se entienden rechazan la
 * hoja. Antes la amortización o el residual entraban como 0 y el bien con el coste
 * ilegible desaparecía, sin aviso. La celda vacía (o un guion) sigue siendo 0. Sin base de datos.
 */
import { describe, it, expect } from '@jest/globals';
import { clasificarHoja } from '../services/arranque/clasificador';
import { extraerHoja, type Extraccion } from '../services/arranque/extractores';

const CAB = ['Descripción', 'Cuenta', 'Cuenta amortización', 'Fecha alta', 'Coste', 'Amort. acumulada', 'Valor residual', 'Coeficiente'];

function extraer(bienes: unknown[][]) {
  const filas = [['Fichas de inmovilizado'], CAB, ...bienes];
  const c = clasificarHoja({ fichero: 'inmovilizado.xlsx', hoja: 'Hoja1', filas, formato: 'xlsx' });
  return { tipo: c.tipo, r: extraerHoja(c.tipo, filas, { cabecera: c.cabecera, longitud: null, formato: 'xlsx' }) };
}

const TORNO = ['Torno CNC', '2130000000', '2813000000', '01/01/2024', '10.000,00', '3.000,00', '500,00', 10];

describe('inmovilizado con importes que no se entienden (B8-X-05)', () => {
  it('amortización acumulada en «1200.00» dentro de un fichero de coma: error de la hoja, no un bien con 0', () => {
    const { tipo, r } = extraer([TORNO, ['Mesas y sillas', '2160000000', '2816000000', '01/01/2025', '3.000,00', '1200.00', '', 10]]);
    expect(tipo).toBe('INMOVILIZADO');
    expect(r.extraccion).toBeNull();
    expect(r.error).not.toBeNull();
    expect(r.error!.necesitaMapeo).toBe(false);
    expect(r.error!.mensaje).toMatch(/^Hay 1 bien con un importe que no se entiende \(fila 4: /);
    expect(r.error!.mensaje).toMatch(/«1200\.00»/);
  });

  it('valor residual «abc» y coste «mil»: se cuentan los dos bienes', () => {
    const { r } = extraer([
      TORNO,
      ['Mesas y sillas', '2160000000', '2816000000', '01/01/2025', '3.000,00', '300,00', 'abc', 10],
      ['Furgoneta', '2180000000', '2818000000', '01/01/2025', 'mil', '', '', 16],
    ]);
    expect(r.extraccion).toBeNull();
    expect(r.error!.mensaje).toMatch(/^Hay 2 bienes con un importe que no se entiende \(el primero, fila 4: «abc» no es un importe\)/);
  });

  it('celda vacía o un guion: 0 sin error', () => {
    const { r } = extraer([TORNO, ['Mesas y sillas', '2160000000', '2816000000', '01/01/2025', '3.000,00', '', '-', 10]]);
    expect(r.error).toBeNull();
    const e = r.extraccion as Extract<Extraccion, { tipo: 'INMOVILIZADO' }>;
    expect(e.activos.map((a) => [a.descripcion, a.coste, a.amortAcumulada, a.valorResidual])).toEqual([
      ['Torno CNC', 10000, 3000, 500],
      ['Mesas y sillas', 3000, 0, 0],
    ]);
  });

  // B8-X-05-R1: solo cuenta como ilegible la fila que es un bien. Estas hojas entraban antes
  // del primer arreglo y la revisión vio que habían pasado a rechazarse enteras.
  const MESA = ['Mesas y sillas', '2160000000', '2816000000', '01/01/2025', '3.000,00', '300,00', '', 10];
  const leidos = (r: ReturnType<typeof extraer>['r']) =>
    (r.extraccion as Extract<Extraccion, { tipo: 'INMOVILIZADO' }>).activos.map((a) => [a.descripcion, a.coste, a.amortAcumulada, a.valorResidual]);

  it('una segunda cabecera con otros títulos no es un bien: se salta', () => {
    const { r } = extraer([TORNO, ['Elemento', 'Cuenta', 'Cta. amort.', 'Alta', 'Valor adquisición', 'A.A.', 'V.R.', '%'], MESA]);
    expect(r.error).toBeNull();
    expect(leidos(r)).toEqual([
      ['Torno CNC', 10000, 3000, 500],
      ['Mesas y sillas', 3000, 300, 0],
    ]);
  });

  it('un rótulo sin coste con una nota en otra columna de importe se salta', () => {
    const { r } = extraer([TORNO, ['Elementos de transporte', '', '', '', '', 'ver hoja 2', '', ''], MESA]);
    expect(r.error).toBeNull();
    expect(leidos(r).map((a) => a[0])).toEqual(['Torno CNC', 'Mesas y sillas']);
  });

  it('un bien con coste 0,00 y «n/a» en el residual se omite por su coste, como antes', () => {
    const { r } = extraer([TORNO, ['Baja 2025', '2160000000', '2816000000', '01/01/2020', '0,00', '', 'n/a', 10], MESA]);
    expect(r.error).toBeNull();
    expect(leidos(r).map((a) => a[0])).toEqual(['Torno CNC', 'Mesas y sillas']);
  });

  it('el coste con cifras que no se entiende sigue rechazando la hoja', () => {
    const { r } = extraer([TORNO, ['Mesas y sillas', '2160000000', '2816000000', '01/01/2025', '3000.00', '', '', 10]]);
    expect(r.extraccion).toBeNull();
    expect(r.error!.mensaje).toMatch(/^Hay 1 bien con un importe que no se entiende \(fila 4: /);
  });

  // B8-IMP-11-R1: el cero del formato «Contabilidad» de Excel sale en el CSV como « -   € ».
  it('un guion con el símbolo de moneda («- €») es 0, como el guion solo', () => {
    const { r } = extraer([TORNO, ['Mesas y sillas', '2160000000', '2816000000', '01/01/2025', '3.000,00', '- €', ' -   € ', 10]]);
    expect(r.error).toBeNull();
    expect(leidos(r)).toEqual([
      ['Torno CNC', 10000, 3000, 500],
      ['Mesas y sillas', 3000, 0, 0],
    ]);
  });
});
