/**
 * AUT-08: el seed (prisma/seed.ts) crea demo@empresa.com. Antes solo miraba
 * NODE_ENV y VERCEL para exigir SEED_DEMO_PASSWORD: con NODE_ENV=development
 * contra una base REMOTA (produccion) ponia 'demo1234', que es publica, y el
 * update del upsert reescribia la contrasena y reactivaba la cuenta.
 */
import { actualizacionDemo, contrasenaDemo, esBaseDeDatosLocal, exigirBaseDeDesarrollo } from '../utils/seed-demo';

const REMOTA = 'mysql://usuario:clave@db.ejemplo-remoto.com:3306/conta';
const LOCAL = 'mysql://root@127.0.0.1:3306/conta';

describe('seed: contrasena del usuario demo', () => {
  it('base remota con NODE_ENV=development y sin SEED_DEMO_PASSWORD: aborta', () => {
    expect(() => contrasenaDemo({ NODE_ENV: 'development', DATABASE_URL: REMOTA })).toThrow(/SEED_DEMO_PASSWORD/);
  });

  it('base local en desarrollo: demo1234 como siempre', () => {
    expect(contrasenaDemo({ NODE_ENV: 'development', DATABASE_URL: LOCAL })).toBe('demo1234');
    expect(contrasenaDemo({ DATABASE_URL: 'mysql://root@localhost/conta' })).toBe('demo1234');
  });

  it('produccion o Vercel sin SEED_DEMO_PASSWORD: aborta aunque la base sea local', () => {
    expect(() => contrasenaDemo({ NODE_ENV: 'production', DATABASE_URL: LOCAL })).toThrow(/SEED_DEMO_PASSWORD/);
    expect(() => contrasenaDemo({ VERCEL: '1', DATABASE_URL: LOCAL })).toThrow(/SEED_DEMO_PASSWORD/);
  });

  it('con SEED_DEMO_PASSWORD se usa esa (minimo 12)', () => {
    expect(contrasenaDemo({ SEED_DEMO_PASSWORD: 'una-larga-de-prueba', DATABASE_URL: REMOTA })).toBe('una-larga-de-prueba');
    expect(() => contrasenaDemo({ SEED_DEMO_PASSWORD: 'corta', DATABASE_URL: LOCAL })).toThrow(/12/);
  });

  it('reconoce las bases locales y no se fia de una URL rara', () => {
    for (const u of [LOCAL, 'mysql://root@localhost:3397/x', 'mysql://root@[::1]:3306/x', 'mysql://root@host.docker.internal:3306/x']) {
      expect(`${u} ${esBaseDeDatosLocal(u)}`).toBe(`${u} true`);
    }
    for (const u of [REMOTA, undefined, '', 'no-es-una-url', 'mysql://root@127.0.0.1.ejemplo.com/x']) {
      expect(`${u} ${esBaseDeDatosLocal(u)}`).toBe(`${u} false`);
    }
  });
});

describe('scripts de datos demo: solo contra una base local de desarrollo (SOB-01)', () => {
  // scripts/seed-demo-data.ts borra las facturas de 'Empresa Demo' y
  // seed-test-data.ts crea una empresa: nunca en produccion.
  it('aborta con NODE_ENV=production, en Vercel o con una base remota', () => {
    expect(() => exigirBaseDeDesarrollo({ NODE_ENV: 'production', DATABASE_URL: LOCAL })).toThrow(/produccion/);
    expect(() => exigirBaseDeDesarrollo({ VERCEL: '1', DATABASE_URL: LOCAL })).toThrow(/produccion/);
    expect(() => exigirBaseDeDesarrollo({ NODE_ENV: 'development', DATABASE_URL: REMOTA })).toThrow(/local/);
    expect(() => exigirBaseDeDesarrollo({})).toThrow(/local/);
  });

  it('deja seguir en desarrollo contra una base local', () => {
    expect(() => exigirBaseDeDesarrollo({ NODE_ENV: 'development', DATABASE_URL: LOCAL })).not.toThrow();
    expect(() => exigirBaseDeDesarrollo({ DATABASE_URL: 'mysql://root@localhost:3397/x' })).not.toThrow();
  });
});

describe('seed: re-ejecutarlo no pisa la cuenta demo', () => {
  it('sin SEED_RESET_DEMO=1 el update no toca la contrasena ni reactiva la cuenta', () => {
    expect(actualizacionDemo({}, 'hash')).toEqual({});
  });

  it('con SEED_RESET_DEMO=1 repone la contrasena y la activa', () => {
    expect(actualizacionDemo({ SEED_RESET_DEMO: '1' }, 'hash')).toEqual({ isActive: true, passwordHash: 'hash' });
  });
});
