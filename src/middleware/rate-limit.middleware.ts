import { Request, RequestHandler, Response } from 'express';
import { DefinicionLimite, Reserva, sumarIntento } from '../services/limite-compartido.service';

export interface RateLimitOpts {
  ventanaMs?: number;
  max?: number;
  /**
   * Agrupacion de la cuota. Por defecto la IP. Usar `porEmail()` para limitar
   * por cuenta y frenar el brute-force distribuido (muchas IPs, un solo email).
   */
  keyGenerator?: (req: Request) => string;
  /**
   * Si true, las respuestas < 400 devuelven la cuota consumida. Evita que el
   * uso legitimo agote el limite: solo penaliza intentos fallidos.
   */
  soloFallos?: boolean;
  mensaje?: string;
  /** details del 429 (p. ej. { codigo }), para que la pantalla sepa que ha pasado. */
  detalles?: Record<string, unknown>;
  /**
   * Deja en `res.locals.devolverMarcaIp` una funcion que quita la marca de esta
   * peticion. La usa `limitePorUsuario`: una peticion con sesion valida cuenta en
   * la cuota de su usuario y no en la de la IP que comparte con sus companeros.
   */
  devolvible?: boolean;
}

/** Clave por cuenta, normalizada para que `A@X.com` y `a@x.com` compartan cuota. */
export function porEmail(req: Request): string {
  const email = String((req.body as { email?: unknown } | undefined)?.email ?? '')
    .trim()
    .toLowerCase();
  return `email:${email}`;
}

/**
 * Rate limiting basico en memoria (ventana deslizante simple).
 *
 * NOTA OWASP API4:2023 (Unrestricted Resource Consumption): la cuenta vive en
 * el proceso, asi que en Vercel cada instancia lleva la suya. Los limitadores
 * de SEGURIDAD (fallos de login por cuenta, cambio de contrasena por usuario,
 * comprobar-correo) comparten la cuenta en la base con `limiteCompartido` (mas
 * abajo, services/limite-compartido.service). Este queda como freno barato en
 * proceso: el global, el de Carmen, el de VERI*FACTU y los de por IP.
 */
export function rateLimit(opts: RateLimitOpts = {}): RequestHandler {
  const ventanaMs = opts.ventanaMs ?? 60_000;
  const max = opts.max ?? 120;
  const keyGenerator = opts.keyGenerator ?? ((req: Request) => req.ip ?? req.socket.remoteAddress ?? 'unknown');
  const soloFallos = opts.soloFallos ?? false;
  const mensaje = opts.mensaje ?? 'Demasiadas peticiones, intentalo mas tarde.';

  // Cada limitador tiene su PROPIO store: asi el limite estricto de /auth no se
  // mezcla con el global ni con el de /chat-assistant (antes compartian un Map).
  const hits = new Map<string, number[]>();
  let ultimaPurga = Date.now();

  /**
   * Barrido de claves caducadas. Sin esto el Map crece una entrada por cada
   * clave vista y nunca la suelta (fuga de memoria / DoS a largo plazo).
   * Se ejecuta como mucho una vez por ventana: O(n) amortizado, no por peticion.
   */
  function purgar(ahora: number): void {
    if (ahora - ultimaPurga < ventanaMs) return;
    ultimaPurga = ahora;
    for (const [clave, marcas] of hits) {
      const vivas = marcas.filter((t) => ahora - t < ventanaMs);
      if (vivas.length === 0) hits.delete(clave);
      else hits.set(clave, vivas);
    }
  }

  return (req, res, next) => {
    const ahora = Date.now();
    purgar(ahora);

    const clave = keyGenerator(req);
    const previos = (hits.get(clave) ?? []).filter((t) => ahora - t < ventanaMs);

    if (previos.length >= max) {
      hits.set(clave, previos); // persiste el filtrado: no reevaluar marcas muertas
      res.setHeader('Retry-After', Math.ceil(ventanaMs / 1000));
      res.status(429).json({ message: mensaje, statusCode: 429, ...(opts.detalles ? { details: opts.detalles } : {}) });
      return;
    }

    previos.push(ahora);
    hits.set(clave, previos);

    if (opts.devolvible) {
      let devuelta = false;
      // Se vuelve a leer el Map al devolver: la purga y cada peticion sustituyen el array.
      res.locals.devolverMarcaIp = () => {
        if (devuelta) return;
        devuelta = true;
        const marcas = hits.get(clave);
        if (!marcas) return;
        const i = marcas.indexOf(ahora);
        if (i !== -1) marcas.splice(i, 1);
        if (marcas.length === 0) hits.delete(clave);
      };
    }

    if (soloFallos) {
      res.on('finish', () => {
        if (res.statusCode >= 400) return; // fallo: la marca se queda
        const marcas = hits.get(clave);
        if (!marcas) return;
        const i = marcas.indexOf(ahora);
        if (i !== -1) marcas.splice(i, 1);
        if (marcas.length === 0) hits.delete(clave);
      });
    }

    next();
  };
}

