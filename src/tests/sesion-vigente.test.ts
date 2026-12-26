// Lo que dice el token (dura 24 h) frente a lo que dice la BD ahora.
//
// Regresion: companyScope y authorize se fiaban de las empresas, los roles y el
// modo administrador guardados en el token. Quitar un acceso, desactivar a un
// usuario o quitarle el modo administrador no surtia efecto hasta que el token
// caducaba; dar un acceso nuevo no servia hasta volver a entrar; las rutas
// antiguas /users (ya retiradas) se saltaban las protecciones del panel, y restablecer la
// contrasena no echaba a quien ya hubiera entrado con ella.
jest.mock('../config/database', () => ({
  prisma: {
    user: { findUnique: jest.fn(), findMany: jest.fn(async () => []), count: jest.fn(async () => 0) },
    company: {
      findUnique: jest.fn(async ({ where }: { where: { id: string } }) => ({ id: where.id, name: `Empresa ${where.id}`, fsBaseUrl: '', isActive: true })),
    },
    revokedToken: {
      findUnique: jest.fn(async () => null),
      deleteMany: jest.fn(async () => ({ count: 0 })),
      create: jest.fn(async ({ data }: { data: unknown }) => data),
    },
  },
  connectDatabase: jest.fn(),
  disconnectDatabase: jest.fn(),
}));
jest.mock('../services/auditoria.service', () => ({ registrarAuditoria: jest.fn() }));

import { randomUUID } from 'crypto';
import jwtB3 from 'jsonwebtoken';
import { config as configB3 } from '../config/env';
import request from 'supertest';
import { app } from '../app';
import { prisma } from '../config/database';
import { authMiddleware } from '../middleware/auth.middleware';
import { authService, huellaContrasena } from '../services/auth.service';
import { hashPassword } from '../utils/password';

const findUnique = prisma.user.findUnique as unknown as jest.Mock;
const HASH = 'sal:hash-actual';

/** activa: false = la empresa esta desactivada en Administracion. */
type Membresia = { companyId: string; role: string; activa?: boolean };

/** Como esta el usuario u1 en la BD; null = no existe. */
function enBd(u: { isActive?: boolean; isGlobalAdmin?: boolean; passwordHash?: string; memberships?: Membresia[] } | null) {
  findUnique.mockImplementation(async (args?: { select?: { memberships?: { where?: unknown } } }) => {
    // sesionDeBd filtra las empresas desactivadas en la propia consulta (where):
    // el simulacro hace lo mismo que haria la BD.
    const soloActivas = !!args?.select?.memberships?.where;
    return u === null
      ? null
      : {
          id: 'u1',
          email: 'u1@test.local',
          createdAt: new Date('2026-01-01'),
          isActive: true,
          isGlobalAdmin: false,
          passwordHash: HASH,
          ...u,
          // refresh() lee tambien la empresa de cada acceso.
          memberships: (u.memberships ?? [])
            .filter((m) => !soloActivas || m.activa !== false)
            .map(({ activa, ...m }) => ({
              ...m,
              company: { id: m.companyId, codigo: m.companyId, name: m.companyId, isActive: activa !== false },
            })),
        };
  });
}

const token = (claims: Partial<Parameters<typeof authService.generateToken>[0]> = {}) =>
  authService.generateToken({ userId: 'u1', email: 'u1@test.local', roles: [], companies: [], huellaContrasena: huellaContrasena(HASH), ...claims });

const como = (t: string) => ({
  get: (ruta: string) => request(app).get(ruta).set('Authorization', `Bearer ${t}`),
  post: (ruta: string, body: object = {}) => request(app).post(ruta).set('Authorization', `Bearer ${t}`).send(body),
  put: (ruta: string, body: object = {}) => request(app).put(ruta).set('Authorization', `Bearer ${t}`).send(body),
  patch: (ruta: string, body: object = {}) => request(app).patch(ruta).set('Authorization', `Bearer ${t}`).send(body),
  delete: (ruta: string) => request(app).delete(ruta).set('Authorization', `Bearer ${t}`),
});

