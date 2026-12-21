/**
 * CFG-20: jest.setup.ts tomaba cualquier DATABASE_URL del entorno. Con la de
 * produccion exportada en la terminal, los tests .db escribian (y algunos
 * borran) en ella. Ahora solo deja una base local, salvo
 * PERMITIR_BD_REMOTA_EN_TESTS=1.
 */
import { describe, it, expect } from '@jest/globals';
import { comprobarBdDePruebas } from './bd-de-pruebas';

describe('jest.setup: la base de los tests ha de ser local (CFG-20)', () => {
  it('una DATABASE_URL remota frena los tests con un error claro', () => {
    expect(() => comprobarBdDePruebas({ DATABASE_URL: 'mysql://u:c@gateway01.eu-central-1.prod.aws.tidbcloud.com:4000/conta' })).toThrow(
      /PERMITIR_BD_REMOTA_EN_TESTS/,
    );
    expect(() => comprobarBdDePruebas({ DATABASE_URL: 'no-es-una-url' })).toThrow(/local/);
  });

  it('una base local (la del CI es 127.0.0.1) sigue valiendo', () => {
    expect(() => comprobarBdDePruebas({ DATABASE_URL: 'mysql://root:pruebas@127.0.0.1:3306/conta_test?connection_limit=1' })).not.toThrow();
    expect(() => comprobarBdDePruebas({ DATABASE_URL: 'mysql://root@localhost:3397/conta_b4' })).not.toThrow();
  });

  it('con PERMITIR_BD_REMOTA_EN_TESTS=1 se acepta a proposito', () => {
    expect(() =>
      comprobarBdDePruebas({ DATABASE_URL: 'mysql://u:c@remota.ejemplo.com:3306/x', PERMITIR_BD_REMOTA_EN_TESTS: '1' }),
    ).not.toThrow();
  });

  it('el mensaje no ensena la URL (puede llevar la contrasena)', () => {
    let mensaje = '';
    try {
      comprobarBdDePruebas({ DATABASE_URL: 'mysql://u:clave-secreta@remota.ejemplo.com/x' });
    } catch (e) {
      mensaje = (e as Error).message;
    }
    expect(mensaje).toMatch(/local/);
    expect(mensaje).not.toContain('clave-secreta');
  });
});
