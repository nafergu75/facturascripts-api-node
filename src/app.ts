import express, { Express, RequestHandler } from 'express';
import cors from 'cors';
import routes from './routes';
import { config } from './config/env';
import { logger } from './config/logger';
import { setupSwagger } from './docs/swagger';
import { errorMiddleware, notFoundHandler } from './middleware/error.middleware';
import { rateLimit, limitePorUsuario } from './middleware/rate-limit.middleware';
import { securityHeaders } from './middleware/security-headers.middleware';
import { requestLoggerMiddleware } from './middleware/request-logger.middleware';
import { badRequest, HttpError } from './utils/http-errors';
import { topeMensualAgotadoEnCache } from './services/carmen/presupuesto.service';
import { chatAssistantController } from './controllers/chatAssistant.controller';
import { verifactuController } from './controllers/verifactu.controller';
import { estadoOcr } from './config/azure';
import { prisma } from './config/database';
import { contextoPeticion } from './config/contextoPeticion';
import { exigirSecretoCron } from './utils/cronSecreto';

/** Rutas de Carmen (POST /companies/:companyId/chat-assistant...). */
const RUTA_CARMEN = /^\/companies\/[^/]+\/chat-assistant(?:\/|$)/;

/**
 * Rutas del lector de facturas que aceptan el archivo en base64 dentro del JSON.
 * La barra final va en un lookahead: si entrara en lo que casa, Express no
 * aplicaria el parser a las subrutas (/extraer-ia...).
 */
const RUTA_LECTOR = /^\/companies\/[^/]+\/(?:income-reader|invoice-extractor|gastos-extractor|ingresos-extractor)(?=\/|$)/;

/** Tope del cuerpo JSON y de formulario de una ruta normal (SEG-07). */
export const LIMITE_CUERPO = '1mb';

/** Tope de las subidas e importaciones: el de Vercel (~4,5 MB, CFG-14). */
export const LIMITE_SUBIDA = '4.5mb';

/**
 * Rutas de subida e importacion que reciben ficheros o datos grandes como JSON
 * o formulario y conservan los 4,5 MB (SEG-07): extractos (treasury y bancos),
 * importaciones (nominas, productos), puesta en marcha, arranque, archivo,
 * cierres (base64 y /upload), certificado VERI*FACTU, logo e imagenes de la
 * factura y la diligencia de legalizacion (base64). Las de multipart no
 * pasan por estos parsers, pero quedan aqui por si mandan JSON. La barra final
 * va en un lookahead, como en RUTA_LECTOR.
 */
const RUTA_SUBIDA = new RegExp(
  '^(?:/companies/[^/]+/(?:' +
    [
      'archivo',
      'arranque',
      'puesta-en-marcha',
      'nominas/importar',
      'productos/importar',
      'treasury/bank-accounts/[^/]+/statements',
      'bancos/cuentas/[^/]+/importar-csv',
      'accounting/closures',
      'verifactu/certificado',
      'legal-config/logo',
      'ajustes-facturacion/imagenes',
    ].join('|') +
    ')|/legalization-packages/[^/]+/diligence)(?=/|$)',
);

const parserCarmen = express.json({ limit: '16kb' });
const jsonCarmen: RequestHandler = (req, res, next) =>
  parserCarmen(req, res, (err?: unknown) => {
    if (!err) return next();
    const tipo = (err as { type?: string }).type;
    if (tipo === 'entity.too.large') return next(new HttpError(413, 'El mensaje es demasiado largo.'));
    return next(badRequest('El cuerpo de la peticion no es un JSON valido.'));
  });

/**
 * Tiempo maximo de GET /health/bd. TiDB, al despertar, puede tardar mas de 5 s
 * (config/reintentoConexion.ts) y una consulta en crudo no se reintenta: con
 * menos margen la vigilancia avisaria de caidas que no existen.
 */
export const TIMEOUT_BD_MS = 10_000;