describe('accesos a empresas', () => {
  it('quitar el acceso surte efecto aunque el token todavia tenga la empresa', async () => {
    enBd({ memberships: [] });
    const t = token({ roles: ['contable'], companies: ['A'], rolesPorEmpresa: { A: ['contable'] } });
    expect((await como(t).get('/companies/A')).status).toBe(403);
    expect((await como(t).get('/companies/A/clientes')).status).toBe(403);
  });

  it('dar acceso a una empresa sirve en la siguiente peticion, sin volver a entrar', async () => {
    enBd({ memberships: [{ companyId: 'A', role: 'contable' }] });
    const res = await como(token()).get('/companies/A');
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ id: 'A' });
  });
});

describe('empresas desactivadas o que no existen', () => {
  it('desactivar la empresa corta el acceso de sus miembros en la siguiente peticion', async () => {
    enBd({ memberships: [{ companyId: 'A', role: 'admin', activa: false }, { companyId: 'B', role: 'admin' }] });
    const t = token({ roles: ['admin'], companies: ['A', 'B'], rolesPorEmpresa: { A: ['admin'], B: ['admin'] } });
    expect((await como(t).get('/companies/A/clientes')).status).toBe(403);
    // La otra empresa, activa, sigue igual (no 403; el resto depende de la ruta).
    expect((await como(t).get('/companies/B')).status).toBe(200);
  });

  it('/auth/me no ofrece las empresas desactivadas', async () => {
    enBd({ memberships: [{ companyId: 'A', role: 'admin', activa: false }, { companyId: 'B', role: 'contable' }] });
    const res = await como(token({ companies: ['A', 'B'] })).get('/auth/me');
    expect(res.status).toBe(200);
    const cuerpo = JSON.stringify(res.body);
    expect(cuerpo).toContain('"B"');
    expect(cuerpo).not.toContain('"A"');
  });

  it('refresh no devuelve la empresa desactivada', async () => {
    enBd({ memberships: [{ companyId: 'A', role: 'admin', activa: false }, { companyId: 'B', role: 'contable' }] });
    const r = await authService.refresh(authService.signRefreshToken('u1', HASH, 's1'));
    const cuerpo = JSON.stringify(r);
    expect(cuerpo).toContain('"B"');
    expect(cuerpo).not.toContain('"A"');
  });

  it('entrar con el codigo de una empresa desactivada lo explica', async () => {
    enBd({ passwordHash: await hashPassword('clave-de-prueba-1'), memberships: [{ companyId: 'A', role: 'admin', activa: false }] });
    await expect(authService.login({ email: 'u1@test.local', password: 'clave-de-prueba-1', empresaCodigo: 'A' })).rejects.toMatchObject({
      statusCode: 401,
      message: expect.stringMatching(/desactivada/),
    });
  });

  it('el administrador global sigue entrando en una empresa desactivada (para revisarla o reactivarla)', async () => {
    enBd({ isGlobalAdmin: true, memberships: [{ companyId: 'A', role: 'admin', activa: false }] });
    const res = await como(token({ esAdminGlobal: true })).get('/companies/A/series');
    expect([403, 404]).not.toContain(res.status);
  });

  it('el administrador global recibe 404 en una empresa que no existe', async () => {
    enBd({ isGlobalAdmin: true, memberships: [] });
    (prisma.company.findUnique as unknown as jest.Mock).mockResolvedValueOnce(null);
    const res = await como(token({ esAdminGlobal: true })).get('/companies/NO-EXISTE/clientes');
    expect(res.status).toBe(404);
    expect(res.body.message).toMatch(/no existe/);
  });
});

describe('usuario desactivado o borrado', () => {
  it('desactivado: 401 en la siguiente peticion', async () => {
    enBd({ isActive: false, memberships: [{ companyId: 'A', role: 'admin' }] });
    const res = await como(token({ companies: ['A'] })).get('/companies/A');
    expect(res.status).toBe(401);
    expect(res.body.message).toMatch(/desactivado/);
  });

  it('borrado: 401', async () => {
    enBd(null);
    expect((await como(token({ companies: ['A'] })).get('/companies/A')).status).toBe(401);
  });
});

