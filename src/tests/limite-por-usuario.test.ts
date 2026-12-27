/**
 * B1 (bloque 7): el limite general contaba por IP antes de saber quien era el
 * usuario, asi que todas las personas de una oficina (una sola IP de salida)
 * compartian las 300 peticiones por minuto: una gastaba la cuota de las demas.
 * Ahora cada usuario con sesion tiene la suya y la IP solo cuenta lo que llega
 * sin sesion valida. Prisma simulado (patron de login-limite-compartido.test).
 */
import type { Express } from 'express';
import request from 'supertest';

type FilaLimite = { clave: string; intentos: number; caducaEn: Date };
const mockFilas = new Map<string, FilaLimite>();
const mockFindUnique = jest.fn();

jest.mock('../config/database', () => ({
  prisma: {
    user: { findUnique: mockFindUnique, updateMany: jest.fn(async () => ({ count: 1 })) },
    auditLog: { create: jest.fn(async ({ data }: { data: unknown }) => data) },
    revokedToken: { findUnique: jest.fn(async () => null), create: jest.fn(), upsert: jest.fn(), deleteMany: jest.fn(async () => ({ count: 0 })) },
    limiteIntento: {
      upsert: jest.fn(async ({ where, create, update }: { where: { clave: string }; create: FilaLimite; update: { intentos: { increment: number } } }) => {
        const previa = mockFilas.get(where.clave);
        if (previa) {
          previa.intentos += update.intentos.increment;
          return { ...previa };
        }
        mockFilas.set(where.clave, { ...create });
        return { ...create };
      }),
      update: jest.fn(async ({ where, data }: { where: { clave: string }; data: { intentos: { increment: number } } }) => {
        const previa = mockFilas.get(where.clave)!;
        previa.intentos += data.intentos.increment;
        return { ...previa };
      }),
      updateMany: jest.fn(async ({ where, data }: { where: { clave: string }; data: { intentos: { decrement: number } } }) => {
        const previa = mockFilas.get(where.clave);
        if (!previa || previa.intentos <= 0) return { count: 0 };
        previa.intentos -= data.intentos.decrement;
        return { count: 1 };
      }),
      findUnique: jest.fn(async ({ where }: { where: { clave: string } }) => mockFilas.get(where.clave) ?? null),
      deleteMany: jest.fn(async () => ({ count: 0 })),
    },
  },
  connectDatabase: jest.fn(),
  disconnectDatabase: jest.fn(),
}));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { hashPassword } = require('../utils/password') as typeof import('../utils/password');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { createApp } = require('../app') as typeof import('../app');

const CLAVE = 'Demo-1234-larga';
const usuario = (id: string) => ({
  id,
  email: `${id}@empresa.com`,
  passwordHash: '',
  isActive: true,
  isGlobalAdmin: false,
  debeCambiarContrasena: false,
  memberships: [{ companyId: '1', role: 'admin', company: { id: '1', codigo: 'DEMO', name: 'Empresa Demo', isActive: true } }],
});
const USUARIOS = [usuario('u1'), usuario('u2')];
const OFICINA = '198.51.100.50';
const TOPE = 5;

let app: Express;
const token: Record<string, string> = {};
let ip = 0;
const pedir = (quien: string | null, desde = OFICINA) => {
  const r = request(app).get('/no-existe-b1').set('X-Forwarded-For', desde);
  return quien ? r.set('Authorization', `Bearer ${token[quien] ?? quien}`) : r;
};
const estados = async (n: number, quien: string | null, desde = OFICINA) => {
  const vistos: number[] = [];
  for (let i = 0; i < n; i++) vistos.push((await pedir(quien, desde)).status);
  return vistos;
};

beforeAll(async () => {
  const hash = await hashPassword(CLAVE);
  for (const u of USUARIOS) u.passwordHash = hash;
  mockFindUnique.mockImplementation(async ({ where }: { where: { id?: string; email?: string } }) => USUARIOS.find((u) => u.id === where.id || u.email === where.email) ?? null);
});

beforeEach(async () => {
  mockFilas.clear();
  app = createApp({ limiteIp: TOPE, limiteUsuario: TOPE });
  for (const u of USUARIOS) {
    // Cada inicio de sesion desde otra IP, para no gastar la de la oficina.
    const r = await request(app).post('/auth/login').set('X-Forwarded-For', `203.0.113.${(ip++ % 250) + 1}`).send({ email: u.email, password: CLAVE });
    expect(r.status).toBe(200);
    token[u.id] = r.body.data.token;
  }
});

describe('limite de peticiones por usuario (B1)', () => {
  it('dos usuarios desde la misma IP: lo que gasta uno no deja sin cuota al otro', async () => {
    expect(await estados(TOPE, 'u1')).toEqual(Array(TOPE).fill(404));
    // Antes: 429 (la IP de la oficina ya habia gastado sus cinco).
    expect(await estados(TOPE, 'u2')).toEqual(Array(TOPE).fill(404));
  });

  it('cada usuario tiene su tope: al pasarlo recibe 429 con Retry-After y su companero sigue', async () => {
    await estados(TOPE, 'u1');
    const sexta = await pedir('u1');
    expect(sexta.status).toBe(429);
    expect(sexta.headers['retry-after']).toBe('60');
    expect(sexta.body).toEqual({ message: 'Demasiadas peticiones, intentalo mas tarde.', statusCode: 429 });
    expect((await pedir('u2')).status).toBe(404);
  });

  it('el mismo usuario desde dos IP comparte su cuota: cambiar de red no la renueva', async () => {
    await estados(TOPE, 'u1', '198.51.100.60');
    expect((await pedir('u1', '198.51.100.61')).status).toBe(429);
  });

  it('sin sesion cuenta la IP: 401 hasta el tope y despues 429', async () => {
    expect(await estados(TOPE + 1, null)).toEqual([...Array(TOPE).fill(401), 429]);
  });

  it('un token que no vale no devuelve la marca: sigue contando por IP', async () => {
    expect(await estados(TOPE + 1, 'esto.no.vale')).toEqual([...Array(TOPE).fill(401), 429]);
  });

  it('el exceso de un usuario si gasta la IP: tras el tope, la IP corta antes de llegar a la base', async () => {
    await estados(TOPE, 'u1'); // devuelven su marca
    await estados(TOPE, 'u1'); // 429 por usuario: la marca de IP se queda
    const consultas = mockFindUnique.mock.calls.length;
    expect((await pedir('u1')).status).toBe(429);
    expect(mockFindUnique.mock.calls.length).toBe(consultas); // corto la IP: sin consulta de sesion
  });

  it('/auth sigue igual: por IP y sin cuota de usuario', async () => {
    // /auth/me va con sesion pero antes de authMiddleware general: cuenta en la IP.
    const vistos: number[] = [];
    for (let i = 0; i < TOPE + 1; i++) vistos.push((await request(app).get('/auth/me').set('X-Forwarded-For', OFICINA).set('Authorization', `Bearer ${token.u1}`)).status);
    expect(vistos).toEqual([...Array(TOPE).fill(200), 429]);
  });
});
