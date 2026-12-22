// Mockeamos la BD (Prisma) para no depender de MySQL en los tests unitarios.
// revokedToken se respalda con un Map en memoria para simular persistencia entre llamadas.
jest.mock('../config/database', () => {
  const revokedStore = new Map<string, { jti: string; userId: string; expiresAt: Date }>();
  return {
    prisma: {
      user: { findUnique: jest.fn(), updateMany: jest.fn() },
      // AUT-14: busqueda del correo sin distinguir mayusculas (usuarios antiguos).
      $queryRaw: jest.fn(() => Promise.resolve([])),
      revokedToken: {
        findUnique: jest.fn(({ where: { jti } }) => Promise.resolve(revokedStore.get(jti) ?? null)),
        create: jest.fn(({ data }) => {
          revokedStore.set(data.jti, data);
          return Promise.resolve(data);
        }),
        upsert: jest.fn(({ where: { jti }, create }) => {
          revokedStore.set(jti, create);
          return Promise.resolve(create);
        }),
        deleteMany: jest.fn(() => Promise.resolve({ count: 0 })),
      },
    },
    connectDatabase: jest.fn(),
    disconnectDatabase: jest.fn(),
  };
});

import request from 'supertest';
import jwt from 'jsonwebtoken';
import { app } from '../app';
import { config } from '../config/env';
import { prisma } from '../config/database';
import { hashPassword } from '../utils/password';
import { authService, huellaContrasena } from '../services/auth.service';

const findUnique = prisma.user.findUnique as jest.Mock;
const updateMany = prisma.user.updateMany as jest.Mock;

const demoUser = {
  id: 'u1',
  email: 'demo@empresa.com',
  passwordHash: '',
  isActive: true,
  isGlobalAdmin: false,
  memberships: [{ companyId: '1', role: 'admin', company: { id: '1', codigo: 'DEMO', name: 'Empresa Demo' } }],
};

beforeAll(async () => {
  demoUser.passwordHash = await hashPassword('demo1234');
});

beforeEach(() => {
  findUnique.mockReset();
});

describe('Auth / healthchecks', () => {
  it('GET /auth/health responde 200', async () => {
    const res = await request(app).get('/auth/health');
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
  });

  it('GET /health (global) responde 200', async () => {
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
  });
});