describe('modo administrador global', () => {
  it('quitarlo cierra /admin y el acceso a todas las empresas al momento', async () => {
    enBd({ isGlobalAdmin: false });
    const t = token({ esAdminGlobal: true });
    expect((await como(t).get('/admin/usuarios')).status).toBe(403);
    expect((await como(t).patch('/admin/usuarios/u2', { activo: true })).status).toBe(403);
    expect((await como(t).get('/companies/Z/clientes')).status).toBe(403);
  });

  it('darlo sirve en la siguiente peticion, sin volver a entrar', async () => {
    enBd({ isGlobalAdmin: true });
    expect((await como(token()).get('/admin/usuarios')).status).not.toBe(403);
  });
});

// La API antigua /users ya no existe (bloque 5): sus reglas viven en /admin/usuarios.
describe('/admin/usuarios aplica las reglas del panel', () => {
  beforeEach(() => enBd({ isGlobalAdmin: true }));
  const admin = () => como(token({ esAdminGlobal: true }));

  it('nadie se desactiva a si mismo', async () => {
    expect((await admin().patch('/admin/usuarios/u1', { activo: false })).status).toBe(400);
  });

  it(`contrasena de al menos 12 caracteres, al crear y al cambiarla`, async () => {
    expect((await admin().patch('/admin/usuarios/u2', { nuevaContrasena: 'x' })).status).toBe(400);
    expect((await admin().post('/admin/usuarios', { email: 'nuevo@test.local', password: 'corta' })).status).toBe(400);
  });

  it('activo tiene que ser true o false', async () => {
    expect((await admin().patch('/admin/usuarios/u2', { activo: 'no' })).status).toBe(400);
  });

  it('/users ya no existe', async () => {
    expect((await admin().get('/users')).status).toBe(404);
    expect((await admin().post('/users', { email: 'nuevo@test.local', password: 'x'.repeat(12) })).status).toBe(404);
  });
});

