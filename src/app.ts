import express, { Express, RequestHandler } from 'express';
import cors from 'cors';
import routes from './routes';
import docsRouter from './routes/docs';
import { config } from './config/env';
import { logger } from './config/logger';
import { setupSwagger } from './docs/swagger';
import { errorMiddleware, notFoundHandler } from './middleware/error.middleware';
import { rateLimit } from './middleware/rate-limit.middleware';
import { securityHeaders } from './middleware/security-headers.middleware';
import { requestLoggerMiddleware } from './middleware/request-logger.middleware';
import { badRequest, HttpError } from './utils/http-errors';
import { topeMensualAgotadoEnCache } from './services/carmen/presupuesto.service';
import { chatAssistantController } from './controllers/chatAssistant.controller';
import { verifactuController } from './controllers/verifactu.controller';
import { estadoOcr } from './config/azure';

/** Rutas de Carmen (POST /companies/:companyId/chat-assistant...). */
const RUTA_CARMEN = /^\/companies\/[^/]+\/chat-assistant(?:\/|$)/;

const parserCarmen = express.json({ limit: '16kb' });
const jsonCarmen: RequestHandler = (req, res, next) =>
  parserCarmen(req, res, (err?: unknown) => {
    if (!err) return next();
    const tipo = (err as { type?: string }).type;
    if (tipo === 'entity.too.large') return next(new HttpError(413, 'El mensaje es demasiado largo.'));
    return next(badRequest('El cuerpo de la peticion no es un JSON valido.'));
  });

/** Crea y configura la instancia de Express. */
export function createApp(): Express {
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

  app.use(rateLimit({ ventanaMs: 60_000, max: 300 })); // OWASP API4: limita consumo
  // Carmen: cuerpos de 16 KB como mucho. Va antes del parser general, que ya no
  // vuelve a leer un cuerpo leido (body-parser marca req._body).
  app.use(RUTA_CARMEN, jsonCarmen);
  // 20mb: el lector de facturas envia archivos (hasta 15MB) como JSON en base64
  // (~33% mas grande que el binario original).
  app.use(express.json({ limit: '20mb' }));
  app.use(express.urlencoded({ extended: true, limit: '20mb' }));

  // Logger de requests para detección de endpoints muertos
  // Guarda en logs/requests.jsonl: timestamp, method, path, statusCode, duration
  if (config.nodeEnv === 'development' || config.nodeEnv === 'production') {
    app.use(requestLoggerMiddleware);
  }

  // Healthcheck global. Reporta PRESENCIA de variables de entorno (nunca el
  // valor) para verificar tras desplegar en Vercel que la config se lee bien.
  app.get('/health', (_req, res) => {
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

  // Documentacion (Swagger UI)
  try {
    setupSwagger(app, '/docs');
  } catch (err) {
    console.warn('Swagger setup failed (non-critical):', (err as Error).message);
  }

  // Documentación interactiva (OpenAPI spec y módulos)
  app.use('/api', docsRouter);

  // Tareas programadas (Vercel Cron, ver vercel.json). Se protegen con CRON_SECRET.
  app.get('/cron/carmen-purga', chatAssistantController.cronPurga);
  // Envio de VERI*FACTU a la AEAT. No va en vercel.json (en el plan Hobby un cron
  // de mas de una vez al dia hace fallar el despliegue): lo llama un planificador
  // externo, que suele usar POST; la purga diaria de arriba hace de red de seguridad.
  app.get('/cron/verifactu-envio', verifactuController.cronEnvio);
  app.post('/cron/verifactu-envio', verifactuController.cronEnvio);

  // Rutas de la API
  app.use('/', routes);

  // 404 y manejador de errores (siempre al final)
  app.use(notFoundHandler);
  app.use(errorMiddleware);

  return app;
}

export const app = createApp();
export default app;
