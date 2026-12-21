/**
 * Guarda de jest.setup.ts (CFG-20): los tests .db escriben en la base y algunos
 * la vacian. Solo corren contra una base de esta maquina (la del CI es
 * 127.0.0.1); una remota hay que pedirla a proposito con
 * PERMITIR_BD_REMOTA_EN_TESTS=1.
 */
import { esBaseDeDatosLocal } from '../utils/seed-demo';

export function comprobarBdDePruebas(env: Partial<Record<'DATABASE_URL' | 'PERMITIR_BD_REMOTA_EN_TESTS', string>>): void {
  if (env.PERMITIR_BD_REMOTA_EN_TESTS === '1') return;
  if (!esBaseDeDatosLocal(env.DATABASE_URL)) {
    // Sin la URL en el mensaje: puede llevar la contrasena.
    throw new Error(
      'Los tests solo usan una base local (localhost o 127.0.0.1): revisa DATABASE_URL. ' +
        'Para una remota a proposito, PERMITIR_BD_REMOTA_EN_TESTS=1.',
    );
  }
}
