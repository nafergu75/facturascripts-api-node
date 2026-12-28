/**
 * D30: scripts/hacer-admin-global.sh nombra a un administrador global poniendole
 * SIEMPRE una contrasena provisional, cerrando sus sesiones y dejandolo en la
 * auditoria, todo en una transaccion (services/adminGlobalScript.service.ts).
 *
 * Las partes sin base corren siempre; las de BD solo en CI o contra una base
 * local. Las contrasenas se generan en cada ejecucion y al terminar se borra
 * lo creado (usuarios, filas de AuditLog y el fichero de entorno temporal).
 */
import { describe, it, expect, beforeAll, afterAll, jest } from '@jest/globals';
import { randomBytes } from 'crypto';
import { spawnSync } from 'child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { app } from '../app';
import { prisma } from '../config/database';
import { authService } from '../services/auth.service';
import { hashPassword, verifyPassword } from '../utils/password';
import { asignarRol } from '../services/admin.service';
import {
  ACCION_ADMIN_GLOBAL,
  ACTOR_ADMIN_GLOBAL,
  leerArgumentosAdminGlobal,
  mainAdminGlobal,
  nombrarAdminGlobal,
  quitarAdminGlobal,
  SALIDA_ADMIN_GLOBAL,
} from '../services/adminGlobalScript.service';

const RAIZ = join(__dirname, '..', '..');
const ACTOR = 'script:hacer-admin-global';

function hostDeLaBdTest(): string {
  try {
    return new URL(process.env.DATABASE_URL ?? '').hostname;
  } catch {
    return '';
  }
}
const BD_DE_PRUEBAS = process.env.CI === 'true' || ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(hostDeLaBdTest());
const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

const SUFIJO = `${Date.now()}${randomBytes(3).toString('hex')}`;

/** bash de Git en Windows (el de WSL no vale), como validar-database-url.test.ts. */
function bash(): string {
  if (process.platform !== 'win32') return 'bash';
  return ['C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files\\Git\\usr\\bin\\bash.exe'].find((p) => existsSync(p)) ?? 'bash';
}

describe('D30 hacer-admin-global: argumentos y base a la vista (sin base)', () => {
  it('lee el correo (normalizado) y --quitar; rechaza lo demas', () => {
    expect(leerArgumentosAdminGlobal(['  Admin@Ejemplo.TEST '])).toEqual({ correo: 'admin@ejemplo.test', quitar: false });
    expect(leerArgumentosAdminGlobal(['a@b.test', '--quitar'])).toEqual({ correo: 'a@b.test', quitar: true });
    for (const malos of [[], ['--quitar'], ['a@b.test', 'c@d.test'], ['a@b.test', '--si'], ['no-es-un-correo']]) {
      expect(typeof leerArgumentosAdminGlobal(malos)).toBe('string');
    }
  });

  it('sin DATABASE_URL, o si no se puede ensenar nombre y host, no abre la base ni pregunta', async () => {
    const clave = randomBytes(12).toString('hex');
    for (const url of [undefined, `no-es-url ${clave}`, `mysql://usuario-sintetico:${clave}@bd.ejemplo.test:4000/`]) {
      const lineas: string[] = [];
      const crearBd = jest.fn();
      const preguntar = jest.fn(async () => 's');
      const codigo = await mainAdminGlobal(['a@b.test'], { DATABASE_URL: url }, { escribir: (l) => lineas.push(l), crearBd: crearBd as never, preguntar });
      expect(codigo).toBe(SALIDA_ADMIN_GLOBAL.USO);
      expect(crearBd).not.toHaveBeenCalled();
      expect(preguntar).not.toHaveBeenCalled();
      expect(lineas.join('\n')).not.toContain(clave);
    }
  });
});

describe('D30 hacer-admin-global.sh: no escribe por SQL suelto', () => {
  it('delega en scripts/hacer-admin-global.ts y no lleva ningun UPDATE propio', () => {
    const sh = readFileSync(join(RAIZ, 'scripts', 'hacer-admin-global.sh'), 'utf8');
    expect(sh).not.toContain('prisma db execute');
    expect(sh).not.toMatch(/SET\s+isGlobalAdmin/i);
    expect(sh).toContain('scripts/hacer-admin-global.ts');
  });
});

