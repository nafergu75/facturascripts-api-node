/**
 * T-05: qué categorías de tesorería se reconocen como de nóminas por su nombre (D23).
 * La principal de la plantilla, «RRHH / Retribuciones», se puede asignar directamente a un movimiento.
 */
import { describe, expect, it } from '@jest/globals';
import { esCategoriaDeNominas } from '../services/movimientosNomina';

describe('esCategoriaDeNominas', () => {
  it.each([
    ['Nóminas', true],
    ['Sueldos y salarios', true],
    ['RRHH / Retribuciones', true],
    ['Seguridad Social', false],
    ['Proveedores', false],
  ])('«%s» -> %s', (nombre, es) => expect(esCategoriaDeNominas(nombre)).toBe(es));
});
