// Regresion: auth.service revoca refresh tokens por `jti`. Durante un tiempo el
// schema.prisma definia esa columna como `token`, asi que TODA revocacion
// lanzaba "Unknown argument `jti`" y el logout no invalidaba nada (la tabla
// RevokedToken permanecia vacia). Estos tests fijan el contrato.
//
// Se mockea Prisma (Map en memoria) para no depender de la BD. No se importa
// ../app a proposito: arrastra servicios con desfases de tipos ajenos a auth.
jest.mock('../config/database', () => {
  const revocados = new Map<string, { jti: string; userId: string; expiresAt: Date }>();
  return {
    __revocados: revocados,
    prisma: {
      user: { findUnique: jest.fn(() => Promise.resolve(null)) },
      revokedToken: {
        findUnique: jest.fn(({ where: { jti } }: { where: { jti: string } }) =>
          Promise.resolve(revocados.get(jti) ?? null),
        ),
        create: jest.fn(({ data }: { data: { jti: string; userId: string; expiresAt: Date } }) => {
          revocados.set(data.jti, data);
          return Promise.resolve(data);
        }),
        upsert: jest.fn(
          ({ where: { jti }, create }: { where: { jti: string }; create: { jti: string; userId: string; expiresAt: Date } }) => {
            if (!revocados.has(jti)) revocados.set(jti, create);
            return Promise.resolve(revocados.get(jti));
          },
        ),
        deleteMany: jest.fn(() => Promise.resolve({ count: 0 })),
      },
    },
    connectDatabase: jest.fn(),
    disconnectDatabase: jest.fn(),
  };
});

import jwtB3 from 'jsonwebtoken';
import { config as configB3 } from '../config/env';
import { authService, sesionCerrada, sesionDeBd } from '../services/auth.service';
import { prisma } from '../config/database';

/** Extrae el jti del payload sin verificar firma. */
function jtiDe(token: string): string {
  return JSON.parse(Buffer.from(token.split('.')[1], 'base64').toString()).jti;
}

const revokedToken = prisma.revokedToken as unknown as {
  findUnique: jest.Mock;
  create: jest.Mock;
  upsert: jest.Mock;
};

describe('revocacion de refresh tokens', () => {
  it('logout persiste el jti en RevokedToken', async () => {
    const refresh = authService.signRefreshToken('u-1');
    const jti = jtiDe(refresh);

    await authService.logout(refresh);

    const fila = await revokedToken.findUnique({ where: { jti } });
    expect(fila).not.toBeNull();
    expect(fila.userId).toBe('u-1');
  });

  it('guarda el jti, NO el JWT completo (la columna es jti, no token)', async () => {
    const refresh = authService.signRefreshToken('u-2');
    const jti = jtiDe(refresh);

    await authService.logout(refresh);

    const fila = await revokedToken.findUnique({ where: { jti } });
    expect(fila).toHaveProperty('jti', jti);
    expect(fila).not.toHaveProperty('token');
    // Un jti es un UUID, no un JWT: si esto falla es que se guardo el token entero.
    expect(fila.jti).not.toContain('.');
  });

  it('refresh rechaza un token ya revocado', async () => {
    const refresh = authService.signRefreshToken('u-3');
    await authService.logout(refresh);

    await expect(authService.refresh(refresh)).rejects.toThrow(/revocado/i);
  });

  it('refresh deja pasar un token NO revocado hasta la carga de usuario', async () => {
    const refresh = authService.signRefreshToken('u-4', undefined, 's4');

    // El usuario mockeado no existe: llegar a este error prueba que la
    // comprobacion de revocacion se supero sin bloquear.
    await expect(authService.refresh(refresh)).rejects.toThrow(/Usuario inactivo o inexistente/i);
  });

  it('logout es idempotente', async () => {
    const refresh = authService.signRefreshToken('u-5');

    await authService.logout(refresh);
    await expect(authService.logout(refresh)).resolves.toBeUndefined();
  });

  it('logout con un token invalido no lanza', async () => {
    await expect(authService.logout('esto-no-es-un-jwt')).resolves.toBeUndefined();
    expect(revokedToken.create).not.toHaveBeenCalled();
  });
});

