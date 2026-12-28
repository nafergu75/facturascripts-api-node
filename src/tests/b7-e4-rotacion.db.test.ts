/**
 * Bloque 7, tanda E (E4), REGRESION: rotacion de ENCRYPTION_KEY con datos propios
 * (empresas con sufijo al azar, que se borran al acabar) y dos claves generadas
 * aqui, que no se escriben en ningun sitio.
 *  - todos los campos cifrados del esquema (los que acaban en «Enc») estan en la
 *    rotacion: si se añade uno y no se suma al script, esto falla;
 *  - --simular no escribe y dice cuantos registros cambiaria;
 *  - una rotacion CORTADA a medias deja la base mezclada pero entera, y al
 *    repetirla recoge lo que faltaba; una pasada mas no cambia nada;
 *  - al final todo se abre con la clave nueva y nada con la vieja, y lo
 *    descifrado es lo mismo que habia.
 *
 * Y lo que ve la aplicacion cuando un valor cifrado no se abre con su clave (una
 * rotacion a medias, o la API todavia con la clave vieja): la lista de trabajadores
 * sale con esa ficha marcada, y ver o editar la ficha responde 409 sin escribir
 * (B7-E4-F1).
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { Prisma, PrismaClient } from '@prisma/client';
import { randomBytes } from 'crypto';
import request from 'supertest';
import { app } from '../app';
import { prisma } from '../config/database';
import { authService, huellaContrasena } from '../services/auth.service';
import { hashPassword } from '../utils/password';
import { controlNaf, letraNif } from '../utils/nif';
import { cifrarV0Con, cifrarV1Con, descifrarV0Con, descifrarV1Con } from '../utils/cifradoClaves';
import { crearEmpleado } from '../services/empleados.service';
import { contextoEmpleadoRotacion, contextoPassRotacion, contextoPfxRotacion, rotarClave } from '../services/rotacionClave.service';
import { borrarEmpresas } from './b7-c1-limpieza';

jest.setTimeout(300_000);

const SUFIJO = `${Date.now()}${randomBytes(3).toString('hex')}`;
const VIEJA = randomBytes(32);
const NUEVA = randomBytes(32);
const AJENA = randomBytes(32);
const CLAVES = { anterior: VIEJA, nueva: NUEVA };

const E1 = `e4rot-uno-${SUFIJO}`;
const E2 = `e4rot-dos-${SUFIJO}`;
/** La de la aplicacion: sus datos van con la clave del proceso, salvo uno que no se abre. */
const E3 = `e4rot-app-${SUFIJO}`;
const EMPRESAS = [E1, E2, E3];

const azar = (n: number) => randomBytes(4).readUInt32BE(0) % n;
const nif = () => {
  const n = 10_000_000 + azar(80_000_000);
  return `${n}${letraNif(n)}`;
};
const naf = () => {
  const num = azar(100_000_000);
  return `28${String(num).padStart(8, '0')}${controlNaf(28, num)}`;
};

const FS = `clave-fs-${SUFIJO}`;
const PFX = randomBytes(96).toString('base64');
const PASS = `Contraseña ñ ${SUFIJO}`;
const NAFS = [naf(), naf(), naf()];
const empleados: string[] = [];
let token = '';
let usuarioId = '';
let empleadoBien = '';
let empleadoIlegible = '';

const certificado = (companyId: string) => ({
  companyId,
  pfxEnc: cifrarV1Con(VIEJA, PFX, contextoPfxRotacion(companyId)),
  passEnc: cifrarV1Con(VIEJA, PASS, contextoPassRotacion(companyId)),
  titular: 'TITULAR PRUEBA', nifTitular: 'A00000000', emisor: 'CA PRUEBA', numeroSerie: '01',
  validoDesde: new Date('2026-01-01'), caducaEn: new Date('2028-01-01'), huellaSha256: 'a'.repeat(64), subidoPor: 'test',
});