describe('Auth / login (BD via Prisma)', () => {
  it('login valido devuelve JWT con companies del usuario', async () => {
    findUnique.mockResolvedValue(demoUser);

    const res = await request(app)
      .post('/auth/login')
      .send({ email: 'demo@empresa.com', password: 'demo1234' });

    expect(res.status).toBe(200);
    expect(res.body.data.user.companies).toContain('1');

    const payload = jwt.verify(res.body.data.token, config.jwtSecret) as jwt.JwtPayload;
    expect(payload.companies).toContain('1');
    expect(payload.roles).toContain('admin');
  });

  it('password incorrecta responde 401', async () => {
    findUnique.mockResolvedValue(demoUser);
    const res = await request(app)
      .post('/auth/login')
      .send({ email: 'demo@empresa.com', password: 'mala' });
    expect(res.status).toBe(401);
  });

  it('usuario inexistente responde 401', async () => {
    findUnique.mockResolvedValue(null);
    const res = await request(app)
      .post('/auth/login')
      .send({ email: 'nadie@empresa.com', password: 'x' });
    expect(res.status).toBe(401);
  });

  // AUT-07: sin usuario o desactivado tambien se calcula scrypt; si no, el
  // tiempo de respuesta delata que correos tienen cuenta.
  it('usuario inexistente o desactivado: se calcula scrypt igual (sin pista por el tiempo)', async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const crypto = require('crypto') as typeof import('crypto');
    const espia = jest.spyOn(crypto, 'scrypt');
    try {
      for (const usuario of [null, { ...demoUser, isActive: false }, demoUser]) {
        findUnique.mockResolvedValue(usuario);
        espia.mockClear();
        await expect(authService.login({ email: 'demo@empresa.com', password: 'mala' })).rejects.toMatchObject({ statusCode: 401 });
        expect(espia).toHaveBeenCalledTimes(1);
      }
    } finally {
      espia.mockRestore();
    }
  });

  // AUT-10: los hashes del formato antiguo (sal:hash, parametros por defecto de
  // Node) siguen entrando y se rehacen con los parametros vigentes al entrar.
  describe('AUT-10 · migracion del hash antiguo al entrar (fase 2)', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const crypto = require('crypto') as typeof import('crypto');
    const hashAntiguo = (plain: string) => {
      const sal = crypto.randomBytes(16).toString('hex');
      return `${sal}:${crypto.scryptSync(plain, sal, 64).toString('hex')}`;
    };
    const envOriginal = process.env.PASSWORD_HASH_FORMATO;
    beforeEach(() => {
      process.env.PASSWORD_HASH_FORMATO = 'scrypt';
    });
    afterAll(() => {
      if (envOriginal === undefined) delete process.env.PASSWORD_HASH_FORMATO;
      else process.env.PASSWORD_HASH_FORMATO = envOriginal;
    });

    it('en la fase 1 (sin PASSWORD_HASH_FORMATO) entra con el hash antiguo y no lo toca', async () => {
      delete process.env.PASSWORD_HASH_FORMATO;
      const antiguo = hashAntiguo('demo1234');
      findUnique.mockResolvedValue({ ...demoUser, passwordHash: antiguo });
      updateMany.mockReset();
      const r = await authService.login({ email: 'demo@empresa.com', password: 'demo1234' });
      expect(updateMany).not.toHaveBeenCalled();
      expect((jwt.decode(r.token) as { pwd?: string }).pwd).toBe(huellaContrasena(antiguo));
    });

    it('contrasena buena: entra, guarda el hash nuevo solo si sigue el antiguo y el token lleva la huella del nuevo', async () => {
      const antiguo = hashAntiguo('demo1234');
      findUnique.mockResolvedValue({ ...demoUser, passwordHash: antiguo });
      updateMany.mockResolvedValue({ count: 1 });
      const r = await authService.login({ email: 'demo@empresa.com', password: 'demo1234' });
      expect(updateMany).toHaveBeenCalledTimes(1);
      const { where, data } = updateMany.mock.calls[0][0];
      expect(where).toEqual({ id: 'u1', passwordHash: antiguo });
      expect(data.passwordHash).toMatch(/^scrypt\$16384\$8\$5\$/);
      const pwd = (jwt.decode(r.token) as { pwd?: string }).pwd;
      expect(pwd).toBe(huellaContrasena(data.passwordHash));
    });

    it('si otro login ya lo migro (count 0), no se pisa y el token usa el hash que hay en la BD', async () => {
      const antiguo = hashAntiguo('demo1234');
      const yaMigrado = await hashPassword('demo1234');
      findUnique.mockImplementation((args: { select?: unknown }) =>
        Promise.resolve(args.select ? { passwordHash: yaMigrado } : { ...demoUser, passwordHash: antiguo }),
      );
      updateMany.mockResolvedValue({ count: 0 });
      const r = await authService.login({ email: 'demo@empresa.com', password: 'demo1234' });
      expect((jwt.decode(r.token) as { pwd?: string }).pwd).toBe(huellaContrasena(yaMigrado));
    });

    it('si falla guardar el hash nuevo, entra igual con el antiguo', async () => {
      const antiguo = hashAntiguo('demo1234');
      findUnique.mockResolvedValue({ ...demoUser, passwordHash: antiguo });
      updateMany.mockRejectedValue(new Error('bd caida'));
      const r = await authService.login({ email: 'demo@empresa.com', password: 'demo1234' });
      expect((jwt.decode(r.token) as { pwd?: string }).pwd).toBe(huellaContrasena(antiguo));
    });

    it('contrasena mala con hash antiguo: 401, no se toca el hash y se hace el trabajo de un hash vigente', async () => {
      findUnique.mockResolvedValue({ ...demoUser, passwordHash: hashAntiguo('demo1234') });
      updateMany.mockReset();
      const espia = jest.spyOn(crypto, 'scrypt');
      try {
        await expect(authService.login({ email: 'demo@empresa.com', password: 'mala' })).rejects.toMatchObject({ statusCode: 401 });
        expect(updateMany).not.toHaveBeenCalled();
        // El antiguo (p=1) y el ficticio con los parametros vigentes (p=5).
        expect(espia.mock.calls.map((c) => (c[3] as { p: number }).p)).toEqual([1, 5]);
      } finally {
        espia.mockRestore();
      }
    });
  });

  // AUT-14: el alta guarda el correo en minusculas; el login tiene que
  // buscarlo igual aunque se escriba con mayusculas o espacios.
  it('login con el correo en mayusculas y con espacios entra (se busca en minusculas)', async () => {
    findUnique.mockImplementation(({ where }: { where: { email?: string } }) =>
      Promise.resolve(where.email === 'demo@empresa.com' ? demoUser : null),
    );
    const res = await request(app)
      .post('/auth/login')
      .send({ email: ' Demo@Empresa.COM ', password: 'demo1234' });
    expect(res.status).toBe(200);
    expect(findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { email: 'demo@empresa.com' } }));

    // Llamada directa al servicio (sin pasar por el esquema de la ruta).
    await expect(authService.login({ email: 'DEMO@empresa.com', password: 'demo1234' })).resolves.toMatchObject({
      user: { email: 'demo@empresa.com' },
    });
  });

  // AUT-14: un usuario antiguo guardado con mayusculas no se queda fuera: si no
  // aparece en minusculas, se busca sin distinguir mayusculas (una sola coincidencia).
  it('usuario antiguo guardado con mayusculas sigue entrando', async () => {
    const antiguo = { ...demoUser, id: 'u2', email: 'Ana@Empresa.com' };
    findUnique.mockImplementation(({ where }: { where: { email?: string; id?: string } }) =>
      Promise.resolve(where.id === 'u2' || where.email === 'Ana@Empresa.com' ? antiguo : null),
    );
    const queryRaw = prisma.$queryRaw as unknown as jest.Mock;
    queryRaw.mockResolvedValueOnce([{ id: 'u2' }]);
    await expect(authService.login({ email: 'ana@empresa.com', password: 'demo1234' })).resolves.toMatchObject({
      user: { id: 'u2' },
    });

    // Dos coincidencias (colacion binaria con correos que solo cambian en
    // mayusculas): no se elige ninguna.
    queryRaw.mockResolvedValueOnce([{ id: 'u2' }, { id: 'u3' }]);
    await expect(authService.login({ email: 'ana@empresa.com', password: 'demo1234' })).rejects.toMatchObject({ statusCode: 401 });
  });

  it('email invalido responde 400 (validacion)', async () => {
    const res = await request(app)
      .post('/auth/login')
      .send({ email: 'no-es-email', password: 'x' });
    expect(res.status).toBe(400);
  });
});

