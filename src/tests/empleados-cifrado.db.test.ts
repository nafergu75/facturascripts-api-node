/**
 * SEG-06: el NAF (numero de afiliacion a la Seguridad Social) y la discapacidad
 * (dato de salud, art. 9 RGPD) de los trabajadores se guardan cifrados en
 * reposo (cifrarV1, contexto «empleado:<companyId>:<campo>»):
 *  - alta, edicion e importacion escriben solo en nafEnc / discapacidadEnc y
 *    dejan a NULL las columnas en claro;
 *  - la lectura usa la cifrada y, si no hay, la antigua en claro;
 *  - el 190 sigue calculando igual con datos cifrados y con datos antiguos;
 *  - la migracion de datos (scripts/migrar-cifrado-empleados.ts) cifra lo que
 *    hay en claro, es idempotente y con --simular no escribe;
 *  - la rotacion de ENCRYPTION_KEY tambien recifra estos campos.
 *
 * Necesita MySQL. NIF y NAF inventados (con su control). Las claves de la
 * rotacion son sinteticas, generadas aqui.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { randomBytes } from 'crypto';
import { PrismaClient } from '@prisma/client';
import { prisma } from '../config/database';
import { controlNaf, letraNif } from '../utils/nif';
import { descifrarV1 } from '../utils/crypto';
import { cifrarV1Con, descifrarV1Con } from '../utils/cifradoClaves';
import { actualizarEmpleado, crearEmpleado, listarEmpleados, obtenerEmpleado } from '../services/empleados.service';
import { crearNomina } from '../services/nominas.service';
import { calcularModelo190 } from '../services/nominas/fiscal';
import { contextoEmpleado } from '../services/nominas/cifradoEmpleado';
import { migrarCifradoEmpleados, main as mainMigracion } from '../services/nominas/migrarCifradoEmpleados';
import { contextoEmpleadoRotacion, rotarClave } from '../services/rotacionClave.service';

const E = `seg06-test-${Date.now()}`;
const OTRA = `${E}-otra`;
const nif = (n: number) => `${String(n).padStart(8, '0')}${letraNif(n)}`;
const naf = (prov: number, num: number) => `${String(prov).padStart(2, '0')}${String(num).padStart(8, '0')}${controlNaf(prov, num)}`;

const crudo = (id: string) => prisma.empleado.findUniqueOrThrow({ where: { id } });

beforeAll(async () => {
  for (const id of [E, OTRA]) await prisma.company.create({ data: { id, name: `Empresa ${id}`, fsBaseUrl: '', fsApiKeyEnc: '' } });
});

afterAll(async () => {
  await prisma.nomina.deleteMany({ where: { companyId: { in: [E, OTRA] } } });
  await prisma.empleado.deleteMany({ where: { companyId: { in: [E, OTRA] } } });
  // D43: la pasada real del script deja su fila de auditoria.
  await prisma.auditLog.deleteMany({ where: { companyId: { in: [E, OTRA] } } });
  await prisma.company.deleteMany({ where: { id: { in: [E, OTRA] } } });
});

describe('escritura cifrada (alta y edicion)', () => {
  let id = '';
  const NAF = naf(28, 11223344);

  it('el alta guarda NAF y discapacidad solo cifrados, ligados a la empresa y al campo', async () => {
    const e = await crearEmpleado(E, { nif: nif(70000001), nombre: 'Ana', apellidos: 'Cifrada', naf: NAF, discapacidad: 2 });
    id = e.id;
    expect(e).toMatchObject({ naf: NAF, discapacidad: 2 });
    const fila = await crudo(id);
    expect(fila.naf).toBeNull();
    expect(fila.discapacidad).toBeNull();
    expect(fila.nafEnc).toMatch(/^v1:/);
    expect(fila.discapacidadEnc).toMatch(/^v1:/);
    expect(fila.nafEnc).not.toContain(NAF);
    expect(descifrarV1(fila.nafEnc!, `empleado:${E}:naf`)).toBe(NAF);
    expect(descifrarV1(fila.discapacidadEnc!, `empleado:${E}:discapacidad`)).toBe('2');
    expect(contextoEmpleado(E, 'naf')).toBe(`empleado:${E}:naf`);
    // Copiado a otra empresa o a otro campo, no se descifra.
    expect(() => descifrarV1(fila.nafEnc!, `empleado:${OTRA}:naf`)).toThrow();
    expect(() => descifrarV1(fila.nafEnc!, `empleado:${E}:discapacidad`)).toThrow();
  });

  it('la lectura (ficha y listado) devuelve los valores descifrados', async () => {
    expect(await obtenerEmpleado(E, id)).toMatchObject({ naf: NAF, discapacidad: 2 });
    expect((await listarEmpleados(E)).find((x) => x.id === id)).toMatchObject({ naf: NAF, discapacidad: 2 });
  });

  it('la edicion vuelve a cifrar y borrar el valor deja las dos columnas a NULL', async () => {
    const otroNaf = naf(46, 55667788);
    expect(await actualizarEmpleado(E, id, { naf: otroNaf, discapacidad: 0 })).toMatchObject({ naf: otroNaf, discapacidad: 0 });
    let fila = await crudo(id);
    expect([fila.naf, fila.discapacidad]).toEqual([null, null]);
    expect(descifrarV1(fila.nafEnc!, `empleado:${E}:naf`)).toBe(otroNaf);
    expect(descifrarV1(fila.discapacidadEnc!, `empleado:${E}:discapacidad`)).toBe('0');

    expect(await actualizarEmpleado(E, id, { naf: null, discapacidad: null })).toMatchObject({ naf: null, discapacidad: null });
    fila = await crudo(id);
    expect([fila.naf, fila.nafEnc, fila.discapacidad, fila.discapacidadEnc]).toEqual([null, null, null, null]);
  });
});

describe('datos antiguos en claro (retrocompatible)', () => {
  it('se leen tal cual y la primera edicion los pasa a cifrado', async () => {
    const NAF = naf(3, 99887766);
    const viejo = await prisma.empleado.create({ data: { companyId: E, nif: nif(70000002), nombre: 'Blas', naf: NAF, discapacidad: 1 } });
    expect(await obtenerEmpleado(E, viejo.id)).toMatchObject({ naf: NAF, discapacidad: 1 });

    // Editar otro campo cifra tambien lo que habia en claro.
    expect(await actualizarEmpleado(E, viejo.id, { observaciones: 'editado' })).toMatchObject({ naf: NAF, discapacidad: 1, observaciones: 'editado' });
    const fila = await crudo(viejo.id);
    expect([fila.naf, fila.discapacidad]).toEqual([null, null]);
    expect(descifrarV1(fila.nafEnc!, `empleado:${E}:naf`)).toBe(NAF);
    expect(descifrarV1(fila.discapacidadEnc!, `empleado:${E}:discapacidad`)).toBe('1');
  });
});

describe('modelo 190: calcula igual con datos cifrados y con datos antiguos', () => {
  it('la discapacidad de cada perceptor sale de la columna cifrada o de la antigua', async () => {
    const cifrado = await crearEmpleado(OTRA, { nif: nif(70000011), nombre: 'Cira', apellidos: 'Cifrada', provincia: '46', anioNacimiento: 1980, situacionFamiliar: 3, discapacidad: 2 });
    const antiguo = await prisma.empleado.create({
      data: { companyId: OTRA, nif: nif(70000012), nombre: 'Ciro', apellidos: 'Antiguo', provincia: '28', anioNacimiento: 1975, situacionFamiliar: 3, discapacidad: 3 },
    });
    for (const e of [cifrado, antiguo]) {
      await crearNomina(OTRA, { empleadoId: e.id, ejercicio: 2025, mes: 3, brutoDinerario: 2000, ssTrabajador: 127, irpf: 300, liquido: 1573, ssEmpresa: 600 });
    }
    const m = await calcularModelo190(OTRA, 2025);
    const porNif = Object.fromEntries(m.perceptores.filter((p) => p.clave === 'A').map((p) => [p.nif, p]));
    expect(porNif[nif(70000011)]).toMatchObject({ discapacidad: 2, percepcionIntegra: 2000, retenciones: 300 });
    expect(porNif[nif(70000012)]).toMatchObject({ discapacidad: 3, percepcionIntegra: 2000, retenciones: 300 });
  });
});

describe('migracion de datos (scripts/migrar-cifrado-empleados.ts)', () => {
  const NAF_M = naf(8, 12121212);
  // Clave sintetica, solo de este test.
  const CLAVE = randomBytes(32);
  let ids: string[] = [];

  beforeAll(async () => {
    const a = await prisma.empleado.create({ data: { companyId: E, nif: nif(70000021), nombre: 'Mig', apellidos: 'Uno', naf: NAF_M, discapacidad: 2 } });
    const b = await prisma.empleado.create({ data: { companyId: E, nif: nif(70000022), nombre: 'Mig', apellidos: 'Dos', naf: null, discapacidad: 0 } });
    ids = [a.id, b.id];
  });

  it('--simular cuenta lo que cambiaria y no escribe nada', async () => {
    const r = await migrarCifradoEmpleados(prisma as never, { simular: true, clave: CLAVE, companyIds: [E] });
    expect(r).toMatchObject({ simulado: true, registrosCambiados: 2, errores: [] });
    const fila = await crudo(ids[0]);
    expect([fila.naf, fila.discapacidad, fila.nafEnc, fila.discapacidadEnc]).toEqual([NAF_M, 2, null, null]);
  });

  it('cifra los valores en claro, pone el claro a NULL y repetirla no cambia nada', async () => {
    const r = await migrarCifradoEmpleados(prisma as never, { simular: false, clave: CLAVE, companyIds: [E] });
    expect(r).toMatchObject({ simulado: false, registrosCambiados: 2, errores: [] });
    const a = await crudo(ids[0]);
    const b = await crudo(ids[1]);
    expect([a.naf, a.discapacidad, b.naf, b.discapacidad]).toEqual([null, null, null, null]);
    expect(descifrarV1Con(CLAVE, a.nafEnc!, `empleado:${E}:naf`)).toBe(NAF_M);
    expect(descifrarV1Con(CLAVE, a.discapacidadEnc!, `empleado:${E}:discapacidad`)).toBe('2');
    expect(b.nafEnc).toBeNull();
    expect(descifrarV1Con(CLAVE, b.discapacidadEnc!, `empleado:${E}:discapacidad`)).toBe('0');

    const otra = await migrarCifradoEmpleados(prisma as never, { simular: false, clave: CLAVE, companyIds: [E] });
    expect(otra.registrosCambiados).toBe(0);
    expect((await crudo(ids[0])).nafEnc).toBe(a.nafEnc);
  });

  it('el script rechaza argumentos desconocidos y no imprime valores', async () => {
    const salida: string[] = [];
    // D25: sin DATABASE_URL la base no cuenta como local y el script se niega; aqui va la de las pruebas.
    const env = { ENCRYPTION_KEY: CLAVE.toString('hex'), DATABASE_URL: process.env.DATABASE_URL };
    const escribir = (s: string) => void salida.push(s);
    expect(await mainMigracion(['--borrar'], env, () => new PrismaClient(), escribir)).toBe(2);
    expect(await mainMigracion(['--simular'], {}, () => new PrismaClient(), escribir)).toBe(2);
    // Un trabajador mas en claro: la simulacion lo cuenta y no lo toca.
    const c = await prisma.empleado.create({ data: { companyId: E, nif: nif(70000023), nombre: 'Mig', apellidos: 'Tres', naf: NAF_M } });
    expect(await mainMigracion(['--simular'], env, () => new PrismaClient(), escribir, { companyIds: [E] })).toBe(0);
    expect(salida.join('')).toMatch(/SIMULACION[\s\S]*que cambiarian: 1 \(NAF cifrados 1; discapacidades cifradas 0\)/);
    expect((await crudo(c.id)).naf).toBe(NAF_M);
    expect(await mainMigracion([], env, () => new PrismaClient(), escribir, { companyIds: [E] })).toBe(0);
    expect((await crudo(c.id)).naf).toBeNull();
    expect(salida.join('')).not.toContain(NAF_M);
  });
});

describe('rotacion de ENCRYPTION_KEY', () => {
  it('recifra nafEnc y discapacidadEnc con la clave nueva (claves sinteticas)', async () => {
    expect(contextoEmpleadoRotacion(OTRA, 'naf')).toBe(contextoEmpleado(OTRA, 'naf'));
    expect(contextoEmpleadoRotacion(OTRA, 'discapacidad')).toBe(contextoEmpleado(OTRA, 'discapacidad'));
    const vieja = randomBytes(32);
    const nueva = randomBytes(32);
    const NAF_R = naf(41, 31313131);
    const e = await prisma.empleado.create({
      data: {
        companyId: OTRA,
        nif: nif(70000031),
        nombre: 'Rota',
        nafEnc: cifrarV1Con(vieja, NAF_R, contextoEmpleado(OTRA, 'naf')),
        discapacidadEnc: cifrarV1Con(vieja, '1', contextoEmpleado(OTRA, 'discapacidad')),
      },
    });
    const r = await rotarClave(prisma as never, { anterior: vieja, nueva }, { simular: false });
    expect(r.campos.map((c) => c.campo)).toEqual(expect.arrayContaining(['Empleado.nafEnc', 'Empleado.discapacidadEnc']));
    expect(r.errores.filter((x) => x.id === e.id)).toEqual([]);
    const fila = await crudo(e.id);
    expect(descifrarV1Con(nueva, fila.nafEnc!, `empleado:${OTRA}:naf`)).toBe(NAF_R);
    expect(descifrarV1Con(nueva, fila.discapacidadEnc!, `empleado:${OTRA}:discapacidad`)).toBe('1');
    // Para no dejar en la BD de pruebas un registro con una clave que ya no existe.
    await prisma.empleado.delete({ where: { id: e.id } });
  });
});
