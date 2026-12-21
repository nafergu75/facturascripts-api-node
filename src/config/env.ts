import dotenv from 'dotenv';
import { z } from 'zod';
import { logger } from './logger';

dotenv.config();

const envSchema = z.object({
  PORT: z.coerce.number().int().positive().default(3000),
  // Por defecto 'production': si el despliegue olvida definir NODE_ENV, la API
  // debe quedar en modo estricto, nunca en el relajado de desarrollo.
  NODE_ENV: z.enum(['development', 'production', 'test']).default('production'),

  // Solo abre POST /auth/dev-login en desarrollo local (NODE_ENV=development,
  // este flag a '1' y fuera de Vercel). Ya no acepta tokens sin firma ni
  // cualquier companyId (SOB-06): ese atajo se ha quitado.
  ALLOW_INSECURE_DEV_AUTH: z.string().optional(),

  // BD propia (MySQL via Prisma)
  DATABASE_URL: z.string().min(1),

  // Clave de cifrado AES-256-GCM: 32 bytes en hex (64 caracteres)
  ENCRYPTION_KEY: z.string().regex(/^[0-9a-fA-F]{64}$/, 'ENCRYPTION_KEY debe ser 64 caracteres hex (32 bytes)'),

  // Secreto JWT de la capa Node. Longitud y texto de ejemplo: problemaJwtSecret (AUT-12).
  JWT_SECRET: z.string().min(1),

  // FacturaScripts por defecto (solo lo usa el seed; en runtime cada empresa trae los suyos)
  FS_API_URL: z.string().url().optional(),
  FS_API_KEY: z.string().optional(),

  // Claude API (Anthropic). La usan el lector de facturas y, si se enciende, la
  // capa de IA de Carmen. Opcional: sin ella Carmen responde con los datos de la
  // app y sus fichas, sin IA.
  ANTHROPIC_API_KEY: z.string().optional(),

  // Carmen y CRON_SECRET se leen aparte (leerCarmen): una errata en ellas no
  // impide arrancar la API; deja la IA apagada o el cron sin configurar.

  // Origenes permitidos por CORS (lista separada por comas). En produccion es
  // OBLIGATORIO acotar a los dominios del frontend. Por defecto, los puertos de
  // desarrollo de los dos frontends Vite (5173/4173 y 5174/4174) y la propia API.
  CORS_ORIGIN: z.string().optional(),
});

/** Longitud minima de JWT_SECRET (32 bytes de azar: 64 caracteres hexadecimales o 43 en base64). */
export const JWT_SECRET_MINIMO = 32;

/** Textos de relleno tipicos de un .env de ejemplo. */
const TEXTO_DE_EJEMPLO = /cambia|change[-_ ]?me|ejemplo|example|placeholder|x{6,}/i;

/** Valores de JWT_SECRET publicados en el repo (ejemplos y valores por defecto de scripts y tests). */
const SECRETOS_CONOCIDOS = new Set([
  'cambia-esto-por-un-secreto-largo-y-aleatorio', // .env.example
  'test-secret', // antiguo jest.setup
  'solo-para-migrar-subcuentas', // scripts/migrar-subcuentas-terceros.sh
  'no-se-usa',
]);

/**
 * AUT-12 / SEG-10. 'corto' si JWT_SECRET mide menos de 32 caracteres, 'ejemplo'
 * si es un texto de ejemplo o un valor publicado, null si vale. Un secreto corto
 * o conocido deja fabricar tokens de cualquiera (con su huella `pwd` aparte).
 */
export function problemaJwtSecret(secreto: string | undefined): 'corto' | 'ejemplo' | null {
  const s = secreto ?? '';
  if (s.length < JWT_SECRET_MINIMO) return 'corto';
  if (SECRETOS_CONOCIDOS.has(s.trim()) || TEXTO_DE_EJEMPLO.test(s)) return 'ejemplo';
  return null;
}

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  // Solo los nombres de las variables: los mensajes de zod pueden citar el valor.
  logger.error(`Variables de entorno invalidas: ${Object.keys(parsed.error.flatten().fieldErrors).join(', ')}`);
  throw new Error('Configuracion de entorno invalida. Revisa tu archivo .env (ver .env.example).');
}

