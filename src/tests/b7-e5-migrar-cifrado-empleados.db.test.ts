/**
 * Bloque 7, tanda E, E5: la migracion de datos de SEG-06
 * (scripts/migrar-cifrado-empleados.ts -> services/nominas/migrarCifradoEmpleados.ts)
 * con trabajadores en claro mezclados con otros ya cifrados, nulos, cadenas vacias,
 * espacios, tildes y un valor que parece cifrado sin serlo.
 *
 *  - --simular no cambia ni una fila y cuenta lo que cambiaria;
 *  - la pasada real cifra lo que estaba en claro, no vuelve a cifrar lo cifrado y
 *    respeta los nulos; la API devuelve despues lo mismo que antes;
 *  - repetirla no cambia nada; un fallo de escritura a medias o una edicion
 *    simultanea no dejan filas a medias y al relanzar termina bien;
 *  - sin clave, con una clave mal formada o con un argumento desconocido se niega
 *    antes de abrir la base;
 *  - buscar por NIF y el aviso de NIF repetido siguen funcionando.
 *
 * Necesita MySQL. Crea sus empresas y usuarios (sufijo aleatorio) y los borra al
 * acabar. NIF y NAF inventados. La clave es la de las pruebas (ENCRYPTION_KEY del
 * proceso): no se escribe aqui.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { randomBytes } from 'crypto';
import request from 'supertest';
import { PrismaClient } from '@prisma/client';
import { app } from '../app';
import { prisma } from '../config/database';
import { authService } from '../services/auth.service';
import { hashPassword } from '../utils/password';
import { controlNaf, letraNif } from '../utils/nif';
import { cifrarV0Con, cifrarV1Con, descifrarV1Con } from '../utils/cifradoClaves';
import { ACCION_MIGRACION_EMPLEADOS, ACTOR_MIGRACION_EMPLEADOS, descripcionBaseDeDatos, main as mainMigracion } from '../services/nominas/migrarCifradoEmpleados';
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

const SUFIJO = `${Date.now()}${randomBytes(3).toString('hex')}`;
const E = `b7e5-${SUFIJO}-a`;
const OTRA = `b7e5-${SUFIJO}-b`;
const CORTE = `b7e5-${SUFIJO}-c`;
const RARA = `b7e5-${SUFIJO}-d`;
/** D25: una empresa sin ningun dato cifrado (ni trabajadores, ni clave de FacturaScripts, ni certificado). */
const NADA = `b7e5-${SUFIJO}-e`;
const EMPRESAS = [E, OTRA, CORTE, RARA, NADA];
const CONTRASENA = randomBytes(18).toString('base64url');

const CLAVE = Buffer.from(process.env.ENCRYPTION_KEY ?? '', 'hex');
const ENTORNO = { ENCRYPTION_KEY: process.env.ENCRYPTION_KEY, DATABASE_URL: process.env.DATABASE_URL };
/** Lo primero que dice el script: a que base va (B7-E5-H4). Sale de la URL de estas pruebas. */
const U = new URL(process.env.DATABASE_URL ?? 'mysql://127.0.0.1/sin-base');
const BD = `Base de datos: «${U.pathname.slice(1)}» en ${U.host}.\n`;

const nif = (n: number) => `${String(n).padStart(8, '0')}${letraNif(n)}`;
const naf = (prov: number, num: number) => `${String(prov).padStart(2, '0')}${String(num).padStart(8, '0')}${controlNaf(prov, num)}`;
const ctx = (c: string, campo: 'naf' | 'discapacidad') => `empleado:${c}:${campo}`;
const enc = (c: string, campo: 'naf' | 'discapacidad', v: string) => cifrarV1Con(CLAVE, v, ctx(c, campo));
const dec = (c: string, campo: 'naf' | 'discapacidad', v: string) => descifrarV1Con(CLAVE, v, ctx(c, campo));

const N = { claro: naf(28, 51000001), cifrado: naf(46, 51000002), mixtoClaro: naf(8, 51000003), mixtoCifrado: naf(8, 51000004), otra: naf(3, 51000005), otraCifrado: naf(3, 51000006) };
const TILDES = 'Nº afiliación 28/1234567-89 (ñ, ü)';
/** Tiene la forma de un cifrado v1, pero es un texto cualquiera guardado en la columna en claro. */
const FALSO = `v1:${randomBytes(12).toString('hex')}:${randomBytes(16).toString('hex')}:${randomBytes(12).toString('hex')}`;