describeBd('D30 hacer-admin-global.sh (script real contra la base local)', () => {
  const email = `ascenso-sh-${SUFIJO}@test.local`;
  const contrasenaInicial = randomBytes(18).toString('base64url');
  const url = process.env.DATABASE_URL as string;
  let userId: string;
  let carpeta: string;

  beforeAll(async () => {
    const u = await prisma.user.create({
      data: { email, passwordHash: await hashPassword(contrasenaInicial), isGlobalAdmin: false },
      select: { id: true },
    });
    userId = u.id;
    carpeta = mkdtempSync(join(tmpdir(), 'd30-'));
    writeFileSync(join(carpeta, 'entorno'), `DATABASE_URL=${url}\n`);
  });

  afterAll(async () => {
    rmSync(carpeta, { recursive: true, force: true });
    await prisma.auditLog.deleteMany({ where: { OR: [{ userId }, { resourceId: userId }] } });
    await prisma.revokedToken.deleteMany({ where: { userId } });
    await prisma.user.deleteMany({ where: { id: userId } });
  });

  it('nombrar: contrasena provisional nueva, sesiones cerradas, auditoria y base a la vista', async () => {
    const sesion = await authService.login({ email, password: contrasenaInicial });
    expect((await request(app).get('/auth/me').set('Authorization', `Bearer ${sesion.token}`)).status).toBe(200);

    const r = spawnSync(bash(), ['scripts/hacer-admin-global.sh', email], {
      cwd: RAIZ,
      env: { ...process.env, ENV_PROD: join(carpeta, 'entorno').replace(/\\/g, '/') },
      input: 's\n',
      encoding: 'utf8',
      timeout: 150000,
    });
    const salida = `${r.stdout ?? ''}${r.stderr ?? ''}`;
    expect({ codigo: r.status, salida }).toMatchObject({ codigo: 0 });

    const u = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
    expect(u.isGlobalAdmin).toBe(true);
    // La contrasena de antes ya no vale y la nueva es provisional (7 dias).
    expect(await verifyPassword(contrasenaInicial, u.passwordHash)).toBe(false);
    expect(u.debeCambiarContrasena).toBe(true);
    const dias = ((u.contrasenaProvisionalHasta?.getTime() ?? 0) - Date.now()) / 86_400_000;
    expect(dias).toBeGreaterThan(6.9);
    expect(dias).toBeLessThanOrEqual(7);

    // Las sesiones de antes ya no valen.
    expect((await request(app).get('/auth/me').set('Authorization', `Bearer ${sesion.token}`)).status).toBe(401);
    await expect(authService.refresh(sesion.refreshToken)).rejects.toMatchObject({ statusCode: 401 });

    // Auditoria: el script, sobre quien y que; nunca la contrasena ni el hash.
    const log = await prisma.auditLog.findFirst({ where: { resourceId: userId, action: 'UPDATE_USUARIO' } });
    expect(log).toMatchObject({ userId: ACTOR, resourceType: 'USUARIO' });
    expect(log?.meta).toMatchObject({ email, esAdminGlobal: true, contrasenaRestablecida: true, contrasenaProvisional: true, sesionesCerradas: true });

    // La provisional sale una sola vez y con ella se entra (solo para cambiarla).
    const lineas = salida.split(/\r?\n/);
    const linea = lineas.find((l) => /^ {2}[A-Za-z0-9]{16}$/.test(l));
    expect(linea).toBeDefined();
    const nueva = (linea as string).trim();
    expect(salida.split(nueva).length - 1).toBe(1);
    expect(await verifyPassword(nueva, u.passwordHash)).toBe(true);
    expect(JSON.stringify(log)).not.toContain(nueva);
    expect(JSON.stringify(log)).not.toContain(u.passwordHash);
    expect((await authService.login({ email, password: nueva })).user.debeCambiarContrasena).toBe(true);

    // Nombre y host de la base ANTES de la pregunta; nunca la URL.
    const base = new URL(url);
    const dondeBase = salida.indexOf(`«${base.pathname.slice(1)}» en ${base.host}`);
    expect(dondeBase).toBeGreaterThanOrEqual(0);
    expect(dondeBase).toBeLessThan(salida.indexOf('(s/N)'));
    expect(salida).not.toContain(url);
  }, 180000);
});