const env = parsed.data;

// AUT-12: en desarrollo y en test, un JWT_SECRET corto o de ejemplo impide
// arrancar. En produccion NO (tumbaria la API si el secreto de Vercel no
// cumpliera, y alli es "sensitive" y no se puede leer): avisosEntorno() lo
// avisa en el log, sin el valor ni su longitud, y se cambia en el panel de Vercel.
const problemaJwt = problemaJwtSecret(env.JWT_SECRET);
if (problemaJwt && env.NODE_ENV !== 'production') {
  const motivo = problemaJwt === 'corto' ? `no cumple el minimo de ${JWT_SECRET_MINIMO} caracteres` : 'es un texto de ejemplo';
  logger.error(`JWT_SECRET ${motivo}. Genera uno nuevo (openssl rand -hex 32).`);
  throw new Error(`Configuracion de entorno invalida: JWT_SECRET ${motivo}. Revisa tu archivo .env (ver .env.example).`);
}

/**
 * true si la URL de la BD exige TLS con el certificado verificado. Con Prisma 5 y
 * el conector mysql (sin adapter) eso es solo sslaccept=strict: Prisma ignora
 * ssl=... y sslmode=..., asi que esos parametros no cuentan.
 */
function bdConTlsVerificado(url: string | undefined): boolean {
  if (!url) return false;
  try {
    const q = new URL(url).searchParams;
    return q.get('sslaccept') === 'strict';
  } catch {
    return false;
  }
}

/**
 * Avisos de configuracion de produccion (SEG-10, CFG-13). Solo AVISAN: la API arranca
 * igual, porque un rechazo al arrancar podria dejar produccion caida si la
 * variable de Vercel no cumple. Nunca llevan el valor (ni la URL ni el host).
 * Pasarlos a error de arranque es decision del propietario, tras comprobar
 * los valores en Vercel.
 */
export function avisosEntorno(fuente: NodeJS.ProcessEnv = process.env): string[] {
  if ((fuente.NODE_ENV ?? 'production') !== 'production') return [];
  const avisos: string[] = [];
  if (!bdConTlsVerificado(fuente.DATABASE_URL)) {
    avisos.push(
      'AVISO DE SEGURIDAD: DATABASE_URL no exige TLS con el certificado verificado. Añade sslaccept=strict a la URL (Prisma ignora ssl= y sslmode=).',
    );
  }
  // AUT-12 / CFG-13: secreto corto o texto de ejemplo. Nunca el valor ni su longitud.
  const jwt = problemaJwtSecret(fuente.JWT_SECRET);
  if (jwt === 'corto') {
    avisos.push(`AVISO DE SEGURIDAD: JWT_SECRET no cumple el minimo de ${JWT_SECRET_MINIMO} caracteres. Genera uno nuevo (openssl rand -hex 32) y cambialo.`);
  } else if (jwt === 'ejemplo') {
    avisos.push('AVISO DE SEGURIDAD: JWT_SECRET parece el texto de ejemplo de .env.example. Genera uno nuevo (openssl rand -hex 32) y cambialo.');
  }
  if (!fuente.CORS_ORIGIN?.trim()) {
    avisos.push('AVISO DE CONFIGURACION: falta CORS_ORIGIN. La API solo admite los origenes de localhost: pon los dominios del frontend.');
  }
  if (!fuente.BLOB_READ_WRITE_TOKEN?.trim()) {
    avisos.push('AVISO DE CONFIGURACION: falta BLOB_READ_WRITE_TOKEN. Los ficheros se guardan en el disco del servidor, que en Vercel no se conserva.');
  }
  return avisos;
}

for (const aviso of avisosEntorno(process.env)) logger.error(aviso);

// ---------------- Carmen y tareas programadas ----------------
//
// Van fuera de envSchema a proposito: si fallaran ahi, una errata en una opcion
// de Carmen (que viene apagada) tumbaria la API entera, login incluido. Aqui un
// valor no valido se avisa en el log y deja el modo seguro: la IA APAGADA (asi
// tampoco cambia el gasto sin avisar) y, si es CRON_SECRET, el cron sin
// configurar (responde 503).