type Fila = Awaited<ReturnType<typeof prisma.empleado.findFirstOrThrow>>;
const filas = (companyIds: string[]) => prisma.empleado.findMany({ where: { companyId: { in: companyIds } }, orderBy: { id: 'asc' } });
/** Para comparar filas enteras (las de Prisma llevan objetos que toEqual no da por iguales). */
const json = (x: unknown) => JSON.parse(JSON.stringify(x));
const crudo = (id: string) => prisma.empleado.findUniqueOrThrow({ where: { id } });

async function migrar(args: string[], companyIds: string[], env: NodeJS.ProcessEnv = ENTORNO, cliente: () => PrismaClient = () => new PrismaClient()) {
  const s: string[] = [];
  const codigo = await mainMigracion(args, env, cliente, (x) => void s.push(x), { companyIds });
  return { codigo, salida: s.join('') };
}

/** Cliente cuyo empleado.updateMany pasa antes por `antes` (para provocar un fallo o un cambio simultaneo). */
function clienteCon(antes: (n: number, args: { where: { id: string } }) => Promise<void>): () => PrismaClient {
  return () => {
    const real = new PrismaClient();
    let n = 0;
    return new Proxy(real, {
      get(obj, p) {
        if (p !== 'empleado') return (obj as never)[p];
        return new Proxy(obj.empleado, {
          get(m, q) {
            if (q !== 'updateMany') return (m as never)[q];
            return async (a: never) => {
              n += 1;
              await antes(n, a);
              return m.updateMany(a);
            };
          },
        });
      },
    }) as PrismaClient;
  };
}

const id: Record<string, string> = {};
const token: Record<string, string> = {};
const get = (quien: string, ruta: string) => request(app).get(`/companies/${E}${ruta}`).set('Authorization', `Bearer ${token[quien]}`);

async function alta(clave: string, companyId: string, n: number, data: Partial<Fila> = {}): Promise<void> {
  id[clave] = (await prisma.empleado.create({ data: { companyId, nif: nif(n), nombre: `E5 ${clave}`, apellidos: 'Prueba', ...(data as object) } })).id;
}

const sinFecha = (e: Record<string, unknown>) => {
  const { updatedAt: _u, ...resto } = e;
  return resto;
};
/** Lo que devuelve la API al admin: el listado y cada ficha. */
async function fotoApi(): Promise<Record<string, Record<string, unknown>>> {
  const lista = await get('admin', '/empleados');
  expect(lista.status).toBe(200);
  const out: Record<string, Record<string, unknown>> = {};
  for (const e of lista.body.data as Array<Record<string, unknown>>) {
    const ficha = await get('admin', `/empleados/${e.id}`);
    expect(ficha.status).toBe(200);
    const { nominas: _n, ...datos } = ficha.body.data;
    expect(sinFecha(datos)).toEqual(sinFecha(e));
    out[String(e.id)] = sinFecha(e);
  }
  return out;
}

