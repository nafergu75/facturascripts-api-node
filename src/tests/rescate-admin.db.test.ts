/**
 * AUT-15: rescate de un administrador que ha perdido la contrasena
 * (scripts/rescatar-admin.ts -> services/rescateAdmin.service.ts).
 *
 * Las partes sin base corren siempre; las de BD solo en CI o contra una base
 * local. Las contrasenas se generan en cada ejecucion y al terminar se borra
 * lo creado.
 */
import { describe, it, expect, beforeAll, afterAll, jest } from '@jest/globals';
import { randomBytes } from 'crypto';
import { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { app } from '../app';
import { prisma } from '../config/database';
import { authService } from '../services/auth.service';
import { hashPassword, verifyPassword } from '../utils/password';
import { ACCION_RESCATE, ACTOR_RESCATE, hostDeLaBd, leerArgumentos, main, rescatarUsuario, SALIDA_RESCATE } from '../services/rescateAdmin.service';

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

describe('rescate de administrador: argumentos y servidor de la base', () => {
  it('lee el correo (normalizado) y --confirmar', () => {
    expect(leerArgumentos(['  Admin@Ejemplo.TEST ', '--confirmar'])).toEqual({ correo: 'admin@ejemplo.test', confirmar: true });
    expect(leerArgumentos(['admin@ejemplo.test'])).toEqual({ correo: 'admin@ejemplo.test', confirmar: false });
  });

  it('rechaza sin correo, con dos, con opciones desconocidas o con un correo raro', () => {
    expect(typeof leerArgumentos([])).toBe('string');
    expect(typeof leerArgumentos(['--confirmar'])).toBe('string');
    expect(typeof leerArgumentos(['a@b.test', 'c@d.test'])).toBe('string');
    expect(typeof leerArgumentos(['a@b.test', '--si'])).toBe('string');
    expect(typeof leerArgumentos(['no-es-un-correo'])).toBe('string');
  });

  it('del DATABASE_URL solo ensena el servidor, nunca usuario ni contrasena', () => {
    const clave = randomBytes(12).toString('hex');
    const url = `mysql://usuario-sintetico:${clave}@bd.ejemplo.test:4000/base?sslaccept=strict`;
    expect(hostDeLaBd(url)).toBe('bd.ejemplo.test');
    expect(hostDeLaBd(url)).not.toContain(clave);
    expect(hostDeLaBd(undefined)).toBe('(sin DATABASE_URL)');
    expect(hostDeLaBd(`no-es-url ${clave}`)).toBe('(URL ilegible)');
  });

  it('sin DATABASE_URL explicita no hace nada (no la coge sola de un .env)', async () => {
    const lineas: string[] = [];
    const crearBd = jest.fn();
    const codigo = await main(['a@b.test', '--confirmar'], {}, { escribir: (l) => lineas.push(l), crearBd: crearBd as never });
    expect(codigo).toBe(SALIDA_RESCATE.USO);
    expect(crearBd).not.toHaveBeenCalled();
  });
});

describeBd('rescate de administrador (BD real)', () => {
  const email = `rescate-${SUFIJO}@test.local`;
  const contrasenaInicial = randomBytes(18).toString('base64url');
  let userId: string;
  const clientes: PrismaClient[] = [];
  const crearBd = (url: string) => {
    const c = new PrismaClient({ datasources: { db: { url } }, log: [] });
    clientes.push(c);
    return c;
  };
  const url = process.env.DATABASE_URL as string;

  beforeAll(async () => {
    const u = await prisma.user.create({
      data: { email, passwordHash: await hashPassword(contrasenaInicial), isGlobalAdmin: true },
      select: { id: true },
    });
    userId = u.id;
  });

  afterAll(async () => {
    await prisma.auditLog.deleteMany({ where: { OR: [{ userId }, { resourceId: userId }] } });
    await prisma.revokedToken.deleteMany({ where: { userId } });
    await prisma.user.deleteMany({ where: { id: userId } });
    await Promise.all(clientes.map((c) => c.$disconnect().catch(() => undefined)));
  });

  it('sin --confirmar: ensena el servidor y el usuario, y no cambia nada', async () => {
    const antes = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
    const lineas: string[] = [];
    const codigo = await main([email.toUpperCase()], { DATABASE_URL: url }, { crearBd, escribir: (l) => lineas.push(l) });
    expect(codigo).toBe(SALIDA_RESCATE.USO);
    const salida = lineas.join('\n');
    expect(salida).toContain(`servidor ${new URL(url).hostname}`);
    expect(salida).toContain(email);
    expect(salida).toContain('No se ha cambiado nada');
    expect(salida).not.toContain(url);
    const despues = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
    expect(despues.passwordHash).toBe(antes.passwordHash);
    expect(despues.debeCambiarContrasena).toBe(false);
    expect(await prisma.auditLog.count({ where: { resourceId: userId, action: ACCION_RESCATE } })).toBe(0);
  });

  it('se niega si el correo no tiene usuario', async () => {
    const lineas: string[] = [];
    const codigo = await main([`nadie-${SUFIJO}@test.local`, '--confirmar'], { DATABASE_URL: url }, { crearBd, escribir: (l) => lineas.push(l) });
    expect(codigo).toBe(SALIDA_RESCATE.ERROR);
    expect(lineas.join('\n')).toContain('No hay ningún usuario');
    await expect(rescatarUsuario(crearBd(url), `nadie-${SUFIJO}@test.local`)).resolves.toBeNull();
  });

  it('con --confirmar: contrasena provisional nueva, sesiones cerradas, auditoria y se ensena una sola vez', async () => {
    // Una sesion abierta con la contrasena de antes (token de acceso y de refresco).
    const sesion = await authService.login({ email, password: contrasenaInicial });
    expect((await request(app).get('/auth/me').set('Authorization', `Bearer ${sesion.token}`)).status).toBe(200);

    const ahora = new Date('2026-12-21T10:00:00Z');
    const lineas: string[] = [];
    // Aunque la terminal tenga la fase 2 puesta, el rescate escribe sal:hash (lo entiende cualquier version).
    process.env.PASSWORD_HASH_FORMATO = 'scrypt';
    let codigo: number;
    try {
      codigo = await main([email, '--confirmar'], { DATABASE_URL: url }, { crearBd, escribir: (l) => lineas.push(l), ahora });
    } finally {
      delete process.env.PASSWORD_HASH_FORMATO;
    }
    expect(codigo).toBe(SALIDA_RESCATE.BIEN);

    // La contrasena sale en la consola exactamente una vez.
    const salida = lineas.join('\n');
    const linea = lineas.find((l) => /^ {2}[A-Za-z0-9]{16}$/.test(l));
    expect(linea).toBeDefined();
    const nueva = (linea as string).trim();
    expect(salida.split(nueva).length - 1).toBe(1);
    expect(salida).not.toContain(url);

    // Hash de la fase vigente (fase 1 de AUT-10: sal:hash, el que entiende
    // tambien el codigo anterior), provisional y con caducidad de 7 dias.
    const u = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
    expect(u.passwordHash).toMatch(/^[0-9a-f]{32}:[0-9a-f]{128}$/);
    expect(await verifyPassword(nueva, u.passwordHash)).toBe(true);
    expect(await verifyPassword(contrasenaInicial, u.passwordHash)).toBe(false);
    expect(u.debeCambiarContrasena).toBe(true);
    expect(u.contrasenaProvisionalHasta?.toISOString()).toBe('2026-12-28T10:00:00.000Z');
    expect(u.isGlobalAdmin).toBe(true);
    expect(u.isActive).toBe(true);

    // Las sesiones de antes ya no valen: ni el token de acceso ni el de refresco.
    expect((await request(app).get('/auth/me').set('Authorization', `Bearer ${sesion.token}`)).status).toBe(401);
    await expect(authService.refresh(sesion.refreshToken)).rejects.toMatchObject({ statusCode: 401 });

    // Auditoria: quien (el script), sobre quien y que; nunca la contrasena ni el hash.
    const log = await prisma.auditLog.findFirst({ where: { resourceId: userId, action: ACCION_RESCATE } });
    expect(log).toMatchObject({ userId: ACTOR_RESCATE, resourceType: 'USUARIO' });
    expect(log?.meta).toMatchObject({ email, contrasenaRestablecida: true, contrasenaProvisional: true, sesionesCerradas: true, esAdminGlobal: true });
    expect(JSON.stringify(log)).not.toContain(nueva);
    expect(JSON.stringify(log)).not.toContain(u.passwordHash);

    // Con la nueva se entra, pero solo para cambiarla. Se fija el reloj real:
    // la caducidad de arriba se calculo con una fecha fija.
    await prisma.user.update({ where: { id: userId }, data: { contrasenaProvisionalHasta: new Date(Date.now() + 60_000) } });
    const login = await authService.login({ email, password: nueva });
    expect(login.user.debeCambiarContrasena).toBe(true);
  });
});
