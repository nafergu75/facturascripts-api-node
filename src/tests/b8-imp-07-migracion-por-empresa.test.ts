/**
 * B8-IMP-07 (E5-H5): el resumen de la migracion del cifrado de trabajadores solo
 * daba totales. Ahora el resultado lleva `porEmpresa` y el resumen añade una
 * linea por empresa con su id (sin nombre ni valores), despues de las tres
 * primeras lineas, que no cambian.
 *
 * Sin base de datos: un cliente de mentira que devuelve las filas y acepta las
 * escrituras. Las pruebas con base (b7-e5-migrar-cifrado-empleados.db.test.ts)
 * comparan la salida entera, con las lineas por empresa.
 */
jest.mock('../services/rotacionClave.service', () => ({ contextoEmpleadoRotacion: (c: string, campo: string) => `empleado:${c}:${campo}` }));

import { describe, it, expect } from '@jest/globals';
import { randomBytes } from 'crypto';
import type { PrismaClient } from '@prisma/client';
import { cifrarV1Con } from '../utils/cifradoClaves';
import { migrarCifradoEmpleados, resumenMigracionEmpleados } from '../services/nominas/migrarCifradoEmpleados';

const CLAVE = randomBytes(32);
type Fila = { id: string; companyId: string; naf: string | null; nafEnc: string | null; discapacidad: number | null; discapacidadEnc: string | null };
const fila = (id: string, companyId: string, d: Partial<Fila>): Fila => ({ id, companyId, naf: null, nafEnc: null, discapacidad: null, discapacidadEnc: null, ...d });

function cliente(filas: Fila[]): { prisma: PrismaClient; escritas: string[] } {
  const escritas: string[] = [];
  const prisma = {
    empleado: {
      findMany: async () => filas,
      updateMany: async (a: { where: { id: string } }) => {
        escritas.push(a.where.id);
        return { count: 1 };
      },
    },
  } as unknown as PrismaClient;
  return { prisma, escritas };
}

const FILAS: Fila[] = [
  fila('a1', 'emp-a', { naf: '280000000001', discapacidad: 2 }),
  fila('a2', 'emp-a', { discapacidad: 0 }),
  fila('a3', 'emp-a', { naf: '280000000003', discapacidad: 9 }), // NAF si; discapacidad, error
  fila('b1', 'emp-b', { naf: '280000000004' }),
  fila('b2', 'emp-b', { naf: '280000000005', nafEnc: cifrarV1Con(randomBytes(32), 'x', 'empleado:emp-b:naf') }), // cifrado ilegible: error
];

describe('B8-IMP-07: el resultado y el resumen de la migracion, por empresa', () => {
  it('porEmpresa lleva los recuentos de cada empresa y suman los totales', async () => {
    const { prisma, escritas } = cliente(FILAS);
    const r = await migrarCifradoEmpleados(prisma, { simular: false, clave: CLAVE });
    expect(r.porEmpresa).toEqual({
      'emp-a': { revisados: 3, registrosCambiados: 3, nafCifrados: 2, discapacidadesCifradas: 2, errores: 1 },
      'emp-b': { revisados: 2, registrosCambiados: 1, nafCifrados: 1, discapacidadesCifradas: 0, errores: 1 },
    });
    expect([r.revisados, r.registrosCambiados, r.nafCifrados, r.discapacidadesCifradas, r.errores.length]).toEqual([5, 4, 3, 2, 2]);
    expect(escritas).toEqual(['a1', 'a2', 'a3', 'b1']);
  });

  it('el resumen: las tres primeras lineas de siempre, una linea por empresa (por id) y despues los errores', async () => {
    const r = await migrarCifradoEmpleados(cliente(FILAS).prisma, { simular: false, clave: CLAVE });
    expect(resumenMigracionEmpleados(r).split('\n')).toEqual([
      'MIGRACION con errores: revisa las lineas ERROR y vuelve a lanzarla.',
      '  Trabajadores con datos en claro: 5.',
      '  Trabajadores cambiados: 4 (NAF cifrados 3; discapacidades cifradas 2).',
      '  Empresa emp-a: con datos en claro 3; cambiados 3 (NAF cifrados 2; discapacidades cifradas 2); errores 1.',
      '  Empresa emp-b: con datos en claro 2; cambiados 1 (NAF cifrados 1; discapacidades cifradas 0); errores 1.',
      '  ERROR Empleado a3: discapacidad fuera de 0..3: se deja como esta.',
      '  ERROR Empleado b2: el NAF cifrado que ya hay no se puede leer con esta clave: se deja como esta.',
      '',
    ]);
  });

  it('al simular dice «cambiarian» tambien en las lineas por empresa, y no escribe', async () => {
    const { prisma, escritas } = cliente(FILAS);
    const texto = resumenMigracionEmpleados(await migrarCifradoEmpleados(prisma, { simular: true, clave: CLAVE }));
    expect(texto).toContain('  Empresa emp-a: con datos en claro 3; cambiarian 3 (NAF cifrados 2; discapacidades cifradas 2); errores 1.\n');
    expect(escritas).toEqual([]);
    // Ni nombres ni valores: solo ids y recuentos.
    for (const f of FILAS) if (f.naf) expect(texto).not.toContain(f.naf);
  });

  it('sin nada en claro no hay lineas por empresa: el resumen de siempre', async () => {
    const r = await migrarCifradoEmpleados(cliente([]).prisma, { simular: false, clave: CLAVE });
    expect(r.porEmpresa).toEqual({});
    expect(resumenMigracionEmpleados(r)).toBe('MIGRACION aplicada.\n  Trabajadores con datos en claro: 0.\n  Trabajadores cambiados: 0 (NAF cifrados 0; discapacidades cifradas 0).\n');
  });
});
