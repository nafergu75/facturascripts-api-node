/**
 * D43: la migracion del cifrado de trabajadores deja UNA fila en la auditoria por
 * cada empresa a la que le ha cambiado alguna ficha, solo con recuentos: ni ids de
 * trabajador, ni valores (en claro o cifrados). Con --simular no anota nada, y una
 * pasada que no cambia nada tampoco. Si la fila no se puede escribir, lo dice y
 * sale con 1 (los datos ya estan cifrados: no se deshace).
 *
 * Sin base de datos: un cliente de mentira.
 */
import { describe, it, expect } from '@jest/globals';
import { randomBytes } from 'crypto';
import type { PrismaClient } from '@prisma/client';
import { cifrarV1Con } from '../utils/cifradoClaves';
import { ACCION_MIGRACION_EMPLEADOS, ACTOR_MIGRACION_EMPLEADOS, main } from '../services/nominas/migrarCifradoEmpleados';

const CLAVE_HEX = randomBytes(32).toString('hex');
const CLAVE = Buffer.from(CLAVE_HEX, 'hex');
const LOCAL = { ENCRYPTION_KEY: CLAVE_HEX, DATABASE_URL: 'mysql://root@127.0.0.1:3306/conta_local' };

type Fila = { id: string; companyId: string; naf: string | null; nafEnc: string | null; discapacidad: number | null; discapacidadEnc: string | null };
const fila = (id: string, companyId: string, d: Partial<Fila>): Fila => ({ id, companyId, naf: null, nafEnc: null, discapacidad: null, discapacidadEnc: null, ...d });
const NAFS = ['280000000001', '280000000002', '080000000003', '460000000004'];
const EN_CLARO: Fila[] = [
  fila('trab-a1', 'emp-a', { naf: NAFS[0] }),
  fila('trab-a2', 'emp-a', { naf: NAFS[1], discapacidad: 2 }),
  fila('trab-b1', 'emp-b', { naf: NAFS[2] }),
  // emp-c: su unica fila no se puede cifrar (discapacidad fuera de 0..3): nada cambia en esa empresa.
  fila('trab-c1', 'emp-c', { discapacidad: 9 }),
];
/** Un trabajador ya cifrado con la clave buena, para que la clave se de por comprobada (D25). */
const TESTIGO = [{ id: 't1', companyId: 'emp-z', nafEnc: cifrarV1Con(CLAVE, NAFS[3], 'empleado:emp-z:naf'), discapacidadEnc: null }];

function montar(enClaro: Fila[], alAnotar: () => void = () => undefined) {
  const anotadas: Array<{ data: Record<string, unknown> }> = [];
  const crear = (): PrismaClient =>
    ({
      empleado: {
        findMany: async (a: { where: { OR: Array<Record<string, unknown>> } }) => ('nafEnc' in a.where.OR[0] ? TESTIGO : enClaro),
        updateMany: async () => ({ count: 1 }),
      },
      auditLog: {
        create: async (a: { data: Record<string, unknown> }) => {
          alAnotar();
          anotadas.push(a);
          return {};
        },
      },
      $disconnect: async () => undefined,
    }) as unknown as PrismaClient;
  return { crear, anotadas };
}

async function lanzar(args: string[], enClaro: Fila[] = EN_CLARO, alAnotar?: () => void) {
  const m = montar(enClaro, alAnotar);
  const salida: string[] = [];
  const codigo = await main(args, LOCAL, m.crear, (s) => void salida.push(s));
  return { codigo, salida: salida.join(''), anotadas: m.anotadas };
}

describe('D43: la migracion del cifrado de trabajadores queda en la auditoria', () => {
  it('la pasada real deja una fila por empresa con fichas cambiadas, con sus recuentos', async () => {
    const r = await lanzar([]);
    expect(r.codigo).toBe(1); // por el error de emp-c
    expect(r.anotadas.map((a) => a.data)).toEqual([
      {
        userId: ACTOR_MIGRACION_EMPLEADOS,
        companyId: 'emp-a',
        action: ACCION_MIGRACION_EMPLEADOS,
        resourceType: 'EMPLEADO',
        resourceId: null,
        meta: { revisados: 2, registrosCambiados: 2, nafCifrados: 2, discapacidadesCifradas: 1, errores: 0 },
      },
      {
        userId: ACTOR_MIGRACION_EMPLEADOS,
        companyId: 'emp-b',
        action: ACCION_MIGRACION_EMPLEADOS,
        resourceType: 'EMPLEADO',
        resourceId: null,
        meta: { revisados: 1, registrosCambiados: 1, nafCifrados: 1, discapacidadesCifradas: 0, errores: 0 },
      },
    ]);
    expect(ACTOR_MIGRACION_EMPLEADOS).toBe('script:migrar-cifrado-empleados');
    expect(ACCION_MIGRACION_EMPLEADOS).toBe('MIGRAR_CIFRADO_EMPLEADOS');
    expect(r.salida).toContain('Anotado en la auditoria: 2 empresas.');
  });

  it('las filas solo llevan recuentos: ni ids de trabajador, ni valores en claro o cifrados', async () => {
    const r = await lanzar([]);
    const todo = JSON.stringify(r.anotadas);
    for (const n of NAFS) expect(todo).not.toContain(n);
    expect(todo).not.toMatch(/trab-|v1:/);
  });

  it('con --simular no se anota nada', async () => {
    const r = await lanzar(['--simular']);
    expect(r.anotadas).toEqual([]);
    expect(r.salida).not.toContain('Anotado en la auditoria');
  });

  it('una pasada que no cambia ninguna ficha no anota nada', async () => {
    const r = await lanzar([], []);
    expect(r.codigo).toBe(0);
    expect(r.anotadas).toEqual([]);
    expect(r.salida).not.toContain('Anotado en la auditoria');
  });

  it('si la fila de auditoria no se puede escribir, lo dice y sale con 1, sin el detalle del error', async () => {
    const r = await lanzar([], [EN_CLARO[0]], () => {
      throw new Error('mysql://usuario:secreto@host/base caida');
    });
    expect(r.codigo).toBe(1);
    expect(r.salida).toContain('MIGRACION aplicada.');
    expect(r.salida).toMatch(/No se ha podido anotar la migracion en la auditoria/);
    expect(r.salida).not.toMatch(/secreto|mysql:/);
  });
});
