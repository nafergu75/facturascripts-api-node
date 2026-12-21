/**
 * CFG-12: Swagger UI (/docs) y el router de documentacion (/api/docs...) se
 * servian sin autenticacion tambien en produccion, y anunciaban rutas que ya
 * no existen. En produccion no se montan; fuera de produccion /docs sigue.
 * Ademas, las respuestas JSON llevan una CSP cerrada y todas una
 * Permissions-Policy que desactiva camara, microfono y geolocalizacion.
 */
import type { Express } from 'express';
import { existsSync } from 'fs';
import { join } from 'path';
import request from 'supertest';

function appCon(isProd: boolean): Express {
  let app!: Express;
  jest.isolateModules(() => {
    jest.doMock('../config/env', () => {
      const real = jest.requireActual('../config/env');
      return { ...real, config: { ...real.config, isProd, nodeEnv: isProd ? 'production' : real.config.nodeEnv } };
    });
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    app = require('../app').createApp();
  });
  jest.dontMock('../config/env');
  return app;
}

describe('documentacion de la API segun el entorno', () => {
  it('no hay carpeta public/: Vercel la serviria como estaticos (swagger.html, openapi.json)', () => {
    const raiz = join(__dirname, '..', '..');
    expect(existsSync(join(raiz, 'public'))).toBe(false);
    expect(existsSync(join(raiz, 'src', 'routes', 'docs.ts'))).toBe(false);
  });

  it('en produccion /docs/ y /api/docs ya no sirven documentacion', async () => {
    const app = appCon(true);
    // Caen en las rutas protegidas: 401 sin sesion (o 404), nunca Swagger ni la especificacion.
    for (const ruta of ['/docs/', '/api/docs', '/api/docs/openapi.json']) {
      const r = await request(app).get(ruta);
      expect([401, 404]).toContain(r.status);
      expect(r.text).not.toMatch(/openapi|swagger|dev-login/i);
    }
  });

  it('en produccion /docs, /api/docs, /swagger.html y /openapi.json dan 401/404 sin informacion de la API', async () => {
    const app = appCon(true);
    // El 401 lo pone authMiddleware (routes/index.ts), que atiende cualquier ruta
    // desconocida: asi no se distingue una ruta existente de una inventada.
    for (const ruta of ['/docs', '/docs/', '/api/docs', '/swagger.html', '/openapi.json', '/docs/swagger-ui-init.js']) {
      const r = await request(app).get(ruta);
      expect([401, 404]).toContain(r.status);
      expect(r.headers['content-type'] ?? '').not.toMatch(/text\/html|javascript/);
      // Solo un mensaje y el codigo: ni stack, ni rutas, ni la especificacion.
      expect(Object.keys(r.body).sort()).toEqual(['message', 'statusCode']);
      expect(r.text).not.toMatch(/openapi|swagger|paths|stack|at \w+ \(|\/companies|\/auth|dev-login/i);
      expect(r.text.length).toBeLessThan(200);
    }
  });

  it('fuera de produccion /docs/ sigue sirviendo Swagger UI', async () => {
    const app = appCon(false);
    const r = await request(app).get('/docs/');
    expect(r.status).toBe(200);
    expect(r.headers['content-security-policy']).toBeUndefined();
  });

  it('una respuesta JSON lleva la CSP cerrada y la Permissions-Policy', async () => {
    const app = appCon(true);
    const r = await request(app).get('/health');
    expect(r.headers['content-type']).toMatch(/application\/json/);
    expect(r.headers['content-security-policy']).toBe("default-src 'none'; frame-ancestors 'none'");
    expect(r.headers['permissions-policy']).toBe('camera=(), microphone=(), geolocation=()');
  });
});