describeBd('D30 nombrar y quitar administrador global (servicio, BD real)', () => {
  const url = process.env.DATABASE_URL as string;
  const contrasenaInicial = randomBytes(18).toString('base64url');
  const ids: string[] = [];
  const empresas: string[] = [];
  const clientes: PrismaClient[] = [];
  const crearBd = (u: string) => {
    const c = new PrismaClient({ datasources: { db: { url: u } }, log: [] });
    clientes.push(c);
    return c;
  };
  let hashInicial: string;

  async function usuario(alias: string, datos: { isGlobalAdmin?: boolean; isActive?: boolean } = {}) {
    const u = await prisma.user.create({
      data: { email: `ascenso-${alias}-${SUFIJO}@test.local`, passwordHash: hashInicial, ...datos },
      select: { id: true, email: true },
    });
    ids.push(u.id);
    return u;
  }
  const orden = async (argv: string[], respuesta: string) => {
    const lineas: string[] = [];
    const preguntas: string[] = [];
    const codigo = await mainAdminGlobal(argv, { DATABASE_URL: url }, {
      crearBd,
      escribir: (l) => lineas.push(l),
      preguntar: async (p) => {
        // Lo escrito hasta la pregunta: ahi tiene que estar ya la base.
        preguntas.push(lineas.join('\n'));
        lineas.push(p);
        return respuesta;
      },
    });
    return { codigo, lineas, salida: lineas.join('\n'), antesDePreguntar: preguntas[0] };
  };
  const filas = (userId: string) => prisma.auditLog.findMany({ where: { resourceId: userId, action: ACCION_ADMIN_GLOBAL }, orderBy: { timestamp: 'asc' } });
  /** Cliente cuya transaccion falla al anotar la auditoria (el ultimo paso). */
  const conAuditoriaRota = (): PrismaClient => {
    const real = crearBd(url);
    return new Proxy(real, {
      get(objetivo, prop) {
        if (prop !== '$transaction') return Reflect.get(objetivo, prop);
        return (fn: (tx: unknown) => Promise<unknown>) =>
          objetivo.$transaction((tx) =>
            fn(
              new Proxy(tx, {
                get(t, p) {
                  if (p === 'auditLog') return { create: async () => Promise.reject(new Error('fallo forzado de la auditoria')) };
                  return Reflect.get(t, p);
                },
              }),
            ),
          );
      },
    }) as PrismaClient;
  };

  beforeAll(async () => {
    hashInicial = await hashPassword(contrasenaInicial);
  });

  afterAll(async () => {
    await prisma.membership.deleteMany({ where: { userId: { in: ids } } });
    await prisma.company.deleteMany({ where: { id: { in: empresas } } });
    await prisma.auditLog.deleteMany({ where: { OR: [{ userId: { in: ids } }, { resourceId: { in: ids } }] } });
    await prisma.revokedToken.deleteMany({ where: { userId: { in: ids } } });
    await prisma.user.deleteMany({ where: { id: { in: ids } } });
    await Promise.all(clientes.map((c) => c.$disconnect().catch(() => undefined)));
  });

  it('si se contesta que no, o el correo no existe, no cambia nada', async () => {
    const u = await usuario('no');
    const r = await orden([u.email.toUpperCase()], 'n');
    expect(r.codigo).toBe(SALIDA_ADMIN_GLOBAL.BIEN);
    expect(r.salida).toContain('Cancelado. No se ha cambiado nada.');
    const vacio = await orden([u.email], '');
    expect(vacio.salida).toContain('Cancelado. No se ha cambiado nada.');
    const despues = await prisma.user.findUniqueOrThrow({ where: { id: u.id } });
    expect(despues).toMatchObject({ isGlobalAdmin: false, passwordHash: hashInicial, debeCambiarContrasena: false });
    expect(await filas(u.id)).toHaveLength(0);

    const nadie = await orden([`nadie-${SUFIJO}@test.local`], 's');
    expect(nadie.codigo).toBe(SALIDA_ADMIN_GLOBAL.ERROR);
    expect(nadie.salida).toContain('No hay ningún usuario');
    await expect(nombrarAdminGlobal(crearBd(url), `nadie-${SUFIJO}@test.local`)).resolves.toBeNull();
    await expect(quitarAdminGlobal(crearBd(url), `nadie-${SUFIJO}@test.local`)).resolves.toBeNull();
  });

  it('nombrar: marca, provisional, obligacion de cambio, sesiones cerradas y auditoria, de una vez', async () => {
    const u = await usuario('si');
    const sesion = await authService.login({ email: u.email, password: contrasenaInicial });
    expect((await request(app).get('/auth/me').set('Authorization', `Bearer ${sesion.token}`)).status).toBe(200);

    // Aunque la terminal tenga la fase 2 puesta, se escribe sal:hash, como el rescate.
    process.env.PASSWORD_HASH_FORMATO = 'scrypt';
    let r: Awaited<ReturnType<typeof orden>>;
    try {
      r = await orden([u.email], 'S\r');
    } finally {
      delete process.env.PASSWORD_HASH_FORMATO;
    }
    expect(r.codigo).toBe(SALIDA_ADMIN_GLOBAL.BIEN);

    // Nombre y host de la base antes de preguntar; la URL, nunca.
    const base = new URL(url);
    expect(r.antesDePreguntar).toContain(`«${base.pathname.slice(1)}» en ${base.host}`);
    expect(r.salida).not.toContain(url);

    const linea = r.lineas.find((l) => /^ {2}[A-Za-z0-9]{16}$/.test(l));
    expect(linea).toBeDefined();
    const nueva = (linea as string).trim();
    expect(r.salida.split(nueva).length - 1).toBe(1);

    const d = await prisma.user.findUniqueOrThrow({ where: { id: u.id } });
    expect(d.isGlobalAdmin).toBe(true);
    expect(d.passwordHash).not.toBe(hashInicial);
    expect(d.passwordHash).toMatch(/^[0-9a-f]{32}:[0-9a-f]{128}$/);
    expect(await verifyPassword(nueva, d.passwordHash)).toBe(true);
    expect(await verifyPassword(contrasenaInicial, d.passwordHash)).toBe(false);
    expect(d.debeCambiarContrasena).toBe(true);
    expect(d.contrasenaProvisionalHasta).not.toBeNull();

    expect((await request(app).get('/auth/me').set('Authorization', `Bearer ${sesion.token}`)).status).toBe(401);
    await expect(authService.refresh(sesion.refreshToken)).rejects.toMatchObject({ statusCode: 401 });

    const logs = await filas(u.id);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ userId: ACTOR_ADMIN_GLOBAL, resourceType: 'USUARIO', companyId: null });
    expect(logs[0].meta).toMatchObject({
      email: u.email,
      esAdminGlobal: true,
      contrasenaRestablecida: true,
      contrasenaProvisional: true,
      sesionesCerradas: true,
    });
    expect(JSON.stringify(logs)).not.toContain(nueva);
    expect(JSON.stringify(logs)).not.toContain(d.passwordHash);

    expect((await authService.login({ email: u.email, password: nueva })).user.debeCambiarContrasena).toBe(true);

    // Repetirlo no le echa: ya lo era, no se toca la contrasena ni se anota nada.
    const otra = await orden([u.email], 's');
    expect(otra.codigo).toBe(SALIDA_ADMIN_GLOBAL.BIEN);
    expect(otra.salida).toContain('Ya lo era');
    expect(otra.salida).toContain('scripts/rescatar-admin.ts');
    expect(otra.antesDePreguntar).toBeUndefined();
    expect((await prisma.user.findUniqueOrThrow({ where: { id: u.id } })).passwordHash).toBe(d.passwordHash);
    await expect(nombrarAdminGlobal(crearBd(url), u.email)).resolves.toMatchObject({ hecho: false, motivo: 'YA_LO_ERA' });
    expect(await filas(u.id)).toHaveLength(1);
  });

  it('con la fecha dada, la provisional caduca a los 7 dias, como en el rescate', async () => {
    const u = await usuario('fecha');
    const r = await nombrarAdminGlobal(crearBd(url), u.email, new Date('2026-12-21T10:00:00Z'));
    expect(r).toMatchObject({ hecho: true });
    const d = await prisma.user.findUniqueOrThrow({ where: { id: u.id } });
    expect(d.contrasenaProvisionalHasta?.toISOString()).toBe('2026-12-28T10:00:00.000Z');
  });

  it('si falla a mitad no queda nada a medias: ni marcado ni con la contrasena cambiada', async () => {
    const u = await usuario('mitad');
    await expect(nombrarAdminGlobal(conAuditoriaRota(), u.email)).rejects.toThrow('fallo forzado');
    const d = await prisma.user.findUniqueOrThrow({ where: { id: u.id } });
    expect(d).toMatchObject({ isGlobalAdmin: false, passwordHash: hashInicial, debeCambiarContrasena: false, contrasenaProvisionalHasta: null });
    expect(await filas(u.id)).toHaveLength(0);
    // Sigue entrando con la de siempre.
    await expect(authService.login({ email: u.email, password: contrasenaInicial })).resolves.toBeDefined();

    // Y por la orden completa: dice que no se ha completado y no ensena ninguna contrasena.
    const lineas: string[] = [];
    const codigo = await mainAdminGlobal([u.email], { DATABASE_URL: url }, { crearBd: conAuditoriaRota, escribir: (l) => lineas.push(l), preguntar: async () => 's' });
    expect(codigo).toBe(SALIDA_ADMIN_GLOBAL.ERROR);
    expect(lineas.some((l) => /^ {2}[A-Za-z0-9]{16}$/.test(l))).toBe(false);
    expect(lineas.join('\n')).not.toContain('fallo forzado');
    expect((await prisma.user.findUniqueOrThrow({ where: { id: u.id } })).isGlobalAdmin).toBe(false);

    // Quitar tampoco queda a medias.
    const a = await usuario('mitad-q', { isGlobalAdmin: true });
    await usuario('mitad-q2', { isGlobalAdmin: true });
    await expect(quitarAdminGlobal(conAuditoriaRota(), a.email)).rejects.toThrow('fallo forzado');
    expect((await prisma.user.findUniqueOrThrow({ where: { id: a.id } })).isGlobalAdmin).toBe(true);
  });

  it('--quitar: queda en la auditoria, no cambia la contrasena y protege al ultimo administrador', async () => {
    const a = await usuario('quitar', { isGlobalAdmin: true });
    await usuario('quitar-otro', { isGlobalAdmin: true });

    // Si en la base solo quedara el como administrador global activo, se niega.
    const real = crearBd(url);
    const soloEl = new Proxy(real, {
      get(objetivo, prop) {
        if (prop !== '$transaction') return Reflect.get(objetivo, prop);
        return (fn: (tx: unknown) => Promise<unknown>) =>
          objetivo.$transaction((tx) => fn(new Proxy(tx, { get: (t, p) => (p === '$queryRaw' ? async () => [{ id: a.id }] : Reflect.get(t, p)) })));
      },
    }) as PrismaClient;
    await expect(quitarAdminGlobal(soloEl, a.email)).resolves.toMatchObject({ hecho: false, motivo: 'ULTIMO_ADMIN' });
    expect((await prisma.user.findUniqueOrThrow({ where: { id: a.id } })).isGlobalAdmin).toBe(true);
    expect(await filas(a.id)).toHaveLength(0);

    const r = await orden([a.email, '--quitar'], 's');
    expect(r.codigo).toBe(SALIDA_ADMIN_GLOBAL.BIEN);
    expect(r.lineas.some((l) => /^ {2}[A-Za-z0-9]{16}$/.test(l))).toBe(false);
    const d = await prisma.user.findUniqueOrThrow({ where: { id: a.id } });
    expect(d).toMatchObject({ isGlobalAdmin: false, passwordHash: hashInicial, debeCambiarContrasena: false });
    const logs = await filas(a.id);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ userId: ACTOR_ADMIN_GLOBAL, resourceType: 'USUARIO' });
    expect(logs[0].meta).toMatchObject({ email: a.email, esAdminGlobal: false });
    expect(logs[0].meta).not.toHaveProperty('contrasenaRestablecida');

    // Quitar a quien no lo es: nada que hacer y nada anotado.
    const otra = await orden([a.email, '--quitar'], 's');
    expect(otra.salida).toContain('no hay nada que quitar');
    expect(await filas(a.id)).toHaveLength(1);
  });

  it('la provisional que pone el script no cuenta como «contraseña conocida por otro» al darle un acceso', async () => {
    const u = await usuario('acceso');
    const actor = await usuario('acceso-actor', { isGlobalAdmin: true });
    const empresa = await prisma.company.create({ data: { name: `D30 ${SUFIJO}`, fsBaseUrl: '', fsApiKeyEnc: '', isActive: true }, select: { id: true } });
    empresas.push(empresa.id);

    const nombrado = await nombrarAdminGlobal(crearBd(url), u.email);
    expect(nombrado).toMatchObject({ hecho: true });
    await expect(quitarAdminGlobal(crearBd(url), u.email)).resolves.toMatchObject({ hecho: true });
    const antes = await prisma.user.findUniqueOrThrow({ where: { id: u.id } });

    const r = await asignarRol(u.id, empresa.id, 'ventas', undefined, { restablecerSiAccesoNuevo: { actorId: actor.id } });
    expect(r.cambiado).toBe(true);
    expect(r).not.toHaveProperty('contrasenaProvisional');
    expect((await prisma.user.findUniqueOrThrow({ where: { id: u.id } })).passwordHash).toBe(antes.passwordHash);
  });

  /**
   * D30-R1: la proteccion del ultimo administrador con la consulta REAL (sin
   * falsear $queryRaw ni user.count). Las dos consultas miran TODOS los
   * administradores globales activos de la base, asi que el caso se aisla:
   * se comprueba que no hay ninguno ajeno a este fichero y se desactivan,
   * solo mientras dura, los que han dejado las pruebas de arriba. Al acabar
   * se reactivan; los usuarios creados aqui se borran en el afterAll.
   */
  async function sinOtrosAdministradores(caso: () => Promise<void>) {
    const ajenos = await prisma.user.count({ where: { isGlobalAdmin: true, isActive: true, id: { notIn: ids } } });
    if (ajenos !== 0) {
      throw new Error(`La base de pruebas tiene ${ajenos} administrador(es) global(es) activo(s) que no son de esta prueba: no se puede aislar el caso.`);
    }
    const apartados = (await prisma.user.findMany({ where: { id: { in: ids }, isGlobalAdmin: true, isActive: true }, select: { id: true } })).map((u) => u.id);
    await prisma.user.updateMany({ where: { id: { in: apartados } }, data: { isActive: false } });
    try {
      await caso();
    } finally {
      await prisma.user.updateMany({ where: { id: { in: apartados } }, data: { isActive: true } });
    }
  }

  it('--quitar (consulta real): con un solo administrador activo y otro DESACTIVADO se rechaza y no cambia nada', async () => {
    await sinOtrosAdministradores(async () => {
      const a = await usuario('unico', { isGlobalAdmin: true });
      const b = await usuario('unico-inactivo', { isGlobalAdmin: true, isActive: false });

      // El servicio, con su SELECT ... FOR UPDATE de verdad: el desactivado no cuenta.
      await expect(quitarAdminGlobal(crearBd(url), a.email)).resolves.toMatchObject({ hecho: false, motivo: 'ULTIMO_ADMIN' });

      // La orden completa: la comprobacion previa dice lo mismo y ni siquiera pregunta.
      const r = await orden([a.email, '--quitar'], 's');
      expect(r.codigo).toBe(SALIDA_ADMIN_GLOBAL.ERROR);
      expect(r.salida).toContain('Administradores globales activos ahora: 1');
      expect(r.salida).toContain('Es el único administrador global activo');
      expect(r.antesDePreguntar).toBeUndefined();

      const da = await prisma.user.findUniqueOrThrow({ where: { id: a.id } });
      expect(da).toMatchObject({ isGlobalAdmin: true, isActive: true, passwordHash: hashInicial });
      const dbInactivo = await prisma.user.findUniqueOrThrow({ where: { id: b.id } });
      expect(dbInactivo).toMatchObject({ isGlobalAdmin: true, isActive: false });
      expect(await filas(a.id)).toHaveLength(0);
      expect(await filas(b.id)).toHaveLength(0);
    });
  });

  it('--quitar (consulta real): con dos administradores activos se permite y queda la fila de auditoria', async () => {
    await sinOtrosAdministradores(async () => {
      const a = await usuario('dos-a', { isGlobalAdmin: true });
      const b = await usuario('dos-b', { isGlobalAdmin: true });

      const r = await orden([a.email, '--quitar'], 's');
      expect(r.salida).toContain('Administradores globales activos ahora: 2');
      expect(r.antesDePreguntar).toBeDefined();
      expect(r.codigo).toBe(SALIDA_ADMIN_GLOBAL.BIEN);
      expect(r.salida).toContain(`LISTO. ${a.email} ya no es administrador global.`);

      expect(await prisma.user.findUniqueOrThrow({ where: { id: a.id } })).toMatchObject({ isGlobalAdmin: false, isActive: true, passwordHash: hashInicial });
      const logs = await filas(a.id);
      expect(logs).toHaveLength(1);
      expect(logs[0]).toMatchObject({ userId: ACTOR_ADMIN_GLOBAL, resourceType: 'USUARIO', companyId: null });
      expect(logs[0].meta).toMatchObject({ email: a.email, esAdminGlobal: false, activo: true });

      // El que queda es ahora el unico: ya no se le puede quitar.
      await expect(quitarAdminGlobal(crearBd(url), b.email)).resolves.toMatchObject({ hecho: false, motivo: 'ULTIMO_ADMIN' });
      expect((await prisma.user.findUniqueOrThrow({ where: { id: b.id } })).isGlobalAdmin).toBe(true);
      expect(await filas(b.id)).toHaveLength(0);
    });
  });
});
