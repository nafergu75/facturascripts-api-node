/**
 * D25: dos comprobaciones mas antes de cifrar los datos de los trabajadores.
 *
 *  1. Si la base NO es local, el script exige `--base=<nombre>` igual al nombre
 *     real de la base (el que sale en la primera linea). Sin el, o mal escrito,
 *     sale con 2 SIN abrir la base. Tambien con --simular.
 *  2. La clave se comprueba contra algun dato ya cifrado: de trabajadores o, si no
 *     hay ninguno, de otra tabla cifrada con la misma clave (la clave de
 *     FacturaScripts de la empresa o el certificado). Si hay alguno y la clave no
 *     abre ninguno, sale con 2 sin tocar nada. Si no hay NINGUN dato cifrado, la
 *     pasada real se niega (no hay con que comprobarla); --simular sigue pasando.
 *
 * Sin base de datos: un cliente de mentira.
 */
import { describe, it, expect } from '@jest/globals';
import { randomBytes } from 'crypto';
import type { PrismaClient } from '@prisma/client';
import { cifrarV0Con, cifrarV1Con } from '../utils/cifradoClaves';
import { main, nombreBaseDeDatos } from '../services/nominas/migrarCifradoEmpleados';

const CLAVE_HEX = randomBytes(32).toString('hex');
const CLAVE = Buffer.from(CLAVE_HEX, 'hex');
const OTRA_CLAVE = randomBytes(32);
const REMOTA = { ENCRYPTION_KEY: CLAVE_HEX, DATABASE_URL: 'mysql://usuario@bd.ejemplo.invalid/mi_base' };
const LOCAL = { ENCRYPTION_KEY: CLAVE_HEX, DATABASE_URL: 'mysql://root@127.0.0.1:3306/conta_local' };

const EN_CLARO = [{ id: 'e1', companyId: 'emp-a', naf: '280000000001', nafEnc: null, discapacidad: null, discapacidadEnc: null }];
/** Un trabajador ya cifrado con la clave buena: con el, la clave se da por comprobada. */
const TESTIGO = [{ id: 't1', companyId: 'emp-a', nafEnc: cifrarV1Con(CLAVE, '280000000009', 'empleado:emp-a:naf'), discapacidadEnc: null }];

interface Datos {
  cifrados?: unknown[];
  empresas?: Array<{ id: string; fsApiKeyEnc: string }>;
  certificados?: Array<{ id: string; companyId: string; pfxEnc: string; passEnc: string }>;
}

function montar(d: Datos = {}) {
  let abiertos = 0;
  let escritas = 0;
  const crear = (): PrismaClient => {
    abiertos += 1;
    return {
      empleado: {
        // main busca primero los valores ya cifrados; la migracion, las filas en claro.
        findMany: async (a: { where: { OR: Array<Record<string, unknown>> } }) => ('nafEnc' in a.where.OR[0] ? (d.cifrados ?? []) : EN_CLARO),
        updateMany: async () => {
          escritas += 1;
          return { count: 1 };
        },
      },
      company: { findMany: async () => d.empresas ?? [] },
      verifactuCertificado: { findMany: async () => d.certificados ?? [] },
      auditLog: { create: async () => ({}) },
      $disconnect: async () => undefined,
    } as unknown as PrismaClient;
  };
  return { crear, abiertos: () => abiertos, escritas: () => escritas };
}

async function lanzar(args: string[], env: NodeJS.ProcessEnv, d: Datos = {}) {
  const m = montar(d);
  const salida: string[] = [];
  const codigo = await main(args, env, m.crear, (s) => void salida.push(s));
  return { codigo, salida: salida.join(''), abiertos: m.abiertos(), escritas: m.escritas() };
}

describe('D25: confirmar el nombre de la base cuando no es local', () => {
  it('nombreBaseDeDatos saca el nombre de DATABASE_URL (o null si no se puede leer)', () => {
    expect(nombreBaseDeDatos(REMOTA.DATABASE_URL)).toBe('mi_base');
    expect(nombreBaseDeDatos('mysql://u:c@host:3307/otra?ssl=1')).toBe('otra');
    for (const mala of [undefined, '', 'esto no es una url', 'mysql://u:c@/']) expect(nombreBaseDeDatos(mala)).toBeNull();
  });

  it.each([[['--simular']], [[]]])('base no local sin --base (%j): sale con 2, dice como confirmarla y NO abre la base', async (args) => {
    const r = await lanzar(args, REMOTA, { cifrados: TESTIGO });
    expect(r.codigo).toBe(2);
    expect(r.salida.startsWith('Base de datos: «mi_base» en bd.ejemplo.invalid.\n')).toBe(true);
    expect(r.salida).toContain('--base=');
    expect(r.salida).toContain('No se ha tocado nada.');
    expect(r.salida).not.toMatch(/SIMULACION|MIGRACION/);
    expect([r.abiertos, r.escritas]).toEqual([0, 0]);
  });

  it('con el nombre mal escrito tampoco: 2 sin abrir la base', async () => {
    for (const mal of ['--base=otra', '--base=MI_BASE', '--base=mi_base ']) {
      const r = await lanzar([mal], REMOTA, { cifrados: TESTIGO });
      expect(r.codigo).toBe(2);
      expect(r.salida).toContain('No se ha tocado nada.');
      expect([r.abiertos, r.escritas]).toEqual([0, 0]);
    }
  });

  it('con --base igual al nombre de la base, sigue (simulando y de verdad)', async () => {
    const simulada = await lanzar(['--simular', '--base=mi_base'], REMOTA, { cifrados: TESTIGO });
    expect([simulada.codigo, simulada.escritas]).toEqual([0, 0]);
    expect(simulada.salida).toContain('SIMULACION');
    const real = await lanzar(['--base=mi_base'], REMOTA, { cifrados: TESTIGO });
    expect([real.codigo, real.escritas]).toEqual([0, 1]);
    expect(real.salida).toContain('MIGRACION aplicada.');
  });

  it('una base local no pide --base; si se da, tiene que coincidir igualmente', async () => {
    const r = await lanzar([], LOCAL, { cifrados: TESTIGO });
    expect([r.codigo, r.escritas]).toEqual([0, 1]);
    expect((await lanzar(['--base=conta_local'], LOCAL, { cifrados: TESTIGO })).codigo).toBe(0);
    const mal = await lanzar(['--base=otra'], LOCAL, { cifrados: TESTIGO });
    expect([mal.codigo, mal.abiertos]).toEqual([2, 0]);
  });

  it('un argumento que no es --simular ni --base=<nombre> sigue dando 2 sin abrir la base', async () => {
    for (const args of [['--base'], ['--base='], ['--forzar'], ['--base=a', '--base=a']]) {
      const r = await lanzar(args, LOCAL, { cifrados: TESTIGO });
      expect([r.codigo, r.abiertos]).toEqual([2, 0]);
    }
  });
});

