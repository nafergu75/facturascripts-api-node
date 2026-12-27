/**
 * B8-ABD-06 (lo que quedo): el aviso de «la subcuenta de esta cuenta no es de bancos» nombraba
 * una cuenta sin nombre de banco con su IBAN completo. Va en la respuesta de cobros, pagos,
 * conciliacion y nominas: ahora la nombra «Banco …1234», como la subcuenta en el plan.
 * Con nombre de banco el mensaje no cambia.
 */
import { describe, it, expect } from '@jest/globals';
import { exigirSubcuentaDeBanco } from '../services/subcuentaBanco.service';
import type { HttpError } from '../utils/http-errors';

const IBAN = 'ES7620770024003102575766';

function aviso(cuenta: Parameters<typeof exigirSubcuentaDeBanco>[0]): HttpError {
  try {
    exigirSubcuentaDeBanco(cuenta, 'apuntar el cobro');
  } catch (e) {
    return e as HttpError;
  }
  throw new Error('No ha avisado');
}

describe('B8-ABD-06-R1: el aviso de subcuenta que no es de bancos no lleva el IBAN completo', () => {
  it.each([[null], [undefined], [''], ['   ']])('sin nombre de banco (%p): «Banco …5766»', (bancoNombre) => {
    const e = aviso({ id: 'c1', iban: IBAN, bancoNombre, subcuentaCodigo: '0001' });
    expect(e.statusCode).toBe(400);
    expect(e.message).not.toContain(IBAN);
    expect(e.message).toMatch(/^La cuenta bancaria Banco …5766 tiene como subcuenta «0001», que no es de bancos\..*vuelve a apuntar el cobro\.$/);
    expect(e.details).toMatchObject({ codigo: 'SUBCUENTA_BANCO_NO_VALIDA', cuentaBancariaId: 'c1', subcuenta: '0001' });
  });

  it('con nombre de banco, el de siempre', () => {
    const e = aviso({ id: 'c1', iban: IBAN, bancoNombre: 'BBVA', subcuentaCodigo: '0001' });
    expect(e.message).toMatch(/^La cuenta bancaria BBVA tiene como subcuenta «0001», que no es de bancos\./);
    expect(e.message).not.toContain(IBAN);
  });

  it('con una 572 de bancos no avisa', () => {
    expect(() => exigirSubcuentaDeBanco({ id: 'c1', iban: IBAN, bancoNombre: null, subcuentaCodigo: '57200001' }, 'apuntar el cobro')).not.toThrow();
  });
});