// Tests de la logica de rotacion/revocacion contra authService directamente (sin pasar
// por HTTP): evita consumir el rate limit de /auth, compartido por login+refresh+logout
// dentro de este mismo archivo de test.
describe('authService.refresh/logout — rotacion y revocacion por jti', () => {
  beforeEach(() => {
    findUnique.mockResolvedValue(demoUser);
  });

  it('login emite un refreshToken con jti unico', async () => {
    const result = await authService.login({ email: 'demo@empresa.com', password: 'demo1234' });
    const payload = jwt.verify(result.refreshToken, config.jwtSecret) as jwt.JwtPayload;
    expect(payload.type).toBe('refresh');
    expect(typeof payload.jti).toBe('string');
  });

  it('refresh rota el token (nuevo jti) y reusar el antiguo es rechazado', async () => {
    const login = await authService.login({ email: 'demo@empresa.com', password: 'demo1234' });
    const refreshed = await authService.refresh(login.refreshToken);

    const oldPayload = jwt.verify(login.refreshToken, config.jwtSecret) as jwt.JwtPayload;
    const newPayload = jwt.verify(refreshed.refreshToken, config.jwtSecret) as jwt.JwtPayload;
    expect(newPayload.jti).not.toBe(oldPayload.jti);

    // Reusar el refresh original (ya rotado/consumido) = posible robo: debe rechazarse.
    await expect(authService.refresh(login.refreshToken)).rejects.toMatchObject({ statusCode: 401 });
  });

  it('logout revoca el refresh token: un refresh posterior es rechazado', async () => {
    const login = await authService.login({ email: 'demo@empresa.com', password: 'demo1234' });
    await authService.logout(login.refreshToken);
    await expect(authService.refresh(login.refreshToken)).rejects.toMatchObject({ statusCode: 401 });
  });
});

describe('Auth / refresh y logout — wiring de rutas HTTP', () => {
  it('POST /auth/refresh y /auth/logout responden correctamente', async () => {
    findUnique.mockResolvedValue(demoUser);

    const login = await request(app)
      .post('/auth/login')
      .send({ email: 'demo@empresa.com', password: 'demo1234' });

    const refresh = await request(app)
      .post('/auth/refresh')
      .send({ refreshToken: login.body.data.refreshToken });
    expect(refresh.status).toBe(200);
    expect(refresh.body.data.refreshToken).not.toBe(login.body.data.refreshToken);

    const logout = await request(app)
      .post('/auth/logout')
      .send({ refreshToken: refresh.body.data.refreshToken });
    expect(logout.status).toBe(200);
  });
});