describeBd('migracion del cifrado de trabajadores (bloque 7, tanda E, E5)', () => {
  let filasAntes: Fila[] = [];
  let apiAntes: Record<string, Record<string, unknown>> = {};

  beforeAll(async () => {
    expect(CLAVE.length).toBe(32);
    for (const c of EMPRESAS) await prisma.company.create({ data: { id: c, name: `E5 ${c}`, fsBaseUrl: '', fsApiKeyEnc: '', isActive: true } });
    const hash = await hashPassword(CONTRASENA);
    for (const perfil of ['admin', 'contable', 'ventas', 'solo_lectura'] as const) {
      const email = `${perfil}-${SUFIJO}@test.local`;
      await prisma.user.create({ data: { email, passwordHash: hash, memberships: { create: { companyId: E, role: perfil } } } });
      token[perfil] = (await authService.login({ email, password: CONTRASENA })).token;
    }

    await alta('claro', E, 81000001, { naf: N.claro, discapacidad: 2 });
    await alta('soloDiscapacidad0', E, 81000002, { discapacidad: 0 });
    await alta('yaCifrado', E, 81000003, { nafEnc: enc(E, 'naf', N.cifrado), discapacidadEnc: enc(E, 'discapacidad', '1') });
    await alta('vacio', E, 81000004, { naf: '' });
    await alta('espacios', E, 81000005, { naf: '   ' });
    await alta('tildes', E, 81000006, { naf: TILDES, discapacidad: 3 });
    await alta('falsoCifrado', E, 81000007, { naf: FALSO });
    await alta('mixto', E, 81000008, { naf: N.mixtoClaro, nafEnc: enc(E, 'naf', N.mixtoCifrado), discapacidad: 1, discapacidadEnc: enc(E, 'discapacidad', '1') });
    await alta('nulos', E, 81000009);
    await alta('otraClaro', OTRA, 81000001, { naf: N.otra, discapacidad: 1 });
    await alta('otraCifrado', OTRA, 81000002, { nafEnc: enc(OTRA, 'naf', N.otraCifrado) });
    // En RARA, un cifrado que se abre con la clave: sin el, el script no sabria si la clave es la buena (B7-E5-H2).
    await alta('testigoRara', RARA, 83000000, { nafEnc: enc(RARA, 'naf', naf(28, 53000000)) });
    // D25: CORTE no tiene trabajadores cifrados; su testigo es la clave de FacturaScripts de la empresa, cifrada con la clave buena.
    await prisma.company.update({ where: { id: CORTE }, data: { fsApiKeyEnc: cifrarV0Con(CLAVE, 'testigo') } });

    filasAntes = await filas([E, OTRA]);
    apiAntes = await fotoApi();
  }, 120000);

  afterAll(async () => {
    const usuarios = (await prisma.user.findMany({ where: { email: { endsWith: `-${SUFIJO}@test.local` } }, select: { id: true } })).map((u) => u.id);
    await prisma.auditLog.deleteMany({ where: { OR: [{ userId: { in: usuarios } }, { companyId: { in: EMPRESAS } }] } });
    await borrarEmpresas(EMPRESAS);
    await prisma.user.deleteMany({ where: { id: { in: usuarios } } });
  }, 120000);

  it('antes de migrar: admin y contable ven el NAF entero; ventas y solo lectura, 403', async () => {
    expect(apiAntes[id.claro]).toMatchObject({ naf: N.claro, discapacidad: 2 });
    expect(apiAntes[id.yaCifrado]).toMatchObject({ naf: N.cifrado, discapacidad: 1 });
    expect(apiAntes[id.mixto]).toMatchObject({ naf: N.mixtoCifrado, discapacidad: 1 }); // manda el cifrado
    expect(apiAntes[id.falsoCifrado]).toMatchObject({ naf: FALSO });
    expect((await get('contable', '/empleados')).status).toBe(200);
    expect((await get('ventas', '/empleados')).status).toBe(403);
    expect((await get('solo_lectura', `/empleados/${id.claro}`)).status).toBe(403);
  });

  it('--simular no cambia ni una fila y dice cuantas cambiaria (en total y por empresa)', async () => {
    const r = await migrar(['--simular'], [E, OTRA]);
    expect(r.codigo).toBe(0);
    expect(r.salida).toBe(
      BD +
        'SIMULACION (no se ha escrito nada).\n  Trabajadores con datos en claro: 8.\n  Trabajadores que cambiarian: 8 (NAF cifrados 5; discapacidades cifradas 4).\n' +
        // B8-IMP-07: una linea por empresa, por su id.
        `  Empresa ${E}: con datos en claro 7; cambiarian 7 (NAF cifrados 4; discapacidades cifradas 3); errores 0.\n` +
        `  Empresa ${OTRA}: con datos en claro 1; cambiarian 1 (NAF cifrados 1; discapacidades cifradas 1); errores 0.\n`,
    );
    expect((await migrar(['--simular'], [E])).salida).toContain('Trabajadores que cambiarian: 7 (NAF cifrados 4; discapacidades cifradas 3).');
    expect((await migrar(['--simular'], [OTRA])).salida).toContain('Trabajadores que cambiarian: 1 (NAF cifrados 1; discapacidades cifradas 1).');
    // Ni una fila tocada: ni siquiera updatedAt.
    expect(json(await filas([E, OTRA]))).toEqual(json(filasAntes));
    // D43: la simulacion no deja nada en la auditoria.
    expect(await prisma.auditLog.count({ where: { companyId: { in: [E, OTRA] }, action: ACCION_MIGRACION_EMPLEADOS } })).toBe(0);
  });

  it('la pasada real cifra lo que estaba en claro, no recifra lo ya cifrado y respeta los nulos', async () => {
    const r = await migrar([], [E, OTRA]);
    expect(r.codigo).toBe(0);
    expect(r.salida).toBe(
      BD +
        'MIGRACION aplicada.\n  Trabajadores con datos en claro: 8.\n  Trabajadores cambiados: 8 (NAF cifrados 5; discapacidades cifradas 4).\n' +
        // B8-IMP-07: una linea por empresa, por su id.
        `  Empresa ${E}: con datos en claro 7; cambiados 7 (NAF cifrados 4; discapacidades cifradas 3); errores 0.\n` +
        `  Empresa ${OTRA}: con datos en claro 1; cambiados 1 (NAF cifrados 1; discapacidades cifradas 1); errores 0.\n` +
        // D43
        '  Anotado en la auditoria: 2 empresas.\n',
    );
    // D43: una fila de auditoria por empresa, solo con recuentos (ni ids de trabajador ni valores).
    const rastro = await prisma.auditLog.findMany({ where: { companyId: { in: [E, OTRA] }, action: ACCION_MIGRACION_EMPLEADOS }, orderBy: { companyId: 'asc' } });
    expect(rastro.map((x) => ({ companyId: x.companyId, userId: x.userId, resourceType: x.resourceType, resourceId: x.resourceId, meta: x.meta }))).toEqual([
      { companyId: E, userId: ACTOR_MIGRACION_EMPLEADOS, resourceType: 'EMPLEADO', resourceId: null, meta: { revisados: 7, registrosCambiados: 7, nafCifrados: 4, discapacidadesCifradas: 3, errores: 0 } },
      { companyId: OTRA, userId: ACTOR_MIGRACION_EMPLEADOS, resourceType: 'EMPLEADO', resourceId: null, meta: { revisados: 1, registrosCambiados: 1, nafCifrados: 1, discapacidadesCifradas: 1, errores: 0 } },
    ]);
    for (const v of [...Object.values(N), TILDES, FALSO, ...Object.values(id)]) expect(JSON.stringify(rastro)).not.toContain(v);
    // D43: la fecha de ultima modificacion de una ficha migrada cambia (consta que se toco).
    expect((await crudo(id.claro)).updatedAt.getTime()).toBeGreaterThan(filasAntes.find((f) => f.id === id.claro)!.updatedAt.getTime());
    // No imprime valores.
    for (const v of [...Object.values(N), TILDES, FALSO]) expect(r.salida).not.toContain(v);

    const antes = new Map(filasAntes.map((f) => [f.id, f]));
    for (const d of await filas([E, OTRA])) {
      const a = antes.get(d.id)!;
      // Nada queda en claro.
      expect([d.naf, d.discapacidad]).toEqual([null, null]);
      // Lo que ya estaba cifrado sigue byte a byte igual: no hay doble cifrado.
      if (a.nafEnc !== null) expect(d.nafEnc).toBe(a.nafEnc);
      if (a.discapacidadEnc !== null) expect(d.discapacidadEnc).toBe(a.discapacidadEnc);
      // El valor que se lee es el de antes (salvo la cadena vacia, que pasa a NULL).
      const nafAntes = a.nafEnc ? dec(a.companyId, 'naf', a.nafEnc) : a.naf === '' ? null : a.naf;
      const discAntes = a.discapacidadEnc ? dec(a.companyId, 'discapacidad', a.discapacidadEnc) : a.discapacidad === null ? null : String(a.discapacidad);
      expect(d.nafEnc === null ? null : dec(d.companyId, 'naf', d.nafEnc)).toBe(nafAntes);
      expect(d.discapacidadEnc === null ? null : dec(d.companyId, 'discapacidad', d.discapacidadEnc)).toBe(discAntes);
    }
    // Nulos y vacio: sin cifrado inventado.
    for (const k of ['nulos', 'vacio']) {
      const f = await crudo(id[k]);
      expect([f.naf, f.nafEnc, f.discapacidad, f.discapacidadEnc]).toEqual([null, null, null, null]);
    }
    // El cero se cifra (no se confunde con «sin dato»).
    expect(dec(E, 'discapacidad', (await crudo(id.soloDiscapacidad0)).discapacidadEnc!)).toBe('0');
    // El texto con forma de cifrado se cifra como cualquier otro: una sola capa por encima.
    expect(dec(E, 'naf', (await crudo(id.falsoCifrado)).nafEnc!)).toBe(FALSO);
    // Espacios y tildes, tal cual.
    expect(dec(E, 'naf', (await crudo(id.espacios)).nafEnc!)).toBe('   ');
    expect(dec(E, 'naf', (await crudo(id.tildes)).nafEnc!)).toBe(TILDES);
    // Ligado a su empresa.
    const cifradoDeE = (await crudo(id.claro)).nafEnc!;
    expect(() => dec(OTRA, 'naf', cifradoDeE)).toThrow();
  });

  it('despues de migrar la API devuelve lo mismo que antes, valor a valor, y a los mismos perfiles', async () => {
    const despues = await fotoApi();
    const esperado = { ...apiAntes, [id.vacio]: { ...apiAntes[id.vacio], naf: null } }; // '' -> null
    expect(despues).toEqual(esperado);
    const ficha = (await get('admin', `/empleados/${id.claro}`)).body.data;
    expect(ficha).not.toHaveProperty('nafEnc');
    expect(ficha).not.toHaveProperty('discapacidadEnc');
    expect((await get('contable', `/empleados/${id.claro}`)).body.data).toMatchObject({ naf: N.claro, discapacidad: 2 });
    expect((await get('ventas', '/empleados')).status).toBe(403);
    expect((await get('solo_lectura', `/empleados/${id.claro}`)).status).toBe(403);
  });

  it('repetirla no cambia nada (ni la real ni --simular)', async () => {
    const foto = await filas([E, OTRA]);
    const real = await migrar([], [E, OTRA]);
    expect(real).toEqual({ codigo: 0, salida: BD + 'MIGRACION aplicada.\n  Trabajadores con datos en claro: 0.\n  Trabajadores cambiados: 0 (NAF cifrados 0; discapacidades cifradas 0).\n' });
    expect((await migrar(['--simular'], [E, OTRA])).salida).toContain('Trabajadores que cambiarian: 0 ');
    expect(json(await filas([E, OTRA]))).toEqual(json(foto));
  });

  it('buscar por NIF sigue funcionando y el NIF repetido se sigue detectando', async () => {
    const porNif = await get('admin', `/empleados?q=${nif(81000001)}`);
    expect(porNif.body.data).toHaveLength(1);
    expect(porNif.body.data[0]).toMatchObject({ id: id.claro, naf: N.claro });
    // Por NAF no se busca (ni antes ni despues de cifrar): el listado busca por nombre, apellidos y NIF.
    expect((await get('admin', `/empleados?q=${N.claro}`)).body.data).toHaveLength(0);
    const repetido = await request(app).post(`/companies/${E}/empleados`).set('Authorization', `Bearer ${token.admin}`).send({ nif: ` ${nif(81000001).toLowerCase()}`, nombre: 'Repetido' });
    expect(repetido.status).toBe(409);
    expect(JSON.stringify(repetido.body)).toContain(`Ya hay un trabajador con el NIF ${nif(81000001)}.`);
  });

  it('sin ENCRYPTION_KEY, con una clave mal formada o con un argumento desconocido se niega sin abrir la base', async () => {
    const victima = await prisma.empleado.create({ data: { companyId: CORTE, nif: nif(82000099), nombre: 'Victima', naf: naf(28, 52000099), discapacidad: 1 } });
    const antes = await crudo(victima.id);
    let clientes = 0;
    const cliente = () => {
      clientes += 1;
      return new PrismaClient();
    };
    const buena = process.env.ENCRYPTION_KEY!;
    const MENSAJE = 'ENCRYPTION_KEY debe tener 64 caracteres hexadecimales (32 bytes).\n';
    for (const mala of [undefined, '', buena.slice(0, 63), `${buena}ab`, `${buena.slice(0, 63)}z`, `${buena} `]) {
      expect(await migrar([], [CORTE], { ENCRYPTION_KEY: mala }, cliente)).toEqual({ codigo: 2, salida: MENSAJE });
    }
    for (const args of [['--simula'], ['--SIMULAR'], ['--simular', '--forzar']]) {
      const r = await migrar(args, [CORTE], ENTORNO, cliente);
      expect(r.codigo).toBe(2);
      expect(r.salida).toMatch(/^Argumento desconocido: .*Uso: migrar-cifrado-empleados\.ts \[--simular\] \[--base=<nombre de la base>\]\n$/);
    }
    expect(clientes).toBe(0);
    expect(json(await crudo(victima.id))).toEqual(json(antes));
    await prisma.empleado.delete({ where: { id: victima.id } });
  });

  it('fallo de escritura a medias: no deja filas a medias, sale con 1 y al relanzar termina bien', async () => {
    const TOTAL = 8;
    const datos = Array.from({ length: TOTAL }, (_, i) => ({ companyId: CORTE, nif: nif(82000001 + i), nombre: `Corte ${i}`, naf: naf(28, 52000001 + i), discapacidad: i % 4 }));
    await prisma.empleado.createMany({ data: datos });
    const porNif = new Map(datos.map((d) => [d.nif, d]));

    const cortado = await migrar([], [CORTE], ENTORNO, clienteCon(async (n) => {
      if (n > 3) throw new Error('conexion perdida');
    }));
    expect(cortado.codigo).toBe(1);
    expect(cortado.salida).toContain('Trabajadores cambiados: 3 (NAF cifrados 3; discapacidades cifradas 3).');
    expect(cortado.salida.match(/no se pudo guardar/g)).toHaveLength(5);
    let enteras = 0;
    let intactas = 0;
    for (const f of await filas([CORTE])) {
      const d = porNif.get(f.nif)!;
      if (f.naf === null && f.discapacidad === null && dec(CORTE, 'naf', f.nafEnc!) === d.naf && dec(CORTE, 'discapacidad', f.discapacidadEnc!) === String(d.discapacidad)) enteras += 1;
      else if (f.naf === d.naf && f.discapacidad === d.discapacidad && f.nafEnc === null && f.discapacidadEnc === null) intactas += 1;
    }
    expect([enteras, intactas]).toEqual([3, 5]);

    const relanzado = await migrar([], [CORTE]);
    expect(relanzado.codigo).toBe(0);
    expect(relanzado.salida).toContain('Trabajadores cambiados: 5 (NAF cifrados 5; discapacidades cifradas 5).');
    for (const f of await filas([CORTE])) {
      const d = porNif.get(f.nif)!;
      expect([f.naf, f.discapacidad, dec(CORTE, 'naf', f.nafEnc!), dec(CORTE, 'discapacidad', f.discapacidadEnc!)]).toEqual([null, null, d.naf, String(d.discapacidad)]);
    }
    expect((await migrar([], [CORTE])).salida).toContain('Trabajadores cambiados: 0 ');
    await prisma.empleado.deleteMany({ where: { companyId: CORTE } });
  });

  it('si alguien edita el trabajador mientras se migra, no se pisa: avisa, y al relanzar cifra el valor nuevo', async () => {
    const e = await prisma.empleado.create({ data: { companyId: CORTE, nif: nif(82000050), nombre: 'Carrera', naf: naf(28, 52000050) } });
    const nuevo = naf(28, 52000051);
    const r = await migrar([], [CORTE], ENTORNO, clienteCon(async () => {
      await prisma.empleado.update({ where: { id: e.id }, data: { naf: nuevo } });
    }));
    expect(r.codigo).toBe(1);
    expect(r.salida).toContain(`ERROR Empleado ${e.id}: cambio mientras se migraba: volver a ejecutar.`);
    expect(await crudo(e.id)).toMatchObject({ naf: nuevo, nafEnc: null });
    expect((await migrar([], [CORTE])).codigo).toBe(0);
    const f = await crudo(e.id);
    expect([f.naf, dec(CORTE, 'naf', f.nafEnc!)]).toEqual([null, nuevo]);
    await prisma.empleado.delete({ where: { id: e.id } });
  });

  // B7-E5-H4. Antes el script no decia contra que base iba. Ahora lo primero que escribe, antes de tocar nada, es
  // el nombre de la base y el host (y el puerto), sin usuario, contraseña ni parametros.
  it('enseña el nombre y el host de la base antes de escribir, sin usuario ni contraseña', async () => {
    const url = 'mysql://usuario_secreto:contrasena%40secreta@bd.ejemplo.invalid:3307/mi_base?sslcert=ruta-secreta';
    expect(descripcionBaseDeDatos(url)).toBe('Base de datos: «mi_base» en bd.ejemplo.invalid:3307.');
    expect(descripcionBaseDeDatos('mysql://root@127.0.0.1/conta')).toBe('Base de datos: «conta» en 127.0.0.1.');
    // B7-E5-R1: con una «/» sin codificar en la contraseña, parte de ella cae en la ruta: no se imprime nada de la direccion.
    for (const rara of ['mysql://usuario:abc/def@bd.ejemplo.invalid:3307/mi_base', 'mysql://usuario:abc%2Fdef@bd.ejemplo.invalid/otra@cosa']) {
      const d = descripcionBaseDeDatos(rara);
      expect(d).not.toMatch(/abc|def|usuario/);
    }
    for (const mala of [undefined, '', 'esto no es una url', 'mysql://usuario_secreto:clave@/']) {
      const d = descripcionBaseDeDatos(mala);
      expect(d).toBe('Base de datos: no se ha podido leer de DATABASE_URL (falta o no es una direccion valida).');
    }
    // En el script: es la primera linea, tambien al simular y cuando se niega por la clave, y no lleva secretos.
    // (El cliente es el de las pruebas: aqui solo se mira lo que se escribe, no se conecta a esa direccion.)
    for (const env of [{ ...ENTORNO, DATABASE_URL: url }, { ENCRYPTION_KEY: randomBytes(32).toString('hex'), DATABASE_URL: url }]) {
      // D25: esa direccion no es local, asi que se confirma con --base (sin el, se niega tras esa primera linea).
      const r = await migrar(['--simular', '--base=mi_base'], [E], env);
      expect(r.salida.startsWith('Base de datos: «mi_base» en bd.ejemplo.invalid:3307.\n')).toBe(true);
      const sinConfirmar = await migrar(['--simular'], [E], env);
      expect(sinConfirmar.codigo).toBe(2);
      expect(sinConfirmar.salida.startsWith('Base de datos: «mi_base» en bd.ejemplo.invalid:3307.\n')).toBe(true);
      expect(sinConfirmar.salida).not.toMatch(/usuario_secreto|contrasena|secreta|sslcert|mysql:|SIMULACION/);
      expect(r.salida).not.toMatch(/usuario_secreto|contrasena|secreta|sslcert|mysql:/);
    }
    // Y con la base de verdad de estas pruebas, antes del resumen.
    expect((await migrar(['--simular'], [E])).salida.startsWith(BD + 'SIMULACION')).toBe(true);
  });

  // B7-E5-H2. Antes: con una clave bien formada que no era la de la aplicacion, el script cifraba con ella y
  // borraba el claro: la aplicacion ya no podia leer esos datos. Ahora, si ya hay valores cifrados y ninguno se
  // abre con la clave recibida, se niega a empezar sin tocar nada.
  it('con una clave que no es la de la aplicacion se niega a empezar y no toca nada', async () => {
    const victima = await prisma.empleado.create({ data: { companyId: E, nif: nif(84000001), nombre: 'Victima', naf: naf(28, 54000001), discapacidad: 1 } });
    const otraClave = { ENCRYPTION_KEY: randomBytes(32).toString('hex'), DATABASE_URL: process.env.DATABASE_URL };
    try {
      const antes = json(await filas([E, OTRA]));
      for (const args of [['--simular'], []]) {
        const r = await migrar(args, [E, OTRA], otraClave);
        expect(r.codigo).toBe(2);
        expect(r.salida).toMatch(/la clave no es la de la aplicacion/);
        expect(r.salida).toContain('No se ha tocado nada.');
        expect(r.salida).not.toMatch(/SIMULACION|MIGRACION/);
        expect(r.salida).not.toContain(otraClave.ENCRYPTION_KEY);
        expect(json(await filas([E, OTRA]))).toEqual(antes);
      }
      // Con la buena, sigue: la fila en claro se cifra.
      expect((await migrar([], [E, OTRA])).codigo).toBe(0);
      const f = await crudo(victima.id);
      expect([f.naf, f.discapacidad, dec(E, 'naf', f.nafEnc!), dec(E, 'discapacidad', f.discapacidadEnc!)]).toEqual([null, null, naf(28, 54000001), '1']);
    } finally {
      await prisma.empleado.delete({ where: { id: victima.id } });
    }
  });

  it('un solo cifrado estropeado entre otros que se abren no hace que se niegue; sin trabajadores cifrados, la clave se prueba contra otro dato cifrado (D25)', async () => {
    // RARA tiene su testigo (se abre) y aqui un valor estropeado: la clave es buena, se sigue.
    const rota = await prisma.empleado.create({ data: { companyId: RARA, nif: nif(84000002), nombre: 'Rota', nafEnc: 'v1:esto-no-es-un-cifrado' } });
    try {
      expect((await migrar(['--simular'], [RARA])).codigo).toBe(0);
    } finally {
      await prisma.empleado.delete({ where: { id: rota.id } });
    }
    // D25. CORTE no tiene trabajadores cifrados, pero si la clave de FacturaScripts de la empresa: con una clave
    // que no la abre, se niega (antes seguia: «no hay nada que comprobar»); con la buena, sigue.
    expect(await prisma.empleado.count({ where: { companyId: CORTE } })).toBe(0);
    const mala = await migrar(['--simular'], [CORTE], { ENCRYPTION_KEY: randomBytes(32).toString('hex'), DATABASE_URL: process.env.DATABASE_URL });
    expect(mala.codigo).toBe(2);
    expect(mala.salida).toMatch(/la clave no es la de la aplicacion/);
    expect((await migrar(['--simular'], [CORTE])).codigo).toBe(0);
  });

  // D25: sin NINGUN dato cifrado no hay con que comprobar la clave: la pasada real se niega; la simulacion pasa y avisa.
  it('sin ningun dato cifrado, la pasada real se niega sin tocar nada y --simular lo avisa', async () => {
    const e = await prisma.empleado.create({ data: { companyId: NADA, nif: nif(84000003), nombre: 'Sin testigo', naf: naf(28, 54000003), discapacidad: 1 } });
    try {
      const antes = json(await crudo(e.id));
      const real = await migrar([], [NADA]);
      expect(real.codigo).toBe(2);
      expect(real.salida).toMatch(/No hay ningun dato cifrado/);
      expect(real.salida).toContain('No se ha tocado nada.');
      expect(real.salida).not.toMatch(/MIGRACION/);
      const simulada = await migrar(['--simular'], [NADA]);
      expect(simulada.codigo).toBe(0);
      expect(simulada.salida).toMatch(/no se ha podido comprobar la clave/);
      expect(simulada.salida).toContain('Trabajadores que cambiarian: 1 ');
      expect(json(await crudo(e.id))).toEqual(antes);
    } finally {
      await prisma.empleado.delete({ where: { id: e.id } });
    }
  });

  // B7-E5-H1. Antes: si la fila tenia el NAF en claro Y un nafEnc que no se descifra (basura, o un
  // cifrado copiado de otra empresa / hecho con otra clave), el script daba por bueno el cifrado
  // sin probar a leerlo: ponia el claro a NULL, contaba la fila como «cambiada» y salia con 0. Se
  // perdia la unica copia legible del dato. Ahora comprueba que el cifrado existente se descifra
  // con la clave y el contexto de la fila; si no, deja la fila como esta y avisa (su id, salida 1).
  it('no borra el NAF en claro si el cifrado que ya hay no se puede leer (basura), ni toca el resto de la fila', async () => {
    const NAF = naf(28, 53000001);
    const BASURA = 'v1:esto-no-es-un-cifrado';
    // La discapacidad de esa fila tampoco se cifra: la fila se deja entera como esta.
    const e = await prisma.empleado.create({ data: { companyId: RARA, nif: nif(83000001), nombre: 'Ilegible', naf: NAF, nafEnc: BASURA, discapacidad: 1 } });
    // Otra fila de la misma empresa, normal: esa si se migra.
    const sana = await prisma.empleado.create({ data: { companyId: RARA, nif: nif(83000003), nombre: 'Sana', naf: naf(28, 53000003) } });
    try {
      const antes = json(await crudo(e.id));
      for (const args of [['--simular'], []]) {
        const r = await migrar(args, [RARA]);
        expect(r.codigo).toBe(1); // se avisa
        expect(r.salida).toContain(`ERROR Empleado ${e.id}: el NAF cifrado que ya hay no se puede leer con esta clave: se deja como esta.`);
        expect(r.salida).toContain(`${args.length ? 'que cambiarian' : 'cambiados'}: 1 (NAF cifrados 1; discapacidades cifradas 0).`);
        // Ni el valor en claro ni el cifrado salen por pantalla.
        expect(r.salida).not.toContain(NAF);
        expect(r.salida).not.toContain(BASURA);
        expect(json(await crudo(e.id))).toEqual(antes); // el claro sigue ahi, y todo lo demas
      }
      const f = await crudo(sana.id);
      expect([f.naf, dec(RARA, 'naf', f.nafEnc!)]).toEqual([null, naf(28, 53000003)]);
    } finally {
      await prisma.empleado.deleteMany({ where: { id: { in: [e.id, sana.id] } } });
    }
  });

  // B7-E5-H1 (lo mismo, con la discapacidad y con un cifrado bien formado pero de otra empresa).
  it('no borra la discapacidad en claro si la cifrada es de otra empresa y no se descifra', async () => {
    const e = await prisma.empleado.create({ data: { companyId: RARA, nif: nif(83000002), nombre: 'Copiado', discapacidad: 2, discapacidadEnc: enc(E, 'discapacidad', '2') } });
    try {
      const antes = json(await crudo(e.id));
      const r = await migrar([], [RARA]);
      expect(r.codigo).toBe(1);
      expect(r.salida).toContain(`ERROR Empleado ${e.id}: la discapacidad cifrada que ya hay no se puede leer con esta clave: se deja como esta.`);
      expect(json(await crudo(e.id))).toEqual(antes);
    } finally {
      await prisma.empleado.delete({ where: { id: e.id } });
    }
  });

  // Y lo contrario: un cifrado que SI se abre sigue mandando (el claro se borra, el cifrado no se toca).
  it('si el cifrado que ya hay se abre, sigue mandando: se borra el claro y el cifrado queda byte a byte', async () => {
    const cifrado = enc(RARA, 'naf', naf(28, 53000005));
    const e = await prisma.empleado.create({ data: { companyId: RARA, nif: nif(83000004), nombre: 'Mixto', naf: naf(28, 53000004), nafEnc: cifrado } });
    try {
      expect((await migrar([], [RARA])).codigo).toBe(0);
      expect(await crudo(e.id)).toMatchObject({ naf: null, nafEnc: cifrado });
    } finally {
      await prisma.empleado.delete({ where: { id: e.id } });
    }
  });
});
