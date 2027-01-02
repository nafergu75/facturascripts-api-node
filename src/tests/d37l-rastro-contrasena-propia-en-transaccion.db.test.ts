/**
 * D37 (contraseña propia): el rastro de que un usuario cambia SU contraseña se graba DENTRO de la
 * transacción del cambio. Si el rastro no se puede grabar, sigue valiendo la de antes, la sesión
 * sigue abierta y el error llega al cliente; si se hace, deja exactamente una fila, sin ninguna de
 * las dos contraseñas.
 *
 * Antes el rastro lo escribía el controlador después de que el servicio ya había guardado, y
 * un fallo al escribirlo se callaba: la contraseña quedaba cambiada sin rastro.
 *
 * App REAL (token con su sesión). Necesita MySQL. Usuario inventado que se borra al acabar.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, jest } from '@jest/globals';
import { randomBytes } from 'crypto';
import request from 'supertest';
import { app } from '../app';
import { prisma } from '../config/database';
import * as auditoria from '../services/auditoria.service';
import { authService } from '../services/auth.service';
import { hashPassword } from '../utils/password';
import { BD_DE_PRUEBAS } from './b9-ayuda-ventas';

const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

const nuevaContrasena = () => randomBytes(18).toString('base64url');
const email = `d37l-propia-${Date.now()}${randomBytes(3).toString('hex')}@test.local`;
const ACTUAL = nuevaContrasena();
const NUEVA = nuevaContrasena();

let id = '';
let token = '';

/** El rastro dentro de la transacción no se puede grabar (la tabla de auditoría falla). */
function rastroCaido() {
  return jest.spyOn(auditoria, 'registrarAuditoriaEnTransaccion').mockRejectedValue(new Error('rastro caído') as never);
}
const rastro = () => prisma.auditLog.findMany({ where: { userId: id, action: 'CAMBIAR_CONTRASENA_PROPIA' } });
const cuenta = () =>
  prisma.user.findUniqueOrThrow({ where: { id }, select: { passwordHash: true, debeCambiarContrasena: true, contrasenaProvisionalHasta: true } });
const cambiar = (actual: string, nueva: string) =>
  request(app).post('/auth/cambiar-contrasena').set('Authorization', `Bearer ${token}`).send({ actual, nueva });

describeBd('D37: el rastro de cambiar la contraseña propia va dentro de la transacción del cambio', () => {
  beforeAll(async () => {
    // Con la provisional pendiente: es el primer cambio que hace todo el mundo.
    id = (await prisma.user.create({ data: { email, passwordHash: await hashPassword(ACTUAL), debeCambiarContrasena: true }, select: { id: true } })).id;
    token = (await authService.login({ email, password: ACTUAL })).token;
  }, 120_000);

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    if (!id) return;
    await prisma.auditLog.deleteMany({ where: { OR: [{ userId: id }, { resourceId: id }] } });
    await prisma.user.delete({ where: { id } });
  }, 120_000);

  it('si el rastro no se puede grabar, la contraseña no cambia y la sesión sigue valiendo', async () => {
    const antes = await cuenta();
    const espia = rastroCaido();
    const r = await cambiar(ACTUAL, NUEVA);
    expect(espia).toHaveBeenCalledTimes(1);
    expect(r.status).toBeGreaterThanOrEqual(500);
    expect(await cuenta()).toEqual(antes);
    expect(await rastro()).toHaveLength(0);
    // La de antes sigue entrando.
    expect((await authService.login({ email, password: ACTUAL })).user.id).toBe(id);
  }, 60_000);

  it('un cambio que no se hace (la actual no es) no deja fila', async () => {
    expect((await cambiar(nuevaContrasena(), NUEVA)).status).toBe(400);
    expect(await rastro()).toHaveLength(0);
  }, 60_000);

  it('con el rastro en pie cambia y deja una sola fila, sin ninguna contraseña', async () => {
    const r = await cambiar(ACTUAL, NUEVA);
    expect(r.status).toBe(200);
    expect(r.headers['cache-control']).toBe('no-store');
    expect(typeof r.body.data.token).toBe('string');
    expect(r.body.data.eraProvisional).toBeUndefined();
    expect((await cuenta()).debeCambiarContrasena).toBe(false);
    expect((await authService.login({ email, password: NUEVA })).user.id).toBe(id);
    const filas = await rastro();
    expect(filas).toHaveLength(1);
    expect(filas[0]).toMatchObject({ companyId: null, resourceType: 'USUARIO', resourceId: id });
    expect(filas[0].meta).toEqual({ eraProvisional: true });
  }, 60_000);

  it('dos cambios a la vez con la misma contraseña actual: uno entra, el otro es el 409 de siempre y queda una fila más', async () => {
    token = (await authService.login({ email, password: NUEVA })).token;
    const r = await Promise.all([cambiar(NUEVA, nuevaContrasena()), cambiar(NUEVA, nuevaContrasena())]);
    // El segundo puede llegar cuando su sesión ya no vale (401) o a la vez (409).
    const estados = r.map((x) => x.status).sort();
    expect(estados[0]).toBe(200);
    expect([401, 409, 400]).toContain(estados[1]);
    expect(await rastro()).toHaveLength(2);
  }, 60_000);
});
