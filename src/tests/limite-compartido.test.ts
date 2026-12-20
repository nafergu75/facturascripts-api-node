/**
 * Contador de intentos compartido entre instancias (CFG-09, AUT-03).
 * Prisma simulado: la tabla LimiteIntento vive en un Map comun a todas las
 * copias del modulo, como la base comun a todas las instancias de Vercel.
 */
type FilaLimite = { clave: string; intentos: number; caducaEn: Date };
const mockFilas = new Map<string, FilaLimite>();
const mockSinTabla = { activo: false };

jest.mock('../config/database', () => {
  const limiteIntento = {
    upsert: jest.fn(async ({ where, create, update }: { where: { clave: string }; create: FilaLimite; update: { intentos: { increment: number } } }) => {
      const previa = mockFilas.get(where.clave);
      const fila = previa ? { ...previa, intentos: previa.intentos + update.intentos.increment } : { ...create };
      mockFilas.set(where.clave, fila);
      return fila;
    }),
    update: jest.fn(async ({ where, data }: { where: { clave: string }; data: { intentos: { increment: number } } }) => {
      const previa = mockFilas.get(where.clave);
      if (!previa) throw Object.assign(new Error('no existe'), { code: 'P2025' });
      previa.intentos += data.intentos.increment;
      return previa;
    }),
    updateMany: jest.fn(async ({ where, data }: { where: { clave: string }; data: { intentos: { decrement: number } } }) => {
      const previa = mockFilas.get(where.clave);
      if (!previa || previa.intentos <= 0) return { count: 0 };
      previa.intentos -= data.intentos.decrement;
      return { count: 1 };
    }),
    findUnique: jest.fn(async ({ where }: { where: { clave: string } }) => mockFilas.get(where.clave) ?? null),
    deleteMany: jest.fn(async () => ({ count: 3 })),
  };
  const prisma = {};
  Object.defineProperty(prisma, 'limiteIntento', { get: () => (mockSinTabla.activo ? undefined : limiteIntento) });
  return { prisma };
});

jest.mock('../config/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { prisma } from '../config/database';
import { logger } from '../config/logger';
import * as servicio from '../services/limite-compartido.service';

type Servicio = typeof servicio;
const tabla = () => (prisma as unknown as { limiteIntento: Record<string, jest.Mock> }).limiteIntento;

function cargarCopia(): Servicio {
  let copia: Servicio | undefined;
  jest.isolateModules(() => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    copia = require('../services/limite-compartido.service');
  });
  return copia!;
}

const T = 1_800_000_000_000;
const VENTANA = 900_000;

beforeEach(() => {
  mockFilas.clear();
  mockSinTabla.activo = false;
  jest.clearAllMocks();
});

describe('limite compartido: dos instancias', () => {
  it('comparten la cuenta de una misma ventana', async () => {
    const A = cargarCopia();
    const B = cargarCopia();
    for (let i = 0; i < 6; i++) await A.sumarIntento('login-cuenta', 'demo@empresa.com', VENTANA, T);
    let ultimo = { intentos: 0 };
    for (let i = 0; i < 5; i++) ultimo = await B.sumarIntento('login-cuenta', 'demo@empresa.com', VENTANA, T);
    expect(ultimo.intentos).toBe(11);
    expect((await A.intentosActuales('login-cuenta', 'demo@empresa.com', VENTANA, T)).intentos).toBe(11);
  });

  it('devolverIntento resta en la fila comun', async () => {
    const A = cargarCopia();
    const B = cargarCopia();
    const r = await A.sumarIntento('login-cuenta', 'demo@empresa.com', VENTANA, T);
    await B.sumarIntento('login-cuenta', 'demo@empresa.com', VENTANA, T);
    await A.devolverIntento(r.reserva);
    expect((await B.intentosActuales('login-cuenta', 'demo@empresa.com', VENTANA, T)).intentos).toBe(1);
  });
});

describe('limite compartido: ventana fija', () => {
  it('Retry-After hasta el fin del cubo y cuenta nueva en el cubo siguiente', async () => {
    const inicio = T - (T % VENTANA);
    const r = await servicio.sumarIntento('login-cuenta', 'a@x.com', VENTANA, inicio + 60_000);
    expect(r.retryAfterS).toBe(840);
    await servicio.sumarIntento('login-cuenta', 'a@x.com', VENTANA, inicio + 61_000);
    const siguiente = await servicio.sumarIntento('login-cuenta', 'a@x.com', VENTANA, inicio + VENTANA);
    expect(siguiente.intentos).toBe(1);
  });
});

describe('limite compartido: clave', () => {
  it('normaliza el sujeto y no guarda el correo en claro', () => {
    const a = servicio.claveLimite('login-cuenta', ' A@X.com ', 900000, T);
    const b = servicio.claveLimite('login-cuenta', 'a@x.com', 900000, T);
    expect(a.clave).toBe(b.clave);
    expect(a.clave).toMatch(/^[0-9a-f]{64}$/);
    expect(a.clave).not.toContain('a@x.com');
  });
});

describe('limite compartido: carrera y fallos de la base', () => {
  it('P2002 al crear: reintenta una vez con update', async () => {
    tabla().upsert.mockRejectedValueOnce(Object.assign(new Error('unique'), { code: 'P2002' }));
    tabla().update.mockResolvedValueOnce({ intentos: 2 });
    const r = await servicio.sumarIntento('login-cuenta', 'demo@empresa.com', VENTANA, T);
    expect(r.intentos).toBe(2);
    expect(tabla().update).toHaveBeenCalledTimes(1);
    expect(r.reserva.enMemoria).toBe(false);
  });

  it('base caida: cuenta en memoria y avisa sin el correo', async () => {
    for (let i = 0; i < 3; i++) tabla().upsert.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    const n: number[] = [];
    for (let i = 0; i < 3; i++) n.push((await servicio.sumarIntento('login-cuenta', 'demo@empresa.com', VENTANA, T + 7)).intentos);
    expect(n).toEqual([1, 2, 3]);
    expect(logger.warn).toHaveBeenCalled();
    expect(JSON.stringify((logger.warn as jest.Mock).mock.calls)).not.toContain('demo@');
  });

  it('sin la tabla en el cliente: cuenta 1 y no lanza', async () => {
    mockSinTabla.activo = true;
    const r = await servicio.sumarIntento('login-cuenta', 'otro@empresa.com', VENTANA, T + 11);
    expect(r.intentos).toBe(1);
    expect(r.reserva.enMemoria).toBe(true);
    await expect(servicio.purgarLimites(new Date(T))).resolves.toBe(0);
  });
});

describe('limite compartido: purga', () => {
  it('borra lo caducado y devuelve cuantas filas', async () => {
    await expect(servicio.purgarLimites(new Date(T))).resolves.toBe(3);
    expect(tabla().deleteMany).toHaveBeenCalledWith({ where: { caducaEn: { lt: new Date(T) } } });
  });
});