describe('D25: la clave se comprueba contra otro dato cifrado cuando no hay trabajadores cifrados', () => {
  const fsCon = (clave: Buffer) => [{ id: 'emp-a', fsApiKeyEnc: cifrarV0Con(clave, 'clave-de-facturascripts') }];
  const certCon = (clave: Buffer) => [
    { id: 'c1', companyId: 'emp-a', pfxEnc: cifrarV1Con(clave, 'pfx', 'verifactu:emp-a:pfx'), passEnc: cifrarV1Con(clave, 'pass', 'verifactu:emp-a:pass') },
  ];

  it.each([[['--simular']], [[]]])('la clave de FacturaScripts cifrada con OTRA clave (%j): 2 y no se toca nada', async (args) => {
    const r = await lanzar(args, LOCAL, { empresas: fsCon(OTRA_CLAVE) });
    expect(r.codigo).toBe(2);
    expect(r.salida).toMatch(/la clave no es la de la aplicacion/);
    expect(r.salida).toContain('No se ha tocado nada.');
    expect(r.salida).not.toMatch(/SIMULACION|MIGRACION/);
    expect(r.escritas).toBe(0);
  });

  it('lo mismo con un certificado cifrado con otra clave', async () => {
    const r = await lanzar([], LOCAL, { certificados: certCon(OTRA_CLAVE) });
    expect([r.codigo, r.escritas]).toEqual([2, 0]);
    expect(r.salida).toMatch(/la clave no es la de la aplicacion/);
  });

  it('con la clave buena (FacturaScripts o certificado) sigue y cifra', async () => {
    for (const d of [{ empresas: fsCon(CLAVE) }, { certificados: certCon(CLAVE) }, { empresas: [{ id: 'vacia', fsApiKeyEnc: '' }, ...fsCon(CLAVE)] }]) {
      const r = await lanzar([], LOCAL, d);
      expect([r.codigo, r.escritas]).toEqual([0, 1]);
      expect(r.salida).toContain('MIGRACION aplicada.');
    }
  });

  it('basta uno que se abra: un dato de otra tabla estropeado no bloquea', async () => {
    const r = await lanzar([], LOCAL, { empresas: [...fsCon(OTRA_CLAVE), { id: 'emp-b', fsApiKeyEnc: cifrarV0Con(CLAVE, 'x') }] });
    expect([r.codigo, r.escritas]).toEqual([0, 1]);
  });

  it('sin NINGUN dato cifrado: la pasada real se niega y no escribe; --simular pasa y avisa', async () => {
    // Una empresa sin FacturaScripts (cadena vacia) no cuenta como dato cifrado.
    const nada = { empresas: [{ id: 'emp-a', fsApiKeyEnc: '' }] };
    const real = await lanzar([], LOCAL, nada);
    expect([real.codigo, real.escritas]).toEqual([2, 0]);
    expect(real.salida).toMatch(/no hay ningun dato cifrado/i);
    expect(real.salida).toContain('No se ha tocado nada.');
    expect(real.salida).not.toMatch(/MIGRACION/);
    const simulada = await lanzar(['--simular'], LOCAL, nada);
    expect([simulada.codigo, simulada.escritas]).toEqual([0, 0]);
    expect(simulada.salida).toContain('SIMULACION');
    expect(simulada.salida).toMatch(/no se ha podido comprobar la clave/i);
  });

  it('ni la clave ni lo cifrado salen por pantalla', async () => {
    const empresas = fsCon(OTRA_CLAVE);
    const r = await lanzar([], LOCAL, { empresas });
    expect(r.salida).not.toContain(CLAVE_HEX);
    expect(r.salida).not.toContain(empresas[0].fsApiKeyEnc);
  });
});
