/**
 * D37 (pieza de usuarios y empresas): el rastro de auditoría de dar de alta un usuario, darle
 * o quitarle una empresa, cambiarle el rol o los permisos, activarlo o desactivarlo,
 * restablecerle la contraseña y dar de alta, renombrar, activar o desactivar una empresa se graba
 * DENTRO de la transacción de la operación. Si el rastro no se puede grabar, la operación no
 * queda hecha; si se hace, deja exactamente una fila con la acción y el detalle de siempre,
 * y nunca la contraseña.
 *
 * Antes el rastro lo escribía el controlador después de que el servicio ya había confirmado
 * el cambio, y un fallo al escribirlo se callaba: el cambio quedaba hecho sin rastro.
 *
 * App REAL (token con su sesión y authorize), con empresas y usuarios propios que se borran
 * al acabar. Necesita MySQL. Los casos van en orden: cada uno parte de lo que dejó el anterior.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, jest } from '@jest/globals';
import { randomBytes } from 'crypto';
import request from 'supertest';
import { app } from '../app';
import { prisma } from '../config/database';
import { authService } from '../services/auth.service';
import * as auditoria from '../services/auditoria.service';
import { areasDePerfil } from '../services/rbac.service';
import { hashPassword } from '../utils/password';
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
const CONTRASENA = randomBytes(18).toString('base64url');
const correo = (nombre: string) => `d37c-${nombre}-${SUFIJO}@test.local`;

const como = (token: string) => ({
  get: (ruta: string) => request(app).get(ruta).set('Authorization', `Bearer ${token}`),
  post: (ruta: string, body: object = {}) => request(app).post(ruta).set('Authorization', `Bearer ${token}`).send(body),
  put: (ruta: string, body: object = {}) => request(app).put(ruta).set('Authorization', `Bearer ${token}`).send(body),
  patch: (ruta: string, body: object = {}) => request(app).patch(ruta).set('Authorization', `Bearer ${token}`).send(body),
  delete: (ruta: string) => request(app).delete(ruta).set('Authorization', `Bearer ${token}`),
});
type Cliente = ReturnType<typeof como>;

/** Empresa E (donde se hacen los cambios) y F (la otra empresa de la cuenta V). */
let E = '';
let F = '';
/** G: administrador global. A: administrador de E y de F. U y V: las cuentas que se tocan. */
let G = '';
let A = '';
let U = '';
let V = '';
let g: Cliente;
let a: Cliente;
/** Contraseñas provisionales que han salido en las respuestas: ninguna puede estar en el rastro. */
const provisionales: string[] = [];
/** Contraseñas escritas por el administrador: tampoco. */
const escritas: string[] = [];
const empresasCreadas: string[] = [];

/** El rastro dentro de la transacción no se puede grabar (la tabla de auditoría falla). */
function rastroCaido() {
  return jest.spyOn(auditoria, 'registrarAuditoriaEnTransaccion').mockRejectedValue(new Error('rastro caído') as never);
}
/** Filas del rastro de una acción escritas por `actor`. */
const rastro = (actor: string, accion: string) =>
  prisma.auditLog.findMany({ where: { userId: actor, action: accion }, orderBy: { timestamp: 'asc' } });
const acceso = (userId: string, companyId: string) =>
  prisma.membership.findUnique({ where: { userId_companyId: { userId, companyId } }, select: { role: true, permisosPersonalizados: true } });
const cuenta = (id: string) =>
  prisma.user.findUniqueOrThrow({ where: { id }, select: { passwordHash: true, debeCambiarContrasena: true, isActive: true, nombre: true } });

const VENTAS = areasDePerfil('ventas');
const CONTABLE = areasDePerfil('contable')!;
const A_MEDIDA = { ...CONTABLE, compras: 'ninguno' as const };