const MODELOS_CARMEN = ['claude-haiku-4-5-20251001', 'claude-haiku-4-5'] as const;
type ModeloCarmen = (typeof MODELOS_CARMEN)[number];

/** Admite la coma decimal ("2,5"). */
const numeroCarmen = (opciones: { entero?: boolean; max?: number } = {}) =>
  z.preprocess(
    (v) => (typeof v === 'string' ? v.trim().replace(',', '.') : v),
    (opciones.entero ? z.coerce.number().int() : z.coerce.number()).positive().max(opciones.max ?? Number.MAX_SAFE_INTEGER),
  );

const carmenSchema = z.object({
  // Solo Haiku 4.5: los topes y la reserva por pregunta estan pensados para su precio.
  CARMEN_MODELO: z.enum(MODELOS_CARMEN).default('claude-haiku-4-5-20251001'),
  // Tope de gasto de la IA en el mes, para todas las empresas juntas (euros, 1 $ = 1 €).
  CARMEN_TOPE_MENSUAL_EUR: numeroCarmen().default(5),
  // Preguntas a la IA por dia: por empresa y por usuario.
  CARMEN_TOPE_EMPRESA_DIA: numeroCarmen({ entero: true }).default(100),
  CARMEN_TOPE_USUARIO_DIA: numeroCarmen({ entero: true }).default(15),
  // Mensajes a Carmen por usuario y dia, de cualquier tipo (freno contra abusos).
  CARMEN_MENSAJES_USUARIO_DIA: numeroCarmen({ entero: true }).default(300),
  // Tokens de salida de cada respuesta de la IA (500 como maximo).
  CARMEN_MAX_TOKENS_SALIDA: numeroCarmen({ entero: true, max: 500 }).default(500),
});
const CARMEN_POR_DEFECTO = carmenSchema.parse({});

interface ConfigCarmen {
  llmActivo: boolean;
  modelo: ModeloCarmen;
  topeMensualEur: number;
  topeEmpresaDia: number;
  topeUsuarioDia: number;
  mensajesUsuarioDia: number;
  maxTokensSalida: number;
}

/** Variables vacias = sin definir (en Vercel o en un .env se quedan a veces como ""). */
function sinVacias(fuente: NodeJS.ProcessEnv): Record<string, string> {
  const r: Record<string, string> = {};
  for (const [k, v] of Object.entries(fuente)) if (v !== undefined && v.trim() !== '') r[k] = v;
  return r;
}

export function leerCarmen(fuente: NodeJS.ProcessEnv = process.env): { carmen: ConfigCarmen; cronSecret: string | undefined } {
  const vars = sinVacias(fuente);
  // Interruptor general de la IA: solo 'true' (sin mirar mayusculas ni espacios) la enciende.
  const interruptor = (vars.CARMEN_LLM_ACTIVO ?? 'false').trim().toLowerCase();
  let llmActivo = interruptor === 'true';
  if (interruptor !== 'true' && interruptor !== 'false') {
    logger.error(`CARMEN_LLM_ACTIVO no vale 'true' ni 'false': la IA de Carmen queda apagada.`);
  }

  const leidas = carmenSchema.safeParse(vars);
  let opciones = CARMEN_POR_DEFECTO;
  if (leidas.success) {
    opciones = leidas.data;
  } else {
    // Se usan los valores por defecto, pero la IA se apaga: nada de gasto con una configuracion dudosa.
    logger.error('Variables de Carmen invalidas (se usan las de por defecto y la IA queda apagada):', Object.keys(leidas.error.flatten().fieldErrors).join(', '));
    llmActivo = false;
  }

  // Vercel Cron manda "Authorization: Bearer <CRON_SECRET>". Corto = sin configurar.
  let cronSecret: string | undefined = vars.CRON_SECRET;
  if (cronSecret !== undefined && cronSecret.length < 16) {
    logger.error('CRON_SECRET tiene menos de 16 caracteres: las tareas programadas quedan sin configurar (responden 503).');
    cronSecret = undefined;
  }

  return {
    carmen: {
      llmActivo,
      modelo: opciones.CARMEN_MODELO,
      topeMensualEur: opciones.CARMEN_TOPE_MENSUAL_EUR,
      topeEmpresaDia: opciones.CARMEN_TOPE_EMPRESA_DIA,
      topeUsuarioDia: opciones.CARMEN_TOPE_USUARIO_DIA,
      mensajesUsuarioDia: opciones.CARMEN_MENSAJES_USUARIO_DIA,
      maxTokensSalida: opciones.CARMEN_MAX_TOKENS_SALIDA,
    },
    cronSecret,
  };
}

