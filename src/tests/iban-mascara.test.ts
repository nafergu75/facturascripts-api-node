// A2 (bloque 7): una sola mascara de IBAN para todos los listados.
import { enmascararIban, enmascararIbanEnTexto, esIbanTapado, taparIbanes } from '../utils/iban';

describe('enmascararIban', () => {
  it('deja el pais y las cuatro ultimas cifras', () => {
    expect(enmascararIban('ES9121000418450200051332')).toBe('ES** **** **** 1332');
    expect(enmascararIban('es91 2100 0418 4502 0005 1332')).toBe('ES** **** **** 1332');
  });
  it('una cuenta que no es un IBAN (EE. UU., Hong Kong) solo enseña las cuatro ultimas', () => {
    expect(enmascararIban('123456789012')).toBe('**** 9012');
  });
  it('vacio o muy corto: no enseña nada util', () => {
    expect(enmascararIban('')).toBe('');
    expect(enmascararIban(null)).toBe('');
    expect(enmascararIban('1234')).toBe('****');
  });
  it('no vuelve a tapar lo ya tapado', () => {
    expect(enmascararIban('ES** **** **** 1332')).toBe('ES** **** **** 1332');
  });
  it('nunca devuelve mas de cuatro cifras seguidas del original', () => {
    const iban = 'ES9121000418450200051332';
    const tapado = enmascararIban(iban);
    for (let i = 0; i + 5 <= iban.length; i++) expect(tapado).not.toContain(iban.slice(i, i + 5));
  });
});

describe('enmascararIbanEnTexto', () => {
  it('tapa los IBAN que aparecen dentro de una frase', () => {
    expect(enmascararIbanEnTexto('Cuenta bancaria ES9121000418450200051332 creada')).toBe('Cuenta bancaria ES** **** **** 1332 creada');
  });
  it('deja el texto sin IBAN como esta', () => {
    expect(enmascararIbanEnTexto('Nombre fiscal cambiado')).toBe('Nombre fiscal cambiado');
    expect(enmascararIbanEnTexto(null)).toBeNull();
  });
});

// D20: en las pantallas de los modelos el IBAN se enseña tapado, y uno tapado no se graba.
describe('esIbanTapado', () => {
  it('reconoce la máscara y no confunde un IBAN entero', () => {
    expect(esIbanTapado('ES** **** **** 1332')).toBe(true);
    expect(esIbanTapado('**** 9012')).toBe(true);
    expect(esIbanTapado('ES9121000418450200051332')).toBe(false);
    expect(esIbanTapado('')).toBe(false);
    expect(esIbanTapado(null)).toBe(false);
    expect(esIbanTapado(123)).toBe(false);
  });
});

describe('taparIbanes', () => {
  const IBAN = 'ES9121000418450200051332';
  it('tapa el IBAN allí donde esté: como valor, con espacios y dentro de una línea de ancho fijo (sin cambiar su longitud)', () => {
    const linea = `<T200DID00>${' '.repeat(10)}${IBAN.padEnd(34, ' ')}FIN`;
    const entrada = {
      casillas: { config_iban: IBAN, '28': 10 },
      entrada: { iban: 'ES91 2100 0418 4502 0005 1332' },
      paginas: [{ codigo: 'DID00', linea, campos: [{ id: 'iban', valor: IBAN, crudo: IBAN.padEnd(34, ' ') }] }],
      fecha: new Date('2026-01-01T00:00:00Z'),
      nulo: null,
    };
    const copia = JSON.parse(JSON.stringify(entrada));

    const r = taparIbanes(entrada, [' es91 2100 0418 4502 0005 1332 ']);

    expect(r.casillas).toEqual({ config_iban: 'ES** **** **** 1332', '28': 10 });
    expect(r.entrada.iban).toBe('ES** **** **** 1332');
    expect(r.paginas[0].campos[0].valor).toBe('ES** **** **** 1332');
    expect(r.paginas[0].linea).toHaveLength(linea.length);
    expect(r.paginas[0].linea).toContain('ES******************1332');
    expect(r.paginas[0].linea.endsWith('FIN')).toBe(true);
    expect(r.paginas[0].campos[0].crudo).toHaveLength(34);
    expect(JSON.stringify(r).replace(/\s/g, '')).not.toContain(IBAN);
    expect(r.fecha).toBe(entrada.fecha);
    // No toca el original: de él salen el fichero y lo que se guarda.
    expect(JSON.parse(JSON.stringify(entrada))).toEqual(copia);
  });
  it('sin IBAN que tapar (vacío, nulo o ya tapado) devuelve lo mismo', () => {
    const v = { a: 'ES** **** **** 1332', b: [1, 'x'] };
    expect(taparIbanes(v, [null, undefined, '', 'ES** **** **** 1332'])).toEqual(v);
  });
});
