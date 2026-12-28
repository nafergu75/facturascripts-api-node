/**
 * B8-X-04 (E5-H8, segunda mitad): en la migracion del cifrado de trabajadores, un
 * NAF en claro tan largo que cifrado no cabe en la columna (255) hacia fallar la
 * escritura con un motivo generico («no se pudo guardar (…)») en cada pasada, y
 * la discapacidad de esa fila tampoco se cifraba. Ahora se detecta antes de
 * escribir: motivo claro, el NAF se queda en claro y la discapacidad se cifra.
 *
 * Necesita MySQL. Crea su empresa (sufijo al azar) y la borra al acabar. NIF y
 * NAF inventados. La clave es la de las pruebas (ENCRYPTION_KEY del proceso).
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { randomBytes } from 'crypto';
import { PrismaClient } from '@prisma/client';
import { prisma } from '../config/database';
import { controlNaf, letraNif } from '../utils/nif';
import { cifrarV1Con, descifrarV1Con } from '../utils/cifradoClaves';
import { main as mainMigracion } from '../services/nominas/migrarCifradoEmpleados';
import { borrarEmpresas } from './b7-c1-limpieza';

function hostDeLaBd(): string {
  try {
    return new URL(process.env.DATABASE_URL ?? '').hostname;
  } catch {
    return '';
  }
}
const BD_DE_PRUEBAS = process.env.CI === 'true' || ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(hostDeLaBd());
const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

const E = `b8x04-${Date.now()}${randomBytes(3).toString('hex')}`;
const CLAVE = Buffer.from(process.env.ENCRYPTION_KEY ?? '', 'hex');
const ENTORNO = { ENCRYPTION_KEY: process.env.ENCRYPTION_KEY, DATABASE_URL: process.env.DATABASE_URL };
const nif = (n: number) => `${String(n).padStart(8, '0')}${letraNif(n)}`;
const naf = (num: number) => `28${String(num).padStart(8, '0')}${controlNaf(28, num)}`;
const ctx = (campo: 'naf' | 'discapacidad') => `empleado:${E}:${campo}`;
const crudo = (id: string) => prisma.empleado.findUniqueOrThrow({ where: { id } });
const MOTIVO = 'NAF demasiado largo para cifrarlo: corrige el dato';

async function migrar(args: string[]) {
  const s: string[] = [];
  const codigo = await mainMigracion(args, ENTORNO, () => new PrismaClient(), (x) => void s.push(x), { companyIds: [E] });
  return { codigo, salida: s.join('') };
}

describeBd('B8-X-04: un NAF en claro que no cabe cifrado sale con su motivo y no arrastra la discapacidad', () => {
  const LARGO = '9'.repeat(120);
  /** El mas largo que si cabe: 97 caracteres dan justo 255 cifrados. */
  const JUSTO = '8'.repeat(97);
  let largo = '';
  let justo = '';

  beforeAll(async () => {
    expect(CLAVE.length).toBe(32);
    await prisma.company.create({ data: { id: E, name: 'B8 X 04', fsBaseUrl: '', fsApiKeyEnc: '', isActive: true } });
    await prisma.empleado.create({ data: { companyId: E, nif: nif(86000000), nombre: 'Testigo', nafEnc: cifrarV1Con(CLAVE, naf(56000000), ctx('naf')) } });
    largo = (await prisma.empleado.create({ data: { companyId: E, nif: nif(86000001), nombre: 'Largo', naf: LARGO, discapacidad: 2 } })).id;
    justo = (await prisma.empleado.create({ data: { companyId: E, nif: nif(86000002), nombre: 'Justo', naf: JUSTO } })).id;
  }, 120000);

  afterAll(async () => {
    // D43: la pasada real deja una fila de auditoria de la empresa.
    await prisma.auditLog.deleteMany({ where: { companyId: E } });
    await borrarEmpresas([E]);
  }, 120000);

  it('--simular ya lo avisa con el motivo claro (y no escribe)', async () => {
    const r = await migrar(['--simular']);
    expect(r.codigo).toBe(1);
    expect(r.salida).toContain(`ERROR Empleado ${largo}: ${MOTIVO}.`);
    expect(r.salida).toContain('Trabajadores que cambiarian: 2 (NAF cifrados 1; discapacidades cifradas 1).');
    expect(await crudo(largo)).toMatchObject({ naf: LARGO, nafEnc: null, discapacidad: 2, discapacidadEnc: null });
  });

  it('la pasada real: ERROR con el motivo nuevo, el NAF sigue en claro, la discapacidad se cifra y sale con 1', async () => {
    const r = await migrar([]);
    expect(r.codigo).toBe(1);
    expect(r.salida).toContain(`ERROR Empleado ${largo}: ${MOTIVO}.`);
    expect(r.salida).not.toMatch(/no se pudo guardar/);
    expect(r.salida).not.toContain(LARGO);
    expect(r.salida).toContain('Trabajadores cambiados: 2 (NAF cifrados 1; discapacidades cifradas 1).');
    const f = await crudo(largo);
    expect([f.naf, f.nafEnc, f.discapacidad]).toEqual([LARGO, null, null]);
    expect(descifrarV1Con(CLAVE, f.discapacidadEnc!, ctx('discapacidad'))).toBe('2');
    // El que cabe justo se cifra entero.
    const j = await crudo(justo);
    expect(j.naf).toBeNull();
    expect(j.nafEnc).toHaveLength(255);
    expect(descifrarV1Con(CLAVE, j.nafEnc!, ctx('naf'))).toBe(JUSTO);
  });

  it('otra pasada: el mismo motivo, nada cambiado; corregido el dato, termina bien', async () => {
    const r = await migrar([]);
    expect(r.codigo).toBe(1);
    expect(r.salida).toContain(`ERROR Empleado ${largo}: ${MOTIVO}.`);
    expect(r.salida).toContain('Trabajadores cambiados: 0 (NAF cifrados 0; discapacidades cifradas 0).');
    const bueno = naf(56000001);
    await prisma.empleado.update({ where: { id: largo }, data: { naf: bueno } });
    expect((await migrar([])).codigo).toBe(0);
    const f = await crudo(largo);
    expect([f.naf, descifrarV1Con(CLAVE, f.nafEnc!, ctx('naf'))]).toEqual([null, bueno]);
  });
});