/**
 * Cuota por USUARIO con sesion (bloque 7, B1). Va justo detras de authMiddleware:
 * la clave es el `userId` ya verificado, nunca una cabecera. Si la peticion pasa,
 * devuelve la marca que gasto en el limitador por IP de delante, de modo que
 * varias personas en la misma oficina (una sola IP) no se quitan cuota entre si.
 * Si responde 429 NO la devuelve: quien abusa con un token valido vuelve a
 * toparse con el corte por IP, que va antes de la consulta de sesion a la base.
 * En memoria, como el global: aproximado entre instancias y sin escrituras extra.
 */
export function limitePorUsuario(opts: Pick<RateLimitOpts, 'ventanaMs' | 'max' | 'mensaje'> = {}): RequestHandler {
  const porUsuario = rateLimit({
    ventanaMs: opts.ventanaMs,
    max: opts.max ?? 300,
    mensaje: opts.mensaje,
    keyGenerator: (req) => `usuario:${(req.user as { userId?: string } | undefined)?.userId ?? ''}`,
  });
  return (req, res, next) => {
    if (!(req.user as { userId?: string } | undefined)?.userId) return next(); // sin sesion: solo cuenta la IP
    porUsuario(req, res, () => {
      (res.locals.devolverMarcaIp as (() => void) | undefined)?.();
      next();
    });
  };
}

export interface LimiteCompartidoOpts extends DefinicionLimite {
  /** De quien es la cuenta (correo, `usuario:<id>`...). Se normaliza y se guarda con hash. */
  sujeto: (req: Request) => string;
  mensaje?: string;
  detalles?: Record<string, unknown>;
}

/** Reservas de la peticion, por ambito (res.locals.limites). */
type ReservasPeticion = Record<string, Reserva & { intentos: number }>;

/** La reserva que hizo `limiteCompartido` en esta peticion para ese ambito, si la hay. */
export function reservaDe(res: Response, ambito: string): (Reserva & { intentos: number }) | undefined {
  return (res.locals.limites as ReservasPeticion | undefined)?.[ambito];
}

/**
 * Limite COMPARTIDO entre instancias (CFG-09, AUT-03). Suma el intento en la
 * base ANTES de seguir (incremento atomico) y responde 429 si pasa de max: asi
 * N peticiones simultaneas, en una o en varias instancias, no pueden pasar
 * todas a la vez (leer y luego decidir si dejaria pasar a todas).
 *
 * Para los limites de «solo fallos» la peticion buena devuelve su reserva: el
 * servicio que comprueba la contrasena llama a devolverIntento(reservaDe(...))
 * con await y antes de responder (no en res.on('finish'), que en serverless
 * puede no llegar a ejecutarse).
 *
 * Si algo falla aqui se deja pasar: el servicio ya cae a memoria si la base no
 * responde, asi que esto es solo una red.
 */
export function limiteCompartido(opts: LimiteCompartidoOpts): RequestHandler {
  const mensaje = opts.mensaje ?? 'Demasiadas peticiones, intentalo mas tarde.';
  return async (req, res, next) => {
    let r: Awaited<ReturnType<typeof sumarIntento>>;
    try {
      r = await sumarIntento(opts.ambito, opts.sujeto(req), opts.ventanaMs);
    } catch {
      next();
      return;
    }
    const reservas = (res.locals.limites ??= {}) as ReservasPeticion;
    reservas[opts.ambito] = { ...r.reserva, intentos: r.intentos };
    if (r.intentos > opts.max) {
      res.setHeader('Retry-After', r.retryAfterS);
      res.status(429).json({ message: mensaje, statusCode: 429, ...(opts.detalles ? { details: opts.detalles } : {}) });
      return;
    }
    next();
  };
}