/** Solo nuestras filas (la base de pruebas tiene las de otros ficheros), en un texto comparable. */
async function nuestras() {
  const fs = await prisma.company.findMany({ where: { id: { in: [E1, E2] } }, orderBy: { id: 'asc' }, select: { id: true, fsApiKeyEnc: true } });
  const certs = await prisma.verifactuCertificado.findMany({ where: { companyId: { in: [E1, E2] } }, orderBy: { companyId: 'asc' }, select: { companyId: true, pfxEnc: true, passEnc: true } });
  const emps = await prisma.empleado.findMany({ where: { id: { in: empleados } }, orderBy: { id: 'asc' }, select: { id: true, companyId: true, nafEnc: true, discapacidadEnc: true } });
  return { fs, certs, emps };
}

const abre = (f: () => string) => {
  try {
    return f();
  } catch {
    return null;
  }
};

/** Con una clave: que se abre de lo nuestro (los valores en claro, o null). */
async function abiertoCon(clave: Buffer) {
  const n = await nuestras();
  return [
    ...n.fs.filter((c) => c.fsApiKeyEnc).map((c) => abre(() => descifrarV0Con(clave, c.fsApiKeyEnc))),
    ...n.certs.flatMap((c) => [abre(() => descifrarV1Con(clave, c.pfxEnc, contextoPfxRotacion(c.companyId))), abre(() => descifrarV1Con(clave, c.passEnc, contextoPassRotacion(c.companyId)))]),
    ...n.emps.flatMap((e) => [
      e.nafEnc ? abre(() => descifrarV1Con(clave, e.nafEnc!, contextoEmpleadoRotacion(e.companyId, 'naf'))) : 'vacio',
      e.discapacidadEnc ? abre(() => descifrarV1Con(clave, e.discapacidadEnc!, contextoEmpleadoRotacion(e.companyId, 'discapacidad'))) : 'vacio',
    ]),
  ];
}
const EN_CLARO = () => [FS, PFX, PASS, PFX, PASS, NAFS[0], '2', NAFS[1], 'vacio', NAFS[2], '1'];
/** El mismo orden que EN_CLARO, con las filas ordenadas por id: los empleados se ordenan aqui. */
const ordenado = (v: Array<string | null>) => [...v.slice(0, 5), ...v.slice(5)].map((x) => x ?? 'NO SE ABRE').sort();

beforeAll(async () => {
  await prisma.company.create({ data: { id: E1, name: `Empresa ${E1}`, fsBaseUrl: 'https://fs.invalid', fsApiKeyEnc: cifrarV0Con(VIEJA, FS) } });
  await prisma.company.create({ data: { id: E2, name: `Empresa ${E2}`, fsBaseUrl: '', fsApiKeyEnc: '' } });
  await prisma.company.create({ data: { id: E3, name: `Empresa ${E3}`, fsBaseUrl: '', fsApiKeyEnc: '' } });
  await prisma.verifactuCertificado.create({ data: certificado(E1) });
  await prisma.verifactuCertificado.create({ data: certificado(E2) });

  const alta = async (companyId: string, n: string, discapacidad: number | null) => {
    const e = await crearEmpleado(companyId, { nif: nif(), nombre: 'Persona', apellidos: `De Prueba ${SUFIJO}`, naf: n, discapacidad });
    return e.id;
  };
  // Los de la rotacion: se dejan cifrados con la clave VIEJA, como si la API llevara esa.
  const viejos: Array<[string, string, number | null]> = [[E1, NAFS[0], 2], [E1, NAFS[1], null], [E2, NAFS[2], 1]];
  for (const [companyId, n, d] of viejos) {
    const id = await alta(companyId, n, d);
    empleados.push(id);
    await prisma.empleado.update({
      where: { id },
      data: {
        nafEnc: cifrarV1Con(VIEJA, n, contextoEmpleadoRotacion(companyId, 'naf')),
        discapacidadEnc: d === null ? null : cifrarV1Con(VIEJA, String(d), contextoEmpleadoRotacion(companyId, 'discapacidad')),
      },
    });
  }
  // Los de la aplicacion: uno bien (clave del proceso) y otro con la discapacidad cifrada con OTRA clave.
  empleadoBien = await alta(E3, naf(), null);
  empleadoIlegible = await alta(E3, naf(), 1);
  await prisma.empleado.update({ where: { id: empleadoIlegible }, data: { discapacidadEnc: cifrarV1Con(AJENA, '1', contextoEmpleadoRotacion(E3, 'discapacidad')) } });

  const hash = await hashPassword(randomBytes(18).toString('base64url'));
  const u = await prisma.user.create({
    data: { email: `e4rot-admin-${SUFIJO}@test.local`, passwordHash: hash, memberships: { create: [{ companyId: E3, role: 'admin' }] } },
    select: { id: true, email: true },
  });
  usuarioId = u.id;
  token = authService.generateToken({ huellaContrasena: huellaContrasena(hash), userId: u.id, email: u.email, roles: [], companies: [] });
});

