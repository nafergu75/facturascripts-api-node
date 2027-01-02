/**
 * Limite de inicios de sesion compartido entre instancias y registro de los
 * fallos (CFG-09, AUT-03, CFG-06). Regresion de la PoC 6: con dos instancias
 * (dos copias de la app con su propia memoria) el bloqueo por cuenta tiene que
 * valer igual, porque la cuenta vive en la base (LimiteIntento), no en el proceso.
 *
 * Prisma simulado. Lo que en produccion es comun a todas las instancias (las
 * tablas) se guarda FUERA de las factorias de jest.mock, para que las dos
 * copias lo compartan: mockFilas (LimiteIntento), mockAuditCreate (AuditLog) y
 * mockRevocados (RevokedToken). registrarAuditoria NO se simula: tiene que
 * llegar a auditLog.create.
 *
 * Cada peticion sale de una IP distinta (X-Forwarded-For; trust proxy = 1)
 * para que el limite por IP, que sigue en memoria, no interfiera; salvo en los
 * casos que prueban justo ese limite.
 */
import type { Express } from 'express';
import request from 'supertest';

type FilaLimite = { clave: string; intentos: number; caducaEn: Date };
const mockFilas = new Map<string, FilaLimite>();
const mockAuditCreate = jest.fn(async ({ data }: { data: unknown }) => data);
const mockFindUnique = jest.fn();
const mockUpdateMany = jest.fn(async () => ({ count: 1 }));
const mockRevocados = new Map<string, unknown>();

