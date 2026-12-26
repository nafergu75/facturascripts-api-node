// A2 (bloque 7): una sola mascara de IBAN para todos los listados.
import { enmascararIban, enmascararIbanEnTexto } from '../utils/iban';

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
