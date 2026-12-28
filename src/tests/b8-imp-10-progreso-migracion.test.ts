/**
 * B8-IMP-10 (E5-H9, la parte del progreso): la migracion del cifrado de
 * trabajadores no escribia nada hasta el resumen final; un proceso matado a
 * mitad no dejaba nada en pantalla. Ahora migrarCifradoEmpleados acepta un
 * `alAvanzar` y el script escribe «… N de M» cada 500 filas: solo recuentos.
 *
 * Sin base de datos: un cliente de mentira con 1.200 filas en claro.
 */
jest.mock('../services/rotacionClave.service', () => ({ contextoEmpleadoRotacion: (c: string, campo: string) => `empleado:${c}:${campo}` }));

import { describe, it, expect } from '@jest/globals';
import { randomBytes } from 'crypto';
import type { PrismaClient } from '@prisma/client';
import { cifrarV0Con } from '../utils/cifradoClaves';
import { main, migrarCifradoEmpleados } from '../services/nominas/migrarCifradoEmpleados';

const CLAVE_HEX = randomBytes(32).toString('hex');
const CLAVE = Buffer.from(CLAVE_HEX, 'hex');
const ENTORNO = { ENCRYPTION_KEY: CLAVE_HEX, DATABASE_URL: 'mysql://usuario@bd.ejemplo.invalid/mi_base' };

const filas = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ id: `e${String(i).padStart(5, '0')}`, companyId: 'emp-a', naf: `28${String(i).padStart(10, '0')}`, nafEnc: null, discapacidad: null, discapacidadEnc: null }));

/** `alEscribir` se llama en cada updateMany, con las que van: para ver que el progreso sale durante la pasada. */
function cliente(n: number, alEscribir: (van: number) => void = () => undefined): () => PrismaClient {
  let van = 0;
  return () =>
    ({
      empleado: {
        // La primera lectura de main busca valores ya cifrados (no hay); la de la migracion, las filas en claro.
        findMany: async (a: { where: { OR: Array<Record<string, unknown>> } }) => ('nafEnc' in a.where.OR[0] ? [] : filas(n)),
        updateMany: async () => {
          van += 1;
          alEscribir(van);
          return { count: 1 };
        },
      },
      // D25: sin trabajadores cifrados, la clave se comprueba contra otro dato cifrado (aqui, la clave de FacturaScripts).
      company: { findMany: async () => [{ id: 'emp-a', fsApiKeyEnc: cifrarV0Con(CLAVE, 'testigo') }] },
      verifactuCertificado: { findMany: async () => [] },
      // D43: la pasada real anota una fila de auditoria por empresa.
      auditLog: { create: async () => ({}) },
      $disconnect: async () => undefined,
    }) as unknown as PrismaClient;
}

describe('B8-IMP-10: progreso de la migracion de empleados', () => {
  it('alAvanzar recibe (hechas, total) cada 500 filas', async () => {
    const pasos: Array<[number, number]> = [];
    const r = await migrarCifradoEmpleados(cliente(1200)(), { simular: true, clave: CLAVE, alAvanzar: (hechas, total) => void pasos.push([hechas, total]) });
    expect(pasos).toEqual([
      [500, 1200],
      [1000, 1200],
    ]);
    expect(r.revisados).toBe(1200);
  });

  it('el script escribe «… N de M» durante la pasada, antes del resumen, y solo recuentos', async () => {
    const salida: string[] = [];
    const escritasAlAvisar: number[] = [];
    let escritas = 0;
    // D25: la base de ENTORNO no es local, asi que se confirma con --base.
    const codigo = await main(['--base=mi_base'], ENTORNO, cliente(1200, (van) => (escritas = van)), (s) => {
      if (s.includes(' de 1200')) escritasAlAvisar.push(escritas);
      salida.push(s);
    });
    expect(codigo).toBe(0);
    expect(salida).toEqual([
      'Base de datos: «mi_base» en bd.ejemplo.invalid.\n',
      '  … 500 de 1200\n',
      '  … 1000 de 1200\n',
      'MIGRACION aplicada.\n  Trabajadores con datos en claro: 1200.\n  Trabajadores cambiados: 1200 (NAF cifrados 1200; discapacidades cifradas 0).\n' +
        '  Empresa emp-a: con datos en claro 1200; cambiados 1200 (NAF cifrados 1200; discapacidades cifradas 0); errores 0.\n',
      // D43
      '  Anotado en la auditoria: 1 empresa.\n',
    ]);
    // Sale mientras se escribe, no al final: en cada aviso van justo esas filas.
    expect(escritasAlAvisar).toEqual([500, 1000]);
  });

  it('con menos de 500 filas no hay lineas de progreso (la salida de siempre)', async () => {
    const salida: string[] = [];
    await main(['--simular', '--base=mi_base'], ENTORNO, cliente(499), (s) => void salida.push(s));
    expect(salida.join('')).not.toContain('…');
    expect(salida).toHaveLength(2);
  });
});