afterAll(async () => {
  await borrarEmpresas(EMPRESAS);
  await prisma.auditLog.deleteMany({ where: { userId: usuarioId } }).catch(() => undefined);
  await prisma.user.deleteMany({ where: { id: usuarioId } });
});

describe('E4: rotacion de ENCRYPTION_KEY', () => {
  it('todos los campos cifrados del esquema («…Enc») estan en la rotacion', async () => {
    const delEsquema = Prisma.dmmf.datamodel.models.flatMap((m) => m.fields.filter((f) => f.kind === 'scalar' && /Enc$/.test(f.name)).map((f) => `${m.name}.${f.name}`)).sort();
    const r = await rotarClave(prisma as unknown as PrismaClient, CLAVES, { simular: true });
    expect(delEsquema.length).toBeGreaterThan(0);
    expect(r.campos.map((c) => c.campo).sort()).toEqual(delEsquema);
  });

  it('--simular no escribe nada y dice cuantos registros cambiaria', async () => {
    const antes = JSON.stringify(await nuestras());
    const r = await rotarClave(prisma as unknown as PrismaClient, CLAVES, { simular: true });
    expect(r.simulado).toBe(true);
    // 1 empresa con clave FS + 2 certificados + 3 trabajadores (lo de otros no se abre con estas claves).
    expect(r.registrosCambiados).toBe(6);
    expect(JSON.stringify(await nuestras())).toBe(antes);
    expect(ordenado(await abiertoCon(VIEJA))).toEqual(EN_CLARO().sort());
  });

  it('cortada a medias no pierde nada; repetida, recoge lo que faltaba; otra pasada no cambia nada', async () => {
    let hechas = 0;
    const cortado = new Proxy(prisma, {
      get(target, prop) {
        if (prop === '$transaction') {
          return async (...a: unknown[]) => {
            if (hechas >= 2) throw new Error('corte simulado: la base no responde');
            hechas += 1;
            return (target.$transaction as unknown as (...x: unknown[]) => Promise<unknown>)(...a);
          };
        }
        const v = Reflect.get(target, prop);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    }) as unknown as PrismaClient;
    const corte = await rotarClave(cortado, CLAVES, { simular: false });
    expect(corte.registrosCambiados).toBe(2);
    expect(corte.errores.length).toBeGreaterThanOrEqual(4);

    // A medias: cada valor se abre con UNA de las dos claves, y ninguno se ha perdido.
    const conVieja = await abiertoCon(VIEJA);
    const conNueva = await abiertoCon(NUEVA);
    expect(conVieja.some((v) => v === null)).toBe(true);
    expect(conNueva.some((v) => v === null)).toBe(true);
    expect(ordenado(conVieja.map((v, i) => v ?? conNueva[i]))).toEqual(EN_CLARO().sort());

    const resto = await rotarClave(prisma as unknown as PrismaClient, CLAVES, { simular: false });
    expect(resto.registrosCambiados).toBe(4);
    expect(ordenado(await abiertoCon(NUEVA))).toEqual(EN_CLARO().sort());
    // Con la vieja ya no se abre nada (solo quedan los «vacio», que no son cifrados).
    expect((await abiertoCon(VIEJA)).filter((v) => v !== null && v !== 'vacio')).toEqual([]);

    const antes = JSON.stringify(await nuestras());
    const otra = await rotarClave(prisma as unknown as PrismaClient, CLAVES, { simular: false });
    expect(otra.registrosCambiados).toBe(0);
    expect(JSON.stringify(await nuestras())).toBe(antes);
  });

  it('lo que no se abre con ninguna de las dos claves se deja como esta y sale como error, sin su valor', async () => {
    const fila = () => prisma.empleado.findUniqueOrThrow({ where: { id: empleadoIlegible }, select: { nafEnc: true, discapacidadEnc: true } });
    const antes = await fila();
    const r = await rotarClave(prisma as unknown as PrismaClient, CLAVES, { simular: false });
    expect(r.errores.some((e) => e.id === empleadoIlegible)).toBe(true);
    expect(await fila()).toEqual(antes);
    expect(JSON.stringify(r)).not.toContain(antes.discapacidadEnc!);
  });
});

describe('E4: la aplicacion cuando un valor cifrado no se abre con su clave', () => {
  const pedir = () => request(app).get(`/companies/${E3}/empleados`).set('Authorization', `Bearer ${token}`);

  // B7-E4-F1. Antes: con UN valor cifrado que no se abre (rotacion a medias, API aun con la clave vieja o un dato
  // estropeado), GET /empleados de toda la empresa respondia 500, y PUT /empleados/:id respondia 500 habiendo
  // guardado. Ahora la lista sale con esa ficha marcada, y ver o editar la ficha responde 409 sin escribir.
  const SECRETOS = /v1:|ENCRYPTION|decrypt|auth tag|authenticate|descifr/i;

  it('la lista de trabajadores sale: la ficha con el dato que no se abre va marcada y sin ese dato', async () => {
    const r = await pedir();
    expect(r.status).toBe(200);
    const lista = r.body.data as Array<Record<string, unknown>>;
    expect(lista.map((e) => e.id).sort()).toEqual([empleadoBien, empleadoIlegible].sort());
    const ilegible = lista.find((e) => e.id === empleadoIlegible)!;
    // El dato que no se abre sale a null y la ficha va marcada; el NAF, que si se abre, sale.
    expect(ilegible).toMatchObject({ datoIlegible: true, discapacidad: null });
    expect(typeof ilegible.naf).toBe('string');
    expect(lista.find((e) => e.id === empleadoBien)).not.toHaveProperty('datoIlegible');
    // Nada del cifrado ni de la clave, ni las columnas cifradas.
    expect(JSON.stringify(r.body)).not.toMatch(SECRETOS);
    expect(ilegible).not.toHaveProperty('discapacidadEnc');
  });

  it('ver esa ficha responde 409 con un texto claro, sin contar nada del cifrado', async () => {
    const r = await request(app).get(`/companies/${E3}/empleados/${empleadoIlegible}`).set('Authorization', `Bearer ${token}`);
    expect(r.status).toBe(409);
    expect(r.body.message).toBe('No se pueden leer los datos protegidos de este trabajador (discapacidad). Avisa a quien administra la aplicación.');
    expect(JSON.stringify(r.body)).toContain('EMPLEADO_DATO_ILEGIBLE');
    expect(JSON.stringify(r.body)).not.toMatch(SECRETOS);
  });

  // D24: reescribir un dato de esa ficha sigue prohibido (409 sin escribir). La baja y la
  // reactivacion, que no tocan los datos protegidos, pasan: estan mas abajo.
  it('editar ese trabajador responde 409 ANTES de escribir: la fila queda igual', async () => {
    const fila = () => prisma.empleado.findUniqueOrThrow({ where: { id: empleadoIlegible } });
    const antes = await fila();
    const put = await request(app).put(`/companies/${E3}/empleados/${empleadoIlegible}`).set('Authorization', `Bearer ${token}`).send({ naf: naf() });
    expect(put.status).toBe(409);
    expect(put.body.message).toBe(
      'No se pueden leer los datos protegidos de este trabajador (discapacidad). No se ha guardado ningún cambio. Avisa a quien administra la aplicación.',
    );
    expect(JSON.stringify(put.body)).not.toMatch(SECRETOS);
    expect(JSON.stringify(await fila())).toBe(JSON.stringify(antes));
    // Tampoco la discapacidad, ni una reactivacion que ademas cambia otro dato.
    for (const cuerpo of [{ discapacidad: 2 }, { activo: true, nombre: 'Otro nombre' }, { activo: true, fechaBaja: null, naf: naf() }]) {
      const r = await request(app).put(`/companies/${E3}/empleados/${empleadoIlegible}`).set('Authorization', `Bearer ${token}`).send(cuerpo);
      expect(r.status).toBe(409);
      expect(r.body.message).toBe(put.body.message);
    }
    expect(JSON.stringify(await fila())).toBe(JSON.stringify(antes));
  });

  // D24: la baja y la reactivacion no leen ni escriben los datos protegidos, asi que una
  // ficha con un dato ilegible no las bloquea (antes: 409 y el trabajador quedaba atascado).
  const protegidos = async () =>
    prisma.empleado.findUniqueOrThrow({ where: { id: empleadoIlegible }, select: { naf: true, nafEnc: true, discapacidad: true, discapacidadEnc: true } });

  it('D24: dar de baja ese trabajador pasa y no toca sus datos protegidos', async () => {
    const antes = await protegidos();
    const baja = await request(app).post(`/companies/${E3}/empleados/${empleadoIlegible}/baja`).set('Authorization', `Bearer ${token}`).send({ fechaBaja: '2026-12-27' });
    expect(baja.status).toBe(200);
    expect(baja.body.data).toMatchObject({ id: empleadoIlegible, activo: false, fechaBaja: '2026-12-27', datoIlegible: true, discapacidad: null });
    expect(JSON.stringify(baja.body)).not.toMatch(SECRETOS);
    expect(await prisma.empleado.findUniqueOrThrow({ where: { id: empleadoIlegible }, select: { activo: true, fechaBaja: true } })).toEqual({ activo: false, fechaBaja: '2026-12-27' });
    expect(await protegidos()).toEqual(antes);
  });

  it('D24: reactivarlo (lo que manda el boton: activo y sin fecha de baja) pasa y no toca sus datos protegidos', async () => {
    const antes = await protegidos();
    const r = await request(app).put(`/companies/${E3}/empleados/${empleadoIlegible}`).set('Authorization', `Bearer ${token}`).send({ activo: true, fechaBaja: null });
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({ id: empleadoIlegible, activo: true, fechaBaja: null, datoIlegible: true, discapacidad: null });
    expect(JSON.stringify(r.body)).not.toMatch(SECRETOS);
    expect(await prisma.empleado.findUniqueOrThrow({ where: { id: empleadoIlegible }, select: { activo: true, fechaBaja: true } })).toEqual({ activo: true, fechaBaja: null });
    expect(await protegidos()).toEqual(antes);
  });

  it('el trabajador cuyos datos si se abren se sigue pudiendo leer y editar', async () => {
    const ficha = await request(app).get(`/companies/${E3}/empleados/${empleadoBien}`).set('Authorization', `Bearer ${token}`);
    expect(ficha.status).toBe(200);
    const nuevo = naf();
    const r = await request(app).put(`/companies/${E3}/empleados/${empleadoBien}`).set('Authorization', `Bearer ${token}`).send({ naf: nuevo });
    expect(r.status).toBe(200);
    expect(JSON.stringify(r.body)).toContain(nuevo);
  });
});
