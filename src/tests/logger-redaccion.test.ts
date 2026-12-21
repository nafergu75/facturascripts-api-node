/**
 * SEG-15: el log no debe guardar secretos ni datos personales.
 *
 * Antes el gestor de errores pasaba el objeto de error entero al log (un error
 * de axios lleva config.headers.Authorization; otros llevan meta con valores) y
 * el logger entregaba meta a console tal cual. Ahora el logger redacta las
 * claves sensibles a cualquier profundidad y el gestor registra solo name,
 * code, message y stack.
 */
import express from 'express';
import request from 'supertest';
import { Prisma } from '@prisma/client';
import { logger } from '../config/logger';
import { errorMiddleware } from '../middleware/error.middleware';

let espia: jest.SpyInstance;
beforeEach(() => {
  espia = jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => espia.mockRestore());

const salida = (): string => JSON.stringify(espia.mock.calls, (_k, v) => (v instanceof Error ? { ...v, message: v.message, stack: v.stack } : v));

describe('logger: redaccion de datos sensibles', () => {
  it('sustituye por *** contraseñas, tokens, IBAN y NIF, también anidados', () => {
    logger.error('x', {
      password: 'abc-secreta',
      iban: 'ES1200001111222233334444',
      importe: 10,
      datos: { nested: { token: 'tok-123', Authorization: 'Bearer zzz' }, lista: [{ nif: 'B12345678' }] },
    });
    const s = salida();
    expect(s).not.toMatch(/abc-secreta|ES1200001111222233334444|tok-123|Bearer zzz|B12345678/);
    expect(s).toContain('***');
    expect(s).toContain('10');
  });

  it('un Error se registra con name, message, code y stack, sin sus otras propiedades', () => {
    const err = Object.assign(new Error('Request failed with status code 500'), {
      code: 'ERR_BAD_RESPONSE',
      config: { headers: { Authorization: 'Bearer secreto-axios' } },
      meta: { valor: 'dato-del-cliente' },
    });
    logger.error('fallo', err);
    const s = salida();
    expect(s).not.toMatch(/secreto-axios|dato-del-cliente/);
    expect(s).toContain('Request failed with status code 500');
    expect(s).toContain('ERR_BAD_RESPONSE');
  });

  it('tolera referencias circulares y corta en una profundidad máxima', () => {
    const a: Record<string, unknown> = { nombre: 'a' };
    a.yo = a;
    let hondo: Record<string, unknown> = { password: 'muy-hondo' };
    for (let i = 0; i < 20; i++) hondo = { capa: hondo };
    expect(() => logger.error('x', { a, hondo })).not.toThrow();
    expect(salida()).not.toContain('muy-hondo');
  });
});

describe('gestor de errores: no vuelca el objeto de error entero', () => {
  function pedir(err: unknown) {
    const app = express();
    app.get('/x', (_req, _res, next) => next(err));
    app.use(errorMiddleware);
    return request(app).get('/x');
  }

  it('un error no controlado deja en el log mensaje y stack, no sus propiedades', async () => {
    const err = Object.assign(new Error('fallo raro'), {
      config: { headers: { cookie: 'refresh=abc' } },
      meta: { target: 'valor-privado' },
      respuesta: { cuerpo: 'datos-de-empresa' },
    });
    const r = await pedir(err);
    expect(r.status).toBe(500);
    const s = salida();
    expect(s).toContain('fallo raro');
    expect(s).not.toMatch(/refresh=abc|valor-privado|datos-de-empresa/);
  });

  it('un PrismaClientKnownRequestError no vuelca su meta', async () => {
    const err = new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
      code: 'P2002',
      clientVersion: Prisma.prismaVersion.client,
      meta: { target: 'valor-de-meta-xyz' },
    });
    await pedir(err);
    expect(salida()).not.toContain('valor-de-meta-xyz');
  });
});
