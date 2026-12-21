import { RequestHandler } from 'express';
import { config } from '../config/env';

/**
 * Cabeceras de seguridad equivalentes a las de `helmet`, implementadas a mano
 * para no añadir dependencias (entorno sin instalación de paquetes garantizada).
 *
 * Cubre OWASP "Security Headers": evita sniffing de MIME, clickjacking, fuga de
 * referer y, en producción, fuerza HTTPS (HSTS). Las respuestas JSON llevan una
 * CSP cerrada (no cargan nada ni se enmarcan); el resto (Swagger UI fuera de
 * producción, descargas de PDF/ZIP) no, para no romper estilos inline ni el
 * visor de PDF del navegador (CFG-12).
 */
const CSP_JSON = "default-src 'none'; frame-ancestors 'none'";

export const securityHeaders: RequestHandler = (_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-DNS-Prefetch-Control', 'off');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');

  // La CSP depende del tipo de la respuesta, que se conoce al escribir las cabeceras.
  const writeHead = res.writeHead;
  res.writeHead = function (this: typeof res, ...args: Parameters<typeof writeHead>) {
    const tipo = String(res.getHeader('Content-Type') ?? '');
    if (/^application\/json\b/i.test(tipo) && !res.getHeader('Content-Security-Policy')) {
      res.setHeader('Content-Security-Policy', CSP_JSON);
    }
    return writeHead.apply(this, args);
  } as typeof res.writeHead;

  // HSTS: solo en producción (en local rompería http://localhost).
  if (config.isProd) {
    res.setHeader('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
  }

  next();
};