describe('cambiar la contrasena cierra las sesiones abiertas', () => {
  it('un token emitido con la contrasena anterior deja de valer', async () => {
    enBd({ passwordHash: 'sal:hash-nuevo', memberships: [{ companyId: 'A', role: 'contable' }] });
    const res = await como(token({ companies: ['A'] })).get('/companies/A');
    expect(res.status).toBe(401);
    expect(res.body.message).toMatch(/contraseña/);
  });

  // B3 (bloque 7): los tokens de antes del 20-12-2026 no llevan `sid`. Pasaban el middleware
  // y el logout no podia cerrarlos.
  it('un token de acceso sin sid no vale, y se rechaza antes de mirar la base (B3)', async () => {
    enBd({ memberships: [{ companyId: 'A', role: 'contable' }] });
    const sinSid = jwtB3.sign({ sub: 'u1', email: 'u1@test.local', roles: [], companies: ['A'], pwd: huellaContrasena(HASH) }, configB3.jwtSecret, { expiresIn: '1h' });
    findUnique.mockClear();
    const res = await como(sinSid).get('/companies/A');
    expect(res.status).toBe(401);
    expect(res.body.message).toMatch(/sesión es antigua/);
    expect(findUnique).not.toHaveBeenCalled();
    // Con sid vacio o que no es texto, igual.
    for (const sid of ['', 7, null]) {
      const raro = jwtB3.sign({ sub: 'u1', pwd: huellaContrasena(HASH), companies: ['A'], sid }, configB3.jwtSecret, { expiresIn: '1h' });
      expect((await como(raro).get('/companies/A')).status).toBe(401);
    }
    // El mismo token con su sesion, si.
    const conSid = jwtB3.sign({ sub: 'u1', email: 'u1@test.local', roles: [], companies: ['A'], pwd: huellaContrasena(HASH), sid: 's-b3' }, configB3.jwtSecret, { expiresIn: '1h' });
    expect((await como(conSid).get('/companies/A')).status).toBe(200);
  });

  it('refresh rechaza un refresh token sin sid: no se convierte en una sesion nueva (B3)', async () => {
    enBd({ memberships: [{ companyId: 'A', role: 'contable' }] });
    const sinSid = jwtB3.sign({ sub: 'u1', type: 'refresh', jti: randomUUID(), pwd: huellaContrasena(HASH) }, configB3.jwtSecret, { expiresIn: '7d' });
    findUnique.mockClear();
    await expect(authService.refresh(sinSid)).rejects.toMatchObject({ statusCode: 401, message: expect.stringMatching(/sesión es antigua/) });
    expect(findUnique).not.toHaveBeenCalled();
  });

  it('generateToken siempre emite con sid (B3)', () => {
    const t = jwtB3.decode(authService.generateToken({ userId: 'u1', email: 'u1@test.local', roles: [], companies: [] })) as { sid?: unknown };
    expect(typeof t.sid).toBe('string');
    expect((jwtB3.decode(authService.generateToken({ userId: 'u1', email: 'x', roles: [], companies: [], sid: 'mi-sid' })) as { sid?: unknown }).sid).toBe('mi-sid');
  });

  it('un token sin huella no vale: con solo el JWT_SECRET no se fabrica el token de otro (AUT-12)', async () => {
    enBd({ memberships: [{ companyId: 'A', role: 'contable' }] });
    // Firmado con el secreto bueno y con los datos del usuario, pero sin `pwd`,
    // que sale del hash de su contraseña en la BD.
    const sinHuella = authService.generateToken({ userId: 'u1', email: 'u1@test.local', roles: ['admin'], companies: ['A'], esAdminGlobal: true });
    const res = await como(sinHuella).get('/companies/A');
    expect(res.status).toBe(401);
    expect(res.body.message).toMatch(/sesión es antigua/);
    // Con la huella de su contraseña actual, sí.
    expect((await como(token()).get('/companies/A')).status).toBe(200);
  });

  it('refresh rechaza un refresh token emitido con la contrasena anterior', async () => {
    const viejo = authService.signRefreshToken('u1', 'sal:hash-viejo', 's1');
    enBd({ passwordHash: 'sal:hash-nuevo' });
    await expect(authService.refresh(viejo)).rejects.toMatchObject({ statusCode: 401 });
  });

  it('refresh rechaza un refresh token sin huella', async () => {
    enBd({});
    await expect(authService.refresh(authService.signRefreshToken('u1', undefined, 's1'))).rejects.toMatchObject({ statusCode: 401 });
  });

  it('con la contrasena de siempre, refresh funciona y el token nuevo lleva la huella', async () => {
    enBd({ memberships: [{ companyId: 'A', role: 'contable' }] });
    const r = await authService.refresh(authService.signRefreshToken('u1', HASH, 's1'));
    expect(r.user.companies).toEqual(['A']);
    expect((await como(r.token).get('/companies/A')).status).toBe(200);
  });
});

describe('authMiddleware repetido en la misma ruta', () => {
  it('no repite la consulta ni pisa los datos de la BD con los del token', async () => {
    enBd({ memberships: [{ companyId: 'A', role: 'contable' }] });
    const t = token({ companies: ['Z'], rolesPorEmpresa: { Z: ['admin'] } });
    const headers: Record<string, string> = { authorization: `Bearer ${t}` };
    const req = { headers, header: (n: string) => headers[n.toLowerCase()] } as unknown as { user?: { companies: string[] } };
    const pasar = () => new Promise<unknown>((resolve) => authMiddleware(req as never, {} as never, resolve as never));
    expect(await pasar()).toBeUndefined();
    expect(await pasar()).toBeUndefined();
    expect(findUnique).toHaveBeenCalledTimes(1);
    expect(req.user?.companies).toEqual(['A']);
  });
});