describeBd('D37: el rastro de usuarios y empresas va dentro de la transacción de la operación', () => {
  beforeAll(async () => {
    const hash = await hashPassword(CONTRASENA);
    E = (await prisma.company.create({ data: { name: `D37c E ${SUFIJO}`, fsBaseUrl: '', fsApiKeyEnc: '', isActive: true }, select: { id: true } })).id;
    F = (await prisma.company.create({ data: { name: `D37c F ${SUFIJO}`, fsBaseUrl: '', fsApiKeyEnc: '', isActive: true }, select: { id: true } })).id;
    G = (await prisma.user.create({ data: { email: correo('global'), passwordHash: hash, isGlobalAdmin: true }, select: { id: true } })).id;
    A = (
      await prisma.user.create({
        data: { email: correo('admin'), passwordHash: hash, memberships: { create: [{ companyId: E, role: 'admin' }, { companyId: F, role: 'admin' }] } },
        select: { id: true },
      })
    ).id;
    U = (await prisma.user.create({ data: { email: correo('u'), passwordHash: hash }, select: { id: true } })).id;
    V = (
      await prisma.user.create({
        data: { email: correo('v'), nombre: 'Vera Vidal', passwordHash: hash, memberships: { create: { companyId: F, role: 'ventas' } } },
        select: { id: true },
      })
    ).id;
    g = como((await authService.login({ email: correo('global'), password: CONTRASENA })).token);
    a = como((await authService.login({ email: correo('admin'), password: CONTRASENA })).token);
  }, 120_000);

  afterEach(() => {
    jest.restoreAllMocks();
  });

  // Nada de lo creado se queda en la base, y menos un administrador global activo.
  afterAll(async () => {
    if (!E) return;
    const usuarios = (await prisma.user.findMany({ where: { email: { endsWith: `-${SUFIJO}@test.local` } }, select: { id: true } })).map((u) => u.id);
    const empresas = [E, F, ...empresasCreadas];
    await prisma.user.updateMany({ where: { id: { in: usuarios } }, data: { isActive: false, isGlobalAdmin: false } });
    await prisma.auditLog.deleteMany({ where: { OR: [{ userId: { in: usuarios } }, { resourceId: { in: usuarios } }, { companyId: { in: empresas } }] } });
    await borrarEmpresas([...new Set(empresas)]);
    await prisma.user.deleteMany({ where: { id: { in: usuarios } } });
  }, 120_000);

  describe('panel del administrador global: usuarios', () => {
    const nuevo = correo('nuevo');
    const idDe = async (email: string) => (await prisma.user.findUnique({ where: { email }, select: { id: true } }))?.id ?? null;

    it('si el rastro no se puede grabar, el usuario no se crea', async () => {
      rastroCaido();
      const r = await g.post('/admin/usuarios', { email: nuevo, companyId: E, rol: 'ventas' });
      expect(r.status).toBeGreaterThanOrEqual(500);
      expect(await idDe(nuevo)).toBeNull();
      expect(await rastro(G, 'CREATE_USUARIO')).toHaveLength(0);
    }, 60_000);

    it('con el rastro en pie se crea y deja una sola fila, sin la contraseña', async () => {
      const r = await g.post('/admin/usuarios', { email: nuevo, companyId: E, rol: 'ventas' });
      expect(r.status).toBe(201);
      provisionales.push(r.body.data.contrasenaProvisional);
      expect(typeof r.body.data.contrasenaProvisional).toBe('string');
      const filas = await rastro(G, 'CREATE_USUARIO');
      expect(filas).toHaveLength(1);
      expect(filas[0]).toMatchObject({ companyId: E, resourceType: 'USUARIO', resourceId: r.body.data.id });
      expect(filas[0].meta).toEqual({
        email: nuevo,
        esAdminGlobal: false,
        contrasenaProvisional: true,
        contrasenaGenerada: true,
        empresas: [{ companyId: E, rol: 'ventas', personalizado: false, areas: VENTAS }],
      });
    }, 60_000);

    it('si el rastro no se puede grabar, no se le da la empresa ni se le restablece la contraseña', async () => {
      const antes = await cuenta(U);
      rastroCaido();
      const r = await g.put(`/admin/usuarios/${U}/empresas/${E}`, { rol: 'ventas' });
      expect(r.status).toBeGreaterThanOrEqual(500);
      expect(await acceso(U, E)).toBeNull();
      expect(await cuenta(U)).toEqual(antes);
      expect(await rastro(G, 'ASIGNAR_USUARIO_EMPRESA')).toHaveLength(0);
      expect(await rastro(G, 'UPDATE_USUARIO')).toHaveLength(0);
    }, 60_000);

    it('con el rastro en pie se le da la empresa: una fila del acceso y otra de la contraseña restablecida', async () => {
      const r = await g.put(`/admin/usuarios/${U}/empresas/${E}`, { rol: 'ventas' });
      expect(r.status).toBe(200);
      expect(r.body.data).toMatchObject({ rol: 'ventas', rolAnterior: null, cambiado: true });
      // AUT-02: la cuenta no tenía rastro de quién le puso la contraseña, así que se restablece.
      provisionales.push(r.body.data.contrasenaProvisional);
      expect(typeof r.body.data.contrasenaProvisional).toBe('string');
      const altas = await rastro(G, 'ASIGNAR_USUARIO_EMPRESA');
      expect(altas).toHaveLength(1);
      expect(altas[0]).toMatchObject({ companyId: E, resourceType: 'MEMBERSHIP', resourceId: U });
      expect(altas[0].meta).toEqual({ targetUserId: U, companyId: E, rol: 'ventas', personalizado: false, areas: VENTAS });
      const cambios = await rastro(G, 'UPDATE_USUARIO');
      expect(cambios).toHaveLength(1);
      expect(cambios[0]).toMatchObject({ companyId: E, resourceType: 'USUARIO', resourceId: U });
      expect(cambios[0].meta).toEqual({ email: correo('u'), contrasenaRestablecida: true, contrasenaProvisional: true, contrasenaGenerada: true });
    }, 60_000);

    it('si el rastro no se puede grabar, el rol no cambia', async () => {
      rastroCaido();
      const r = await g.put(`/admin/usuarios/${U}/empresas/${E}`, { rol: 'contable' });
      expect(r.status).toBeGreaterThanOrEqual(500);
      expect(String((await acceso(U, E))?.role)).toBe('ventas');
      expect(await rastro(G, 'CAMBIAR_ROL_EMPRESA')).toHaveLength(0);
    }, 60_000);

    it('con el rastro en pie el rol cambia y deja una sola fila, con el rol anterior', async () => {
      const r = await g.put(`/admin/usuarios/${U}/empresas/${E}`, { rol: 'contable' });
      expect(r.status).toBe(200);
      expect(String((await acceso(U, E))?.role)).toBe('contable');
      const filas = await rastro(G, 'CAMBIAR_ROL_EMPRESA');
      expect(filas).toHaveLength(1);
      expect(filas[0]).toMatchObject({ companyId: E, resourceType: 'MEMBERSHIP', resourceId: U });
      expect(filas[0].meta).toEqual({
        targetUserId: U,
        companyId: E,
        rol: 'contable',
        personalizado: false,
        areas: CONTABLE,
        rolAnterior: 'ventas',
        areasAnteriores: VENTAS,
      });
    }, 60_000);

    it('si el rastro no se puede grabar, los permisos a medida no se guardan', async () => {
      rastroCaido();
      const r = await g.put(`/admin/usuarios/${U}/empresas/${E}`, { rol: 'contable', areas: A_MEDIDA });
      expect(r.status).toBeGreaterThanOrEqual(500);
      expect((await acceso(U, E))?.permisosPersonalizados).toBeNull();
      expect(await rastro(G, 'CAMBIAR_PERMISOS_EMPRESA')).toHaveLength(0);
    }, 60_000);

    it('con el rastro en pie los permisos a medida se guardan y dejan una sola fila', async () => {
      const r = await g.put(`/admin/usuarios/${U}/empresas/${E}`, { rol: 'contable', areas: A_MEDIDA });
      expect(r.status).toBe(200);
      expect((await acceso(U, E))?.permisosPersonalizados).not.toBeNull();
      const filas = await rastro(G, 'CAMBIAR_PERMISOS_EMPRESA');
      expect(filas).toHaveLength(1);
      expect(filas[0].meta).toEqual({
        targetUserId: U,
        companyId: E,
        rol: 'contable',
        personalizado: true,
        areas: A_MEDIDA,
        personalizadoAntes: false,
        areasAnteriores: CONTABLE,
      });
    }, 60_000);

    it('guardar lo mismo no cambia nada y no deja ninguna fila', async () => {
      const antes = await prisma.auditLog.count({ where: { userId: G } });
      const r = await g.put(`/admin/usuarios/${U}/empresas/${E}`, { rol: 'contable', areas: A_MEDIDA });
      expect(r.status).toBe(200);
      expect(r.body.data.cambiado).toBe(false);
      expect(await prisma.auditLog.count({ where: { userId: G } })).toBe(antes);
    }, 60_000);

    it('si el rastro no se puede grabar, el usuario no se desactiva ni se le restablece la contraseña', async () => {
      const antes = await cuenta(U);
      rastroCaido();
      expect((await g.patch(`/admin/usuarios/${U}`, { activo: false })).status).toBeGreaterThanOrEqual(500);
      expect((await g.patch(`/admin/usuarios/${U}`, { restablecerContrasena: true })).status).toBeGreaterThanOrEqual(500);
      expect(await cuenta(U)).toEqual(antes);
      expect(antes.isActive).toBe(true);
      // Sigue solo la fila de cuando se le dio la empresa.
      expect(await rastro(G, 'UPDATE_USUARIO')).toHaveLength(1);
    }, 60_000);

    it('con el rastro en pie desactivar, activar y restablecer dejan una fila cada uno', async () => {
      const antes = await cuenta(U);
      expect((await g.patch(`/admin/usuarios/${U}`, { activo: false })).status).toBe(200);
      expect((await cuenta(U)).isActive).toBe(false);
      expect((await g.patch(`/admin/usuarios/${U}`, { activo: true })).status).toBe(200);
      const r = await g.patch(`/admin/usuarios/${U}`, { restablecerContrasena: true });
      expect(r.status).toBe(200);
      provisionales.push(r.body.data.contrasenaProvisional);
      expect((await cuenta(U)).passwordHash).not.toBe(antes.passwordHash);
      const filas = (await rastro(G, 'UPDATE_USUARIO')).slice(1);
      expect(filas).toHaveLength(3);
      for (const f of filas) expect(f).toMatchObject({ companyId: null, resourceType: 'USUARIO', resourceId: U });
      expect(filas.map((f) => f.meta)).toEqual(
        expect.arrayContaining([
          { email: correo('u'), activo: false },
          { email: correo('u'), activo: true },
          { email: correo('u'), contrasenaRestablecida: true, contrasenaProvisional: true, contrasenaGenerada: true },
        ]),
      );
    }, 60_000);

    it('si el rastro no se puede grabar, no se le quita la empresa', async () => {
      rastroCaido();
      const r = await g.delete(`/admin/usuarios/${U}/empresas/${E}`);
      expect(r.status).toBeGreaterThanOrEqual(500);
      expect(await acceso(U, E)).not.toBeNull();
      expect(await rastro(G, 'QUITAR_USUARIO_EMPRESA')).toHaveLength(0);
    }, 60_000);

    it('con el rastro en pie se le quita la empresa y deja una sola fila', async () => {
      const r = await g.delete(`/admin/usuarios/${U}/empresas/${E}`);
      expect(r.status).toBe(200);
      expect(await acceso(U, E)).toBeNull();
      const filas = await rastro(G, 'QUITAR_USUARIO_EMPRESA');
      expect(filas).toHaveLength(1);
      expect(filas[0]).toMatchObject({ companyId: E, resourceType: 'MEMBERSHIP', resourceId: U });
      expect(filas[0].meta).toEqual({ targetUserId: U, companyId: E, rolAnterior: 'contable', personalizadoAntes: true });
    }, 60_000);

    const esGlobal = async (id: string) => (await prisma.user.findUniqueOrThrow({ where: { id }, select: { isGlobalAdmin: true } })).isGlobalAdmin;
    /** Las filas UPDATE_USUARIO que añade `hacer` (las de antes no cuentan). */
    const filasNuevas = async (hacer: () => Promise<void>) => {
      const previas = new Set((await rastro(G, 'UPDATE_USUARIO')).map((f) => f.id));
      await hacer();
      return (await rastro(G, 'UPDATE_USUARIO')).filter((f) => !previas.has(f.id));
    };

    it('dar el modo administrador global: sin rastro no se da; con él, deja una sola fila', async () => {
      const antes = await cuenta(U);
      const sinRastro = await filasNuevas(async () => {
        rastroCaido();
        expect((await g.patch(`/admin/usuarios/${U}`, { esAdminGlobal: true })).status).toBeGreaterThanOrEqual(500);
        jest.restoreAllMocks();
      });
      expect(sinRastro).toHaveLength(0);
      expect(await esGlobal(U)).toBe(false);
      expect(await cuenta(U)).toEqual(antes);

      const filas = await filasNuevas(async () => {
        const r = await g.patch(`/admin/usuarios/${U}`, { esAdminGlobal: true });
        expect(r.status).toBe(200);
        // AUT-02: dar el modo restablece la contraseña en el mismo acto.
        expect(typeof r.body.data.contrasenaProvisional).toBe('string');
        provisionales.push(r.body.data.contrasenaProvisional);
      });
      expect(await esGlobal(U)).toBe(true);
      expect(filas).toHaveLength(1);
      expect(filas[0]).toMatchObject({ companyId: null, resourceType: 'USUARIO', resourceId: U });
      expect(filas[0].meta).toEqual({
        email: correo('u'),
        esAdminGlobal: true,
        contrasenaRestablecida: true,
        contrasenaProvisional: true,
        contrasenaGenerada: true,
      });
    }, 60_000);

    it('quitar el modo administrador global: sin rastro no se quita; con él, deja una sola fila', async () => {
      const sinRastro = await filasNuevas(async () => {
        rastroCaido();
        expect((await g.patch(`/admin/usuarios/${U}`, { esAdminGlobal: false })).status).toBeGreaterThanOrEqual(500);
        jest.restoreAllMocks();
      });
      expect(sinRastro).toHaveLength(0);
      expect(await esGlobal(U)).toBe(true);

      const filas = await filasNuevas(async () => {
        expect((await g.patch(`/admin/usuarios/${U}`, { esAdminGlobal: false })).status).toBe(200);
      });
      expect(await esGlobal(U)).toBe(false);
      expect(filas).toHaveLength(1);
      expect(filas[0]).toMatchObject({ companyId: null, resourceType: 'USUARIO', resourceId: U });
      expect(filas[0].meta).toEqual({ email: correo('u'), esAdminGlobal: false });
    }, 60_000);

    it('una contraseña escrita por el administrador no aparece en el detalle, ni al crear ni al cambiarla', async () => {
      const alCrear = randomBytes(18).toString('base64url');
      const alCambiar = randomBytes(18).toString('base64url');
      escritas.push(alCrear, alCambiar);
      const email = correo('escrita');

      const alta = await g.post('/admin/usuarios', { email, password: alCrear });
      expect(alta.status).toBe(201);
      const id: string = alta.body.data.id;
      const creada = (await rastro(G, 'CREATE_USUARIO')).filter((f) => f.resourceId === id);
      expect(creada).toHaveLength(1);
      expect(creada[0].meta).toEqual({ email, esAdminGlobal: false, contrasenaProvisional: true, contrasenaGenerada: false, empresas: [] });

      const antes = await cuenta(id);
      const filas = await filasNuevas(async () => {
        expect((await g.patch(`/admin/usuarios/${id}`, { nuevaContrasena: alCambiar })).status).toBe(200);
      });
      expect((await cuenta(id)).passwordHash).not.toBe(antes.passwordHash);
      expect(filas).toHaveLength(1);
      expect(filas[0].meta).toEqual({ email, contrasenaRestablecida: true, contrasenaProvisional: true });
      for (const c of escritas) expect(JSON.stringify([...creada, ...filas])).not.toContain(c);
    }, 60_000);
  });

  describe('panel del administrador global: empresas', () => {
    // Empresa propia de este bloque: desactivarla no estorba a los demás casos.
    let nueva = '';
    const empresa = (id: string) => prisma.company.findUniqueOrThrow({ where: { id }, select: { name: true, isActive: true } });

    beforeAll(async () => {
      nueva = (await prisma.company.create({ data: { name: `D37c N ${SUFIJO}`, fsBaseUrl: '', fsApiKeyEnc: '', isActive: true }, select: { id: true } })).id;
      empresasCreadas.push(nueva);
    });

    it('si el rastro no se puede grabar, la empresa no se desactiva ni se renombra', async () => {
      const antes = await empresa(nueva);
      rastroCaido();
      expect((await g.patch(`/admin/empresas/${nueva}`, { activa: false })).status).toBeGreaterThanOrEqual(500);
      expect((await g.patch(`/admin/empresas/${nueva}`, { nombre: 'Otro nombre' })).status).toBeGreaterThanOrEqual(500);
      expect(await empresa(nueva)).toEqual(antes);
      expect(antes.isActive).toBe(true);
      expect(await rastro(G, 'UPDATE_EMPRESA')).toHaveLength(0);
    }, 60_000);

    it('con el rastro en pie se desactiva y deja una sola fila, con el antes y el después', async () => {
      const antes = await empresa(nueva);
      const r = await g.patch(`/admin/empresas/${nueva}`, { activa: false });
      expect(r.status).toBe(200);
      expect(r.body.data).toMatchObject({ id: nueva, activa: false });
      expect((await empresa(nueva)).isActive).toBe(false);
      const filas = await rastro(G, 'UPDATE_EMPRESA');
      expect(filas).toHaveLength(1);
      expect(filas[0]).toMatchObject({ companyId: nueva, resourceType: 'EMPRESA', resourceId: nueva });
      expect(filas[0].meta).toEqual({ antes: { nombre: antes.name, activa: true }, despues: { nombre: antes.name, activa: false } });
    }, 60_000);

    it('con el rastro en pie renombrar y reactivar dejan una fila cada uno', async () => {
      const viejo = (await empresa(nueva)).name;
      const nombre = `D37c N2 ${SUFIJO}`;
      const previas = new Set((await rastro(G, 'UPDATE_EMPRESA')).map((f) => f.id));
      const nuevas = async () => (await rastro(G, 'UPDATE_EMPRESA')).filter((f) => !previas.has(f.id));

      expect((await g.patch(`/admin/empresas/${nueva}`, { nombre })).status).toBe(200);
      const renombrada = await nuevas();
      expect(renombrada).toHaveLength(1);
      expect(renombrada[0]).toMatchObject({ companyId: nueva, resourceType: 'EMPRESA', resourceId: nueva });
      expect(renombrada[0].meta).toEqual({ antes: { nombre: viejo, activa: false }, despues: { nombre, activa: false } });

      expect((await g.patch(`/admin/empresas/${nueva}`, { activa: true })).status).toBe(200);
      expect(await empresa(nueva)).toEqual({ name: nombre, isActive: true });
      const reactivada = (await nuevas()).filter((f) => f.id !== renombrada[0].id);
      expect(reactivada).toHaveLength(1);
      expect(reactivada[0]).toMatchObject({ companyId: nueva, resourceType: 'EMPRESA', resourceId: nueva });
      expect(reactivada[0].meta).toEqual({ antes: { nombre, activa: false }, despues: { nombre, activa: true } });
    }, 60_000);

    describe('alta de empresa', () => {
      const nombre = `D37c Alta ${SUFIJO}`;
      const nif = `ICE${String(Date.now()).padStart(15, '0')}`;
      const pedido = {
        nombre,
        datos: {
          denominacion: `D37c Alta SARL ${SUFIJO}`,
          tipoSociedad: 'OTRA',
          pais: 'MA',
          nif,
          domicilioSocial: 'Bd de Prueba 10',
          codigoPostal: '20000',
          municipio: 'Casablanca',
        },
      };
      /** Las empresas con ese nombre; se apuntan para borrarlas aunque la prueba falle. */
      const conEseNombre = async () => {
        const ids = (await prisma.company.findMany({ where: { name: nombre }, select: { id: true } })).map((c) => c.id);
        empresasCreadas.push(...ids);
        return ids;
      };

      it('si el rastro no se puede grabar, la empresa no se crea ni quedan sus datos legales', async () => {
        rastroCaido();
        const r = await g.post('/admin/empresas', pedido);
        expect(await conEseNombre()).toHaveLength(0);
        expect(r.status).toBeGreaterThanOrEqual(500);
        expect(await prisma.legalConfig.count({ where: { nif } })).toBe(0);
        expect(await prisma.membership.count({ where: { userId: G } })).toBe(0);
        expect(await rastro(G, 'CREATE_EMPRESA')).toHaveLength(0);
      }, 60_000);

      it('con el rastro en pie se crea y deja una sola fila, con el detalle de siempre', async () => {
        const r = await g.post('/admin/empresas', pedido);
        const ids = await conEseNombre();
        expect(r.status).toBe(201);
        expect(ids).toEqual([r.body.data.id]);
        const filas = await rastro(G, 'CREATE_EMPRESA');
        expect(filas).toHaveLength(1);
        expect(filas[0]).toMatchObject({ companyId: ids[0], resourceType: 'EMPRESA', resourceId: ids[0] });
        expect(filas[0].meta).toEqual({
          nombre,
          codigo: null,
          denominacion: pedido.datos.denominacion,
          nif,
          pais: 'MA',
          primerEjercicio: r.body.data.primerEjercicio,
          pendientes: r.body.data.pendientes,
        });
      }, 60_000);
    });
  });

  describe('Configuración > Usuarios, con el administrador de la empresa', () => {
    const nuevo = correo('nuevo2');
    const R = () => `/companies/${E}/usuarios`;

    it('si el rastro no se puede grabar, el usuario nuevo no se crea', async () => {
      rastroCaido();
      const r = await a.post(R(), { email: nuevo, nombre: 'Nora Nuevo', rol: 'ventas' });
      expect(r.status).toBeGreaterThanOrEqual(500);
      expect(await prisma.user.count({ where: { email: nuevo } })).toBe(0);
      expect(await rastro(A, 'CREATE_USUARIO')).toHaveLength(0);
    }, 60_000);

    it('con el rastro en pie se crea y deja una sola fila, con la empresa', async () => {
      const r = await a.post(R(), { email: nuevo, nombre: 'Nora Nuevo', rol: 'ventas' });
      expect(r.status).toBe(201);
      provisionales.push(r.body.data.contrasenaProvisional);
      const filas = await rastro(A, 'CREATE_USUARIO');
      expect(filas).toHaveLength(1);
      expect(filas[0]).toMatchObject({ companyId: E, resourceType: 'USUARIO', resourceId: r.body.data.usuario.userId });
      expect(filas[0].meta).toEqual({
        email: nuevo,
        esAdminGlobal: false,
        contrasenaProvisional: true,
        contrasenaGenerada: true,
        empresas: [{ companyId: E, rol: 'ventas', personalizado: false, areas: VENTAS }],
      });
    }, 60_000);

    it('si el rastro no se puede grabar, a la cuenta que ya existía no se le da el acceso', async () => {
      const antes = await cuenta(V);
      rastroCaido();
      const r = await a.post(R(), { email: correo('v'), rol: 'ventas' });
      expect(r.status).toBeGreaterThanOrEqual(500);
      expect(await acceso(V, E)).toBeNull();
      expect(await cuenta(V)).toEqual(antes);
      expect(await rastro(A, 'ASIGNAR_USUARIO_EMPRESA')).toHaveLength(0);
      expect(await rastro(A, 'UPDATE_USUARIO')).toHaveLength(0);
    }, 60_000);

    it('con el rastro en pie se le da el acceso: una fila del acceso y otra de la contraseña restablecida', async () => {
      const r = await a.post(R(), { email: correo('v'), rol: 'ventas' });
      expect(r.status).toBe(200);
      provisionales.push(r.body.data.contrasenaProvisional);
      expect(typeof r.body.data.contrasenaProvisional).toBe('string');
      const altas = await rastro(A, 'ASIGNAR_USUARIO_EMPRESA');
      expect(altas).toHaveLength(1);
      expect(altas[0]).toMatchObject({ companyId: E, resourceType: 'MEMBERSHIP', resourceId: V });
      expect(altas[0].meta).toEqual({ targetUserId: V, companyId: E, rol: 'ventas', personalizado: false, areas: VENTAS });
      const cambios = await rastro(A, 'UPDATE_USUARIO');
      expect(cambios).toHaveLength(1);
      expect(cambios[0]).toMatchObject({ companyId: E, resourceId: V });
      expect(cambios[0].meta).toEqual({ email: correo('v'), contrasenaRestablecida: true, contrasenaProvisional: true, contrasenaGenerada: true });
    }, 60_000);

    it('si el rastro no se puede grabar, «Editar acceso» no cambia el rol ni el nombre', async () => {
      rastroCaido();
      const r = await a.put(`${R()}/${V}`, { rol: 'contable', nombre: 'Vera Vidal Ruiz' });
      expect(r.status).toBeGreaterThanOrEqual(500);
      expect(String((await acceso(V, E))?.role)).toBe('ventas');
      expect((await cuenta(V)).nombre).toBe('Vera Vidal');
      expect(await rastro(A, 'CAMBIAR_ROL_EMPRESA')).toHaveLength(0);
      expect(await rastro(A, 'UPDATE_USUARIO')).toHaveLength(1);
    }, 60_000);

    it('con el rastro en pie «Editar acceso» deja una fila del rol y otra del nombre', async () => {
      const r = await a.put(`${R()}/${V}`, { rol: 'contable', nombre: 'Vera Vidal Ruiz' });
      expect(r.status).toBe(200);
      expect(r.body.data.cambiado).toBe(true);
      const roles = await rastro(A, 'CAMBIAR_ROL_EMPRESA');
      expect(roles).toHaveLength(1);
      expect(roles[0].meta).toMatchObject({ targetUserId: V, companyId: E, rol: 'contable', rolAnterior: 'ventas' });
      const cambios = await rastro(A, 'UPDATE_USUARIO');
      expect(cambios).toHaveLength(2);
      expect(cambios[1]).toMatchObject({ companyId: E, resourceId: V });
      expect(cambios[1].meta).toEqual({ email: correo('v'), nombre: 'Vera Vidal Ruiz' });
    }, 60_000);

    it('si el rastro no se puede grabar, no se le pone una contraseña provisional nueva', async () => {
      const antes = await cuenta(V);
      rastroCaido();
      const r = await a.post(`${R()}/${V}/contrasena-provisional`);
      expect(r.status).toBeGreaterThanOrEqual(500);
      expect(await cuenta(V)).toEqual(antes);
      expect(await rastro(A, 'UPDATE_USUARIO')).toHaveLength(2);
    }, 60_000);

    it('con el rastro en pie la contraseña provisional nueva deja una sola fila, con la empresa', async () => {
      const antes = await cuenta(V);
      const r = await a.post(`${R()}/${V}/contrasena-provisional`);
      expect(r.status).toBe(200);
      provisionales.push(r.body.data.contrasenaProvisional);
      expect((await cuenta(V)).passwordHash).not.toBe(antes.passwordHash);
      const cambios = await rastro(A, 'UPDATE_USUARIO');
      expect(cambios).toHaveLength(3);
      expect(cambios[2]).toMatchObject({ companyId: E, resourceId: V });
      expect(cambios[2].meta).toEqual({ email: correo('v'), contrasenaRestablecida: true, contrasenaProvisional: true, contrasenaGenerada: true });
    }, 60_000);

    it('si el rastro no se puede grabar, no se le quita el acceso', async () => {
      rastroCaido();
      const r = await a.delete(`${R()}/${V}`);
      expect(r.status).toBeGreaterThanOrEqual(500);
      expect(await acceso(V, E)).not.toBeNull();
      expect(await rastro(A, 'QUITAR_USUARIO_EMPRESA')).toHaveLength(0);
    }, 60_000);

    it('con el rastro en pie se le quita el acceso y deja una sola fila', async () => {
      const r = await a.delete(`${R()}/${V}`);
      expect(r.status).toBe(200);
      expect(await acceso(V, E)).toBeNull();
      const filas = await rastro(A, 'QUITAR_USUARIO_EMPRESA');
      expect(filas).toHaveLength(1);
      expect(filas[0]).toMatchObject({ companyId: E, resourceType: 'MEMBERSHIP', resourceId: V });
      expect(filas[0].meta).toEqual({ targetUserId: V, companyId: E, rolAnterior: 'contable', personalizadoAntes: false });
    }, 60_000);
  });

  it('ninguna fila del rastro lleva una contraseña', async () => {
    const filas = await prisma.auditLog.findMany({ where: { userId: { in: [G, A] } } });
    const todo = JSON.stringify(filas);
    expect(provisionales.filter((p) => typeof p === 'string').length).toBeGreaterThanOrEqual(6);
    expect(escritas).toHaveLength(2);
    for (const p of [...provisionales, ...escritas]) expect(todo).not.toContain(p);
    expect(todo).not.toContain(CONTRASENA);
  }, 60_000);
});
