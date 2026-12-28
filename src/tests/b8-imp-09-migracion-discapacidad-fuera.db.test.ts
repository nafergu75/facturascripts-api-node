/**
 * B8-IMP-09 (E5-H8, primera mitad): en la migracion del cifrado de trabajadores,
 * una discapacidad en claro fuera de 0..3 hacia abandonar la fila entera: el NAF
 * de esa fila, ya preparado, se quedaba en claro en cada pasada hasta arreglar el
 * dato a mano. Ahora se apunta el error y se cifra el NAF; la discapacidad se
 * deja como esta y la fila sigue saliendo como error (salida 1).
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

const E = `b8imp09-${Date.now()}${randomBytes(3).toString('hex')}`;
const CLAVE = Buffer.from(process.env.ENCRYPTION_KEY ?? '', 'hex');
const ENTORNO = { ENCRYPTION_KEY: process.env.ENCRYPTION_KEY, DATABASE_URL: process.env.DATABASE_URL };
const nif = (n: number) => `${String(n).padStart(8, '0')}${letraNif(n)}`;
const naf = (num: number) => `28${String(num).padStart(8, '0')}${controlNaf(28, num)}`;
const ctx = (campo: 'naf' | 'discapacidad') => `empleado:${E}:${campo}`;
const crudo = (id: string) => prisma.empleado.findUniqueOrThrow({ where: { id } });

async function migrar(args: string[]) {
  const s: string[] = [];
  const codigo = await mainMigracion(args, ENTORNO, () => new PrismaClient(), (x) => void s.push(x), { companyIds: [E] });
  return { codigo, salida: s.join('') };
}

describeBd('B8-IMP-09: una discapacidad fuera de 0..3 no impide cifrar el NAF de esa fila', () => {
  const NAF = naf(55000001);
  let rara = '';
  let soloDiscapacidad = '';

  beforeAll(async () => {
    expect(CLAVE.length).toBe(32);
    await prisma.company.create({ data: { id: E, name: 'B8 IMP 09', fsBaseUrl: '', fsApiKeyEnc: '', isActive: true } });
    // Un cifrado que se abre: asi el script sabe que la clave es la de la aplicacion.
    await prisma.empleado.create({ data: { companyId: E, nif: nif(85000000), nombre: 'Testigo', nafEnc: cifrarV1Con(CLAVE, naf(55000000), ctx('naf')) } });
    rara = (await prisma.empleado.create({ data: { companyId: E, nif: nif(85000001), nombre: 'Rara', naf: NAF, discapacidad: 7 } })).id;
    soloDiscapacidad = (await prisma.empleado.create({ data: { companyId: E, nif: nif(85000002), nombre: 'Solo', discapacidad: -1 } })).id;
  }, 120000);

  afterAll(async () => {
    // D43: la pasada real deja una fila de auditoria de la empresa.
    await prisma.auditLog.deleteMany({ where: { companyId: E } });
    await borrarEmpresas([E]);
  }, 120000);

  it('--simular: cuenta el NAF que cifraria, avisa de la discapacidad y no escribe', async () => {
    const r = await migrar(['--simular']);
    expect(r.codigo).toBe(1);
    expect(r.salida).toContain('Trabajadores con datos en claro: 2.');
    expect(r.salida).toContain('Trabajadores que cambiarian: 1 (NAF cifrados 1; discapacidades cifradas 0).');
    expect(r.salida).toContain(`ERROR Empleado ${rara}: discapacidad fuera de 0..3: se deja como esta.`);
    expect(await crudo(rara)).toMatchObject({ naf: NAF, nafEnc: null, discapacidad: 7, discapacidadEnc: null });
  });

  it('la pasada real cifra el NAF, deja la discapacidad en claro tal cual y sale con 1 y su linea de ERROR', async () => {
    const r = await migrar([]);
    expect(r.codigo).toBe(1);
    expect(r.salida).toContain('Trabajadores cambiados: 1 (NAF cifrados 1; discapacidades cifradas 0).');
    expect(r.salida).toContain(`ERROR Empleado ${rara}: discapacidad fuera de 0..3: se deja como esta.`);
    expect(r.salida).toContain(`ERROR Empleado ${soloDiscapacidad}: discapacidad fuera de 0..3: se deja como esta.`);
    expect(r.salida).not.toContain(NAF);
    const f = await crudo(rara);
    expect([f.naf, f.discapacidad, f.discapacidadEnc]).toEqual([null, 7, null]);
    expect(descifrarV1Con(CLAVE, f.nafEnc!, ctx('naf'))).toBe(NAF);
    // La fila que solo tenia la discapacidad rara no se toca.
    expect(await crudo(soloDiscapacidad)).toMatchObject({ naf: null, nafEnc: null, discapacidad: -1, discapacidadEnc: null });
  });

  it('otra pasada: sigue avisando de la discapacidad, no cuenta nada como cambiado y no vuelve a cifrar el NAF', async () => {
    const antes = await crudo(rara);
    const r = await migrar([]);
    expect(r.codigo).toBe(1);
    expect(r.salida).toContain('Trabajadores cambiados: 0 (NAF cifrados 0; discapacidades cifradas 0).');
    expect(r.salida).toContain(`ERROR Empleado ${rara}: discapacidad fuera de 0..3: se deja como esta.`);
    const f = await crudo(rara);
    expect(f.nafEnc).toBe(antes.nafEnc);
    expect(f.updatedAt).toEqual(antes.updatedAt);
  });

  it('arreglada la discapacidad a mano, la siguiente pasada termina bien', async () => {
    await prisma.empleado.update({ where: { id: rara }, data: { discapacidad: 3 } });
    await prisma.empleado.update({ where: { id: soloDiscapacidad }, data: { discapacidad: null } });
    const r = await migrar([]);
    expect(r.codigo).toBe(0);
    const f = await crudo(rara);
    expect([f.naf, f.discapacidad, descifrarV1Con(CLAVE, f.nafEnc!, ctx('naf')), descifrarV1Con(CLAVE, f.discapacidadEnc!, ctx('discapacidad'))]).toEqual([null, null, NAF, '3']);
  });
});