// AUT-04: cerrar sesion no invalidaba nada en el servidor. El token de acceso
// seguia valiendo sus 24 h y el refresh se podia encadenar sin fin. Ahora los
// dos tokens de una sesion comparten `sid` y el logout lo revoca.
describe('cerrar sesion revoca la sesion entera (sid)', () => {
  const HASH = 'hash-de-prueba';
  const CLAIMS = { userId: 'u-s', email: 'u-s@test.local', roles: [], companies: [] };
  const USUARIO = { id: 'u-s', email: 'u-s@test.local', isActive: true, isGlobalAdmin: false, passwordHash: HASH, debeCambiarContrasena: false, contrasenaProvisionalHasta: null, memberships: [] };
  const sidDe = (token: string): string => JSON.parse(Buffer.from(token.split('.')[1], 'base64').toString()).sid;
  const user = prisma.user as unknown as { findUnique: jest.Mock };

  it('los dos tokens de una sesion llevan el mismo sid, y cada sesion el suyo', () => {
    const a = authService.tokensDeSesion(CLAIMS, { id: 'u-s', passwordHash: HASH });
    const b = authService.tokensDeSesion(CLAIMS, { id: 'u-s', passwordHash: HASH });
    expect(sidDe(a.token)).toBe(sidDe(a.refreshToken));
    expect(sidDe(a.token)).toMatch(/^[0-9a-f-]{36}$/);
    expect(sidDe(a.token)).not.toBe(sidDe(b.token));
  });

  it('logout SOLO con el token de acceso (lo que guarda el frontend): ese token deja de valer al momento', async () => {
    const s = authService.tokensDeSesion(CLAIMS, { id: 'u-s', passwordHash: HASH });
    user.findUnique.mockResolvedValue(USUARIO);
    expect((await sesionDeBd('u-s', sidDe(s.token)))?.cerrada).toBe(false);

    await authService.logout(undefined, s.token);

    expect(await sesionCerrada(sidDe(s.token))).toBe(true);
    expect((await sesionDeBd('u-s', sidDe(s.token)))?.cerrada).toBe(true);
    // Y su refresh tampoco: no se puede encadenar otra sesion desde el.
    await expect(authService.refresh(s.refreshToken)).rejects.toThrow(/sesi[oó]n se ha cerrado/i);
    user.findUnique.mockResolvedValue(null);
  });

  it('logout con el refresh token cierra tambien el token de acceso de esa sesion', async () => {
    const s = authService.tokensDeSesion(CLAIMS, { id: 'u-s', passwordHash: HASH });
    await authService.logout(s.refreshToken);
    expect(await sesionCerrada(sidDe(s.token))).toBe(true);
  });

  it('otra sesion del mismo usuario (abierta antes o despues) sigue valiendo', async () => {
    const vieja = authService.tokensDeSesion(CLAIMS, { id: 'u-s', passwordHash: HASH });
    const cerrada = authService.tokensDeSesion(CLAIMS, { id: 'u-s', passwordHash: HASH });
    await authService.logout(cerrada.refreshToken, cerrada.token);
    const nueva = authService.tokensDeSesion(CLAIMS, { id: 'u-s', passwordHash: HASH });
    expect(await sesionCerrada(sidDe(vieja.token))).toBe(false);
    expect(await sesionCerrada(sidDe(nueva.token))).toBe(false);
  });

  it('refrescar mantiene el sid; reutilizar un refresh ya usado cierra toda la sesion', async () => {
    const s = authService.tokensDeSesion(CLAIMS, { id: 'u-s', passwordHash: HASH });
    user.findUnique.mockResolvedValue(USUARIO);
    const r1 = await authService.refresh(s.refreshToken);
    expect(sidDe(r1.token)).toBe(sidDe(s.token));
    expect(sidDe(r1.refreshToken)).toBe(sidDe(s.token));
    expect(await sesionCerrada(sidDe(s.token))).toBe(false);

    // El refresh original vuelve a aparecer (copia robada o el original tras el robo).
    await expect(authService.refresh(s.refreshToken)).rejects.toThrow(/revocado/i);
    expect(await sesionCerrada(sidDe(s.token))).toBe(true);
    // El refresh nuevo, que salio del robado, tampoco vale ya.
    await expect(authService.refresh(r1.refreshToken)).rejects.toThrow(/sesi[oó]n se ha cerrado/i);
    user.findUnique.mockResolvedValue(null);
  });

  it('cerrar sesion con el token de acceso ya caducado tambien cierra la sesion (el refresh dura 7 dias)', async () => {
    const sid = '11111111-2222-3333-4444-555555555555';
    const caducado = authService.generateToken({ ...CLAIMS, sid }, -10);
    await authService.logout(undefined, caducado);
    expect(await sesionCerrada(sid)).toBe(true);
    // Con la firma mala, no.
    await authService.logout(undefined, `${authService.generateToken({ ...CLAIMS, sid: 'otro-sid' })}x`);
    expect(await sesionCerrada('otro-sid')).toBe(false);
  });

  it('un token sin sid (emitido antes de este cambio) no se da por cerrado', async () => {
    expect(await sesionCerrada(undefined)).toBe(false);
    // generateToken ya no emite sin sid (B3): el token viejo se firma a mano.
    const viejo = jwtB3.sign({ sub: CLAIMS.userId, email: CLAIMS.email }, configB3.jwtSecret, { expiresIn: '1h' });
    await expect(authService.logout(undefined, viejo)).resolves.toBeUndefined();
    await expect(authService.logout(authService.signRefreshToken('u-9'), undefined)).resolves.toBeUndefined();
  });
});