const carmen = leerCarmen();

// ---------------- VERI*FACTU ----------------
//
// Doble candado para no enviar NUNCA nada a la AEAT de verdad (www1/www10)
// desde un entorno de pruebas o una vista previa (spec verifactu, 6.1 y 6.6):
// la URL de produccion solo se usa con VERIFACTU_PRODUCCION=si (exacto, sin
// espacios ni mayusculas), NODE_ENV=production Y VERCEL_ENV=production. En
// Vercel las vistas previas (Preview) tambien corren con NODE_ENV=production:
// la tercera condicion es la que las deja fuera aunque la variable se haya
// puesto para todos los entornos. Fuera de Vercel (sin VERCEL_ENV) queda
// cerrado. Va fuera de envSchema: un valor raro no tumba la API, solo deja el
// candado cerrado y avisa en el log. En la fase F2 esta variable no se pone en
// Vercel. /health enseña si esta abierto y el VERCEL_ENV que ve el servidor.

export interface ConfigVerifactu {
  /** true: se puede enviar a la AEAT de verdad (produccion). */
  produccion: boolean;
}

export function leerVerifactu(fuente: NodeJS.ProcessEnv = process.env): ConfigVerifactu {
  const v = fuente.VERIFACTU_PRODUCCION;
  if (v === undefined || v === '') return { produccion: false };
  if (v !== 'si') {
    logger.error('VERIFACTU_PRODUCCION solo admite "si": queda apagado (no se envía nada a la AEAT de verdad).');
    return { produccion: false };
  }
  if (fuente.NODE_ENV !== 'production') return { produccion: false };
  if (fuente.VERCEL_ENV !== 'production') {
    logger.error(`VERIFACTU_PRODUCCION=si fuera del despliegue de produccion de Vercel (VERCEL_ENV=${fuente.VERCEL_ENV ?? 'sin definir'}): queda apagado.`);
    return { produccion: false };
  }
  return { produccion: true };
}

const verifactu = leerVerifactu();

/**
 * Una clave de Anthropic real empieza por "sk-ant-" y tiene longitud considerable.
 * El placeholder del .env.example ("sk-ant-xxxx...") no es válido: lo tratamos
 * como ausente para que Carmen entre en modo degradado limpio (solo RAG) en vez
 * de intentar una llamada que fallaría por autenticación.
 */
export function normalizarAnthropicKey(value?: string): string | undefined {
  if (!value) return undefined;
  const v = value.trim();
  if (!v.startsWith('sk-ant-') || /x{6,}/i.test(v) || v.length < 40) return undefined;
  return v;
}

export const config = {
  port: env.PORT,
  nodeEnv: env.NODE_ENV,
  isProd: env.NODE_ENV === 'production',
  isTest: env.NODE_ENV === 'test',
  // POST /auth/dev-login (AUT-13): NODE_ENV=development, ALLOW_INSECURE_DEV_AUTH=1
  // y, ademas, fuera de Vercel. Si no, la ruta ni se registra.
  devLoginPermitido: env.NODE_ENV === 'development' && env.ALLOW_INSECURE_DEV_AUTH === '1' && !process.env.VERCEL,
  databaseUrl: env.DATABASE_URL,
  encryptionKey: env.ENCRYPTION_KEY,
  jwtSecret: env.JWT_SECRET,
  fsApiUrl: env.FS_API_URL,
  fsApiKey: env.FS_API_KEY,
  anthropicApiKey: normalizarAnthropicKey(env.ANTHROPIC_API_KEY),
  carmen: carmen.carmen,
  cronSecret: carmen.cronSecret,
  verifactu,
  corsOrigins: (env.CORS_ORIGIN ?? 'http://localhost:5173,http://localhost:4173,http://localhost:5174,http://localhost:4174,http://localhost:3000')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean),
} as const;

export type AppConfig = typeof config;