export interface OpcionesApp {
  /** Solo para tests: tiempo maximo de /health/bd. */
  timeoutBdMs?: number;
  /** Peticiones por minuto y por IP de quien NO trae sesion valida (por defecto 300). */
  limiteIp?: number;
  /** Peticiones por minuto de cada usuario con sesion (por defecto 300). */
  limiteUsuario?: number;
}

/** Crea y configura la instancia de Express. */
export function createApp(opciones: OpcionesApp = {}): Express {
  const app = express();

  app.disable('x-powered-by'); // no revelar el motor (Express)
  app.set('trust proxy', 1); // detras de un reverse-proxy: req.ip real para rate limiting

  app.use(securityHeaders); // cabeceras de seguridad (helmet-equivalente)

  // CORS restrictivo: solo los origenes configurados (config.corsOrigins).
  // Las peticiones sin Origin (curl, server-to-server, healthchecks) se permiten.
  app.use(
    cors({
      origin: (origin, cb) => {
        if (!origin || config.corsOrigins.includes(origin)) return cb(null, true);
        // Denegar sin lanzar: el navegador bloquea (no recibe Allow-Origin) y
        // evitamos un 500 ruidoso en cada peticion de origen no permitido.
        logger.warn(`CORS bloqueado para origen no permitido: ${origin}`);
        return cb(null, false);
      },
      credentials: true,
    }),
  );

  // OWASP API4: limita consumo. Por IP para lo que llega sin sesion; las peticiones con
  // sesion valida devuelven su marca y cuentan por usuario (routes/index, tras authMiddleware).
  app.use(rateLimit({ ventanaMs: 60_000, max: opciones.limiteIp ?? 300, devolvible: true }));
  app.locals.limitePorUsuario = limitePorUsuario({ ventanaMs: 60_000, max: opciones.limiteUsuario ?? 300 });
  // Carmen: cuerpos de 16 KB como mucho. Va antes del parser general, que ya no
  // vuelve a leer un cuerpo leido (body-parser marca req._body).
  app.use(RUTA_CARMEN, jsonCarmen);
  // El lector de facturas puede recibir el archivo como JSON en base64 (~33 %
  // mas grande que el binario): conserva sus 20 MB. Va antes del parser general.
  app.use(RUTA_LECTOR, express.json({ limit: '20mb' }));
  app.use(RUTA_LECTOR, express.urlencoded({ extended: true, limit: '20mb' }));
  // Subidas e importaciones: 4,5 MB, lo que Vercel deja pasar por peticion
  // (CFG-14). Van antes del parser general.
  app.use(RUTA_SUBIDA, express.json({ limit: LIMITE_SUBIDA }));
  app.use(RUTA_SUBIDA, express.urlencoded({ extended: true, limit: LIMITE_SUBIDA }));
  // El resto, 1 MB (SEG-07). Lo que pase de ahi es un 413 en castellano con el
  // limite de la ruta (error.middleware).
  app.use(express.json({ limit: LIMITE_CUERPO }));
  app.use(express.urlencoded({ extended: true, limit: LIMITE_CUERPO }));
  // IP y User-Agent de la peticion para la auditoria (SEG-14). Despues de los
  // parsers: su callback llega desde el stream, fuera de cualquier contexto.
  app.use(contextoPeticion);

  // Logger de requests para detección de endpoints muertos
  // Guarda en logs/requests.jsonl: timestamp, method, path, statusCode, duration.
  // Solo en desarrollo o con REQUEST_LOG=1 (SOB-12): en produccion sacaba a los
  // logs de Vercel una linea por peticion con userId y companyId.
  if (config.nodeEnv === 'development' || process.env.REQUEST_LOG === '1') {
    app.use(requestLoggerMiddleware);
  }

  // Healthcheck global publico (CFG-19): solo dice que la API esta viva, sin
  // describir la configuracion del servidor.
  app.get('/health', (_req, res) => {
    res.status(200).json({ ok: true });
  });

  // Detalle del healthcheck (CFG-19): PRESENCIA de variables de entorno (nunca el
  // valor) para verificar tras desplegar en Vercel que la config se lee bien.
  // Protegido con Authorization: Bearer CRON_SECRET en tiempo constante: 503 si
  // no hay secreto configurado, 401 sin cabecera o si no casa.
  app.get('/health/detalle', (req, res, next) => {
    try {
      exigirSecretoCron(req);
    } catch (err) {
      return next(err);
    }
    res.status(200).json({
      ok: true,
      status: 'up',
      uptime: process.uptime(),
      env: {
        NODE_ENV: process.env.NODE_ENV ?? null,
        DATABASE_URL: !!process.env.DATABASE_URL,
        JWT_SECRET: !!process.env.JWT_SECRET,
        ENCRYPTION_KEY: !!process.env.ENCRYPTION_KEY,
        ANTHROPIC_API_KEY: !!process.env.ANTHROPIC_API_KEY,
      },
      // Sin importes. topeAgotado es lo ultimo que ha visto esta instancia (null si aun nada).
      carmen: { llmActivo: config.carmen.llmActivo && !!config.anthropicApiKey, topeAgotado: topeMensualAgotadoEnCache() },
      // Lector de facturas: si Azure esta configurado y que lector se usa (sin valores).
      ocr: estadoOcr(),
      // VERI*FACTU: si el candado deja enviar a la AEAT de verdad y el entorno de Vercel que ve (production, preview o null).
      verifactu: { produccion: config.verifactu.produccion, vercelEnv: process.env.VERCEL_ENV ?? null },
    });
  });

  // Vigilancia (CFG-06): la base responde. La llama la comprobacion programada
  // de GitHub Actions (.github/workflows/vigilancia.yml). Publica y sin detalle:
  // el mensaje de error puede llevar el host, asi que solo va al log su nombre.
  // El limite global de 300/min ya la protege. /health y /health/detalle no se tocan.
  app.get('/health/bd', async (_req, res) => {
    const inicio = Date.now();
    const timeoutMs = opciones.timeoutBdMs ?? TIMEOUT_BD_MS;
    let temporizador: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        prisma.$queryRaw`SELECT 1`,
        new Promise((_resolve, reject) => {
          temporizador = setTimeout(() => reject(Object.assign(new Error('timeout'), { name: 'TimeoutBD' })), timeoutMs);
        }),
      ]);
      res.status(200).json({ ok: true, bd: 'ok', ms: Date.now() - inicio });
    } catch (err) {
      logger.error('[health/bd] la base no responde', { error: (err as { name?: string })?.name ?? 'Error' });
      res.status(503).json({ ok: false, bd: 'caida' });
    } finally {
      if (temporizador) clearTimeout(temporizador);
    }
  });

  // Documentacion (Swagger UI): solo fuera de produccion. En produccion seria
  // publica, sin autenticacion, y describe la API entera (CFG-12).
  if (!config.isProd) {
    try {
      setupSwagger(app, '/docs');
    } catch (err) {
      logger.warn(`No se pudo montar la documentacion Swagger (no es critico): ${(err as Error).message}`);
    }
  }

  // Tareas programadas (Vercel Cron, ver vercel.json). Se protegen con CRON_SECRET.
  app.get('/cron/carmen-purga', chatAssistantController.cronPurga);
  // Envio de VERI*FACTU a la AEAT. No va en vercel.json (en el plan Hobby un cron
  // de mas de una vez al dia hace fallar el despliegue): lo llama un planificador
  // externo, que suele usar POST; la purga diaria de arriba hace de red de seguridad.
  app.get('/cron/verifactu-envio', verifactuController.cronEnvio);
  app.post('/cron/verifactu-envio', verifactuController.cronEnvio);
  // Verificacion diaria de la cadena de VERI*FACTU (spec 6.7). Tampoco va en
  // vercel.json: anadir un cron es decision del propietario (plan de Vercel).
  app.get('/cron/verifactu-verificacion', verifactuController.cronVerificacion);
  app.post('/cron/verifactu-verificacion', verifactuController.cronVerificacion);

  // Rutas de la API
  app.use('/', routes);

  // 404 y manejador de errores (siempre al final)
  app.use(notFoundHandler);
  app.use(errorMiddleware);

  return app;
}

export const app = createApp();
export default app;