jest.mock('../config/database', () => ({
  prisma: {
    user: { findUnique: mockFindUnique, updateMany: mockUpdateMany },
    auditLog: { create: mockAuditCreate },
    // D37: el cambio de la contrasena propia graba su rastro en la misma transaccion.
    $transaction: jest.fn(async (fn: (tx: unknown) => unknown) => fn({ user: { updateMany: mockUpdateMany }, auditLog: { create: mockAuditCreate } })),
    revokedToken: {
      findUnique: jest.fn(async ({ where: { jti } }: { where: { jti: string } }) => mockRevocados.get(jti) ?? null),
      create: jest.fn(async ({ data }: { data: { jti: string } }) => {
        mockRevocados.set(data.jti, data);
        return data;
      }),
      upsert: jest.fn(async ({ where: { jti }, create }: { where: { jti: string }; create: unknown }) => {
        mockRevocados.set(jti, create);
        return create;
      }),
      deleteMany: jest.fn(async () => ({ count: 0 })),
    },
    limiteIntento: {
      upsert: jest.fn(async ({ where, create, update }: { where: { clave: string }; create: FilaLimite; update: { intentos: { increment: number } } }) => {
        // Un await entre leer y escribir, como Prisma con MySQL; el incremento en si es atomico.
        await Promise.resolve();
        const previa = mockFilas.get(where.clave);
        if (previa) {
          previa.intentos += update.intentos.increment;
          return { ...previa };
        }
        const fila = { ...create };
        mockFilas.set(where.clave, fila);
        return { ...fila };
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

const CLAVE = 'Demo-1234-larga';
const demoUser = {
  id: 'u1',
  email: 'demo@empresa.com',
  passwordHash: '',
  isActive: true,
  isGlobalAdmin: false,
  debeCambiarContrasena: false,
  memberships: [{ companyId: '1', role: 'admin', company: { id: '1', codigo: 'DEMO', name: 'Empresa Demo', isActive: true } }],
};

beforeAll(async () => {
  demoUser.passwordHash = await hashPassword(CLAVE);
});

function cargarApp(): Express {
  let app: Express | undefined;
  jest.isolateModules(() => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    app = (require('../app') as typeof import('../app')).createApp();
  });
  return app!;
}

let ip = 0;
const otraIp = () => `203.0.113.${(ip++ % 250) + 1}`;
const login = (app: Express, cuerpo: Record<string, unknown>, desde = otraIp()) =>
  request(app).post('/auth/login').set('X-Forwarded-For', desde).send(cuerpo);

const acciones = () => mockAuditCreate.mock.calls.map(([a]) => (a as { data: { action: string } }).data.action);
const auditorias = (accion: string) =>
  mockAuditCreate.mock.calls.map(([a]) => (a as { data: Record<string, unknown> }).data).filter((d) => d.action === accion);

let A: Express;
let B: Express;

beforeEach(() => {
  mockFilas.clear();
  mockRevocados.clear();
  mockAuditCreate.mockClear();
  mockUpdateMany.mockClear();
  mockFindUnique.mockReset();
  mockFindUnique.mockResolvedValue(demoUser);
  // Copias nuevas en cada caso: la memoria de los limitadores en proceso empieza vacia.
  A = cargarApp();
  B = cargarApp();
});

describe('login: bloqueo por cuenta compartido entre instancias (PoC 6)', () => {
  // AUT-06: el corte en 10 es por correo + IP; por el correo solo, el umbral es 50.
  it('10 fallos desde una IP repartidos en A y B: el 11.º da 429 y la contrasena buena desde esa IP tambien', async () => {
    const mala = { email: 'demo@empresa.com', password: 'mala-123' };
    const atacante = '198.51.100.66';
    for (let i = 0; i < 10; i++) {
      const res = await login(i % 2 === 0 ? A : B, mala, atacante);
      expect(`${i} ${res.status}`).toBe(`${i} 401`);
    }
    const once = await login(B, mala, atacante);
    expect(once.status).toBe(429);
    expect(once.body.message).toBe('Demasiados intentos fallidos para esta cuenta, intentalo mas tarde.');
    expect(Number(once.headers['retry-after'])).toBeGreaterThan(0);

    const buena = await login(B, { email: 'demo@empresa.com', password: CLAVE }, atacante);
    expect(buena.status).toBe(429);

    // 10 LOGIN_FALLIDO y un solo LOGIN_BLOQUEADO; los 429 no anaden filas.
    expect(acciones().filter((a) => a === 'LOGIN_FALLIDO')).toHaveLength(10);
    expect(acciones().filter((a) => a === 'LOGIN_BLOQUEADO')).toHaveLength(1);
    expect(mockAuditCreate).toHaveBeenCalledTimes(11);
    const bloqueo = auditorias('LOGIN_BLOQUEADO')[0];
    expect(bloqueo.userId).toBe('u1');
    expect(bloqueo.ip).toBe(atacante);
    expect(JSON.stringify(bloqueo)).not.toContain('demo@empresa.com');
    expect(typeof (bloqueo.meta as { hasta?: unknown }).hasta).toBe('string');
  });

  it('20 intentos a la vez desde una IP (10 en A y 10 en B): como mucho 10 llegan a comprobar la contrasena', async () => {
    const mala = { email: 'demo@empresa.com', password: 'mala-123' };
    const desde = '198.51.100.67';
    const res = await Promise.all(Array.from({ length: 20 }, (_, i) => login(i % 2 === 0 ? A : B, mala, desde)));
    const estados = res.map((r) => r.status);
    expect(estados.filter((s) => s === 401).length).toBeLessThanOrEqual(10);
    expect(estados.filter((s) => s !== 401).every((s) => s === 429)).toBe(true);
  });

  it('AUT-06: 10 fallos de un tercero desde su IP no dejan fuera al titular desde otra IP', async () => {
    const mala = { email: 'demo@empresa.com', password: 'mala-123' };
    for (let i = 0; i < 10; i++) expect((await login(i % 2 === 0 ? A : B, mala, '198.51.100.70')).status).toBe(401);
    expect((await login(A, mala, '198.51.100.70')).status).toBe(429);
    const titular = await login(B, { email: 'demo@empresa.com', password: CLAVE }, '192.0.2.10');
    expect(titular.status).toBe(200);
  });

  it('AUT-06: por el correo solo (muchas IP) el corte es 50; el 51.º da 429 aunque la contrasena sea buena', async () => {
    const mala = { email: 'demo@empresa.com', password: 'mala-123' };
    for (let i = 0; i < 50; i++) {
      const res = await login(i % 2 === 0 ? A : B, mala);
      expect(`${i} ${res.status}`).toBe(`${i} 401`);
    }
    expect((await login(A, { email: 'demo@empresa.com', password: CLAVE })).status).toBe(429);
    expect(acciones().filter((a) => a === 'LOGIN_BLOQUEADO')).toHaveLength(1);
  });

  it('AUT-06: el login correcto devuelve las dos reservas (correo+IP y correo)', async () => {
    const desde = '198.51.100.71';
    expect((await login(A, { email: 'demo@empresa.com', password: CLAVE }, desde)).status).toBe(200);
    expect([...mockFilas.values()].map((f) => f.intentos)).toEqual([0, 0]);
  });
});

describe('login: registro de los fallos (AuditLog)', () => {
  it('usuario existente: LOGIN_FALLIDO con motivo, IP y User-Agent en sus columnas, sin la contrasena ni el correo (SEG-14)', async () => {
    const res = await login(A, { email: 'demo@empresa.com', password: 'mala-123' }, '203.0.113.7').set('User-Agent', 'navegador-prueba/2.0');
    expect(res.status).toBe(401);
    expect(res.body.message).toBe('Credenciales invalidas.');
    const [fila] = auditorias('LOGIN_FALLIDO');
    expect(fila).toMatchObject({ userId: 'u1', action: 'LOGIN_FALLIDO', resourceType: 'AUTH', resourceId: 'u1' });
    expect(fila.companyId ?? null).toBeNull();
    expect(fila.ip).toBe('203.0.113.7');
    expect(fila.userAgent).toBe('navegador-prueba/2.0');
    // El userId ya dice quien es: el correo en claro sobra (minimizacion).
    expect(fila.meta).toEqual({ motivo: 'credenciales' });
    expect(JSON.stringify(fila)).not.toContain('mala-123');
    expect(JSON.stringify(fila)).not.toContain('password');
    expect(JSON.stringify(fila)).not.toContain('demo@empresa.com');
  });

  it('usuario inexistente: userId "-", dominio y huella corta, sin el correo en claro', async () => {
    mockFindUnique.mockResolvedValue(null);
    const res = await login(A, { email: 'nadie@desconocido.es', password: 'mala-123' });
    expect(res.status).toBe(401);
    expect(res.body.message).toBe('Credenciales invalidas.');
    const [fila] = auditorias('LOGIN_FALLIDO');
    expect(fila.userId).toBe('-');
    const meta = fila.meta as Record<string, unknown>;
    expect(meta.motivo).toBe('credenciales');
    expect(meta.dominio).toBe('desconocido.es');
    expect(meta.emailHash).toMatch(/^[0-9a-f]{16}$/);
    expect(meta).not.toHaveProperty('email');
    expect(JSON.stringify(fila)).not.toContain('nadie@');
    expect(JSON.stringify(fila)).not.toContain('mala-123');
    expect(typeof fila.ip).toBe('string');
  });

  it('contrasena buena sin acceso a la empresa: 401 auditado, pero no suma a la cuenta', async () => {
    for (let i = 0; i < 10; i++) {
      const res = await login(i % 2 === 0 ? A : B, { email: 'demo@empresa.com', password: CLAVE, empresaCodigo: 'NOEXISTE' });
      expect(`${i} ${res.status}`).toBe(`${i} 401`);
    }
    expect(auditorias('LOGIN_FALLIDO').map((f) => (f.meta as { motivo: string }).motivo)).toEqual(Array(10).fill('sin_acceso_empresa'));
    const ok = await login(B, { email: 'demo@empresa.com', password: CLAVE });
    expect(ok.status).toBe(200);
  });

  it('el login correcto audita LOGIN (no LOGIN_FALLIDO)', async () => {
    const ok = await login(A, { email: 'demo@empresa.com', password: CLAVE });
    expect(ok.status).toBe(200);
    expect(acciones()).toEqual(['LOGIN']);
  });

  it('un login correcto devuelve su reserva: 9 fallos + 1 bueno + 1 fallo no bloquean', async () => {
    const mala = { email: 'demo@empresa.com', password: 'mala-123' };
    for (let i = 0; i < 9; i++) expect((await login(A, mala)).status).toBe(401);
    expect((await login(B, { email: 'demo@empresa.com', password: CLAVE })).status).toBe(200);
    expect((await login(B, mala)).status).toBe(401);
  });
});

describe('login: limite por IP', () => {
  it('sigue en memoria de cada instancia (no se comparte hasta comprobar la IP real, D4)', async () => {
    mockFindUnique.mockResolvedValue(null);
    const desde = '198.51.100.9';
    for (let i = 1; i <= 10; i++) expect((await login(A, { email: `u${i}@x.com`, password: 'mala-123' }, desde)).status).toBe(401);
    expect((await login(A, { email: 'u11@x.com', password: 'mala-123' }, desde)).status).toBe(429);
    expect((await login(B, { email: 'u12@x.com', password: 'mala-123' }, desde)).status).toBe(401);
  });

  it('/auth/refresh ya no comparte cubo con /auth/login', async () => {
    const desde = '198.51.100.20';
    const inicio = await login(A, { email: 'demo@empresa.com', password: CLAVE }, '198.51.100.21');
    expect(inicio.status).toBe(200);
    mockFindUnique.mockResolvedValue(null);
    for (let i = 1; i <= 10; i++) await login(A, { email: `r${i}@x.com`, password: 'mala-123' }, desde);
    mockFindUnique.mockResolvedValue(demoUser);
    const refresco = await request(A).post('/auth/refresh').set('X-Forwarded-For', desde).send({ refreshToken: inicio.body.data.refreshToken });
    expect(refresco.status).toBe(200);
  });
});

describe('cambiar la contrasena: limite por usuario compartido', () => {
  async function token(): Promise<string> {
    const r = await login(A, { email: 'demo@empresa.com', password: CLAVE });
    expect(r.status).toBe(200);
    return r.body.data.token as string;
  }
  const cambiar = (app: Express, t: string, cuerpo: Record<string, unknown>) =>
    request(app).post('/auth/cambiar-contrasena').set('Authorization', `Bearer ${t}`).set('X-Forwarded-For', otraIp()).send(cuerpo);

  it('10 con la actual erronea repartidos en A y B: el 11.º da 429', async () => {
    const t = await token();
    for (let i = 0; i < 10; i++) {
      const res = await cambiar(i % 2 === 0 ? A : B, t, { actual: `mala-${i}`, nueva: 'Otra-clave-nueva-1' });
      expect(`${i} ${res.status} ${res.body.details?.campo}`).toBe(`${i} 400 actual`);
    }
    const res = await cambiar(B, t, { actual: CLAVE, nueva: 'Otra-clave-nueva-1' });
    expect(res.status).toBe(429);
    expect(res.body.message).toBe('Demasiados intentos. Espera unos minutos y vuelve a probar.');
  });

  it('10 con la nueva igual a la actual (400) no bloquean: luego el cambio bueno da 200', async () => {
    const t = await token();
    // Todo en la misma instancia: antes, soloFallos contaba estos 400 y el siguiente daba 429.
    for (let i = 0; i < 10; i++) {
      const res = await cambiar(A, t, { actual: CLAVE, nueva: CLAVE });
      expect(`${i} ${res.status} ${res.body.details?.campo}`).toBe(`${i} 400 nueva`);
    }
    const res = await cambiar(A, t, { actual: CLAVE, nueva: 'Otra-clave-nueva-1' });
    expect(res.status).toBe(200);
  });
});
