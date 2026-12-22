# conta-api-backend

API de contabilidad multiempresa para pymes españolas, en **Node.js + Express +
TypeScript** con **Prisma** sobre **MySQL**. Autentica con **JWT**, aísla los datos
de cada empresa y cubre la contabilidad, la facturación, los modelos de la AEAT y
VERI*FACTU. En producción corre como función serverless en Vercel (ver
[`README-DEPLOY.md`](README-DEPLOY.md)).

## Requisitos

- Node.js >= 18
- Una base MySQL accesible desde `DATABASE_URL`

## Puesta en marcha

```bash
npm install
cp .env.example .env   # en Windows PowerShell: Copy-Item .env.example .env
npm run dev
```

Comprobación rápida:

```bash
curl http://localhost:3000/health        # -> 200 { ok: true } (el detalle: /health/detalle con CRON_SECRET)
curl http://localhost:3000/auth/health   # -> 200 { ok: true, ... }
```

Documentación interactiva (Swagger UI), solo fuera de producción: http://localhost:3000/docs

## Scripts

| Script          | Acción                                   |
|-----------------|------------------------------------------|
| `npm run dev`   | Arranque en caliente con ts-node-dev     |
| `npm run build` | Compila TypeScript a `dist/`             |
| `npm start`     | Ejecuta `dist/index.js` (src/index.ts)   |
| `npm test`      | Tests con Jest + Supertest               |
| `npm run typecheck` | Chequeo de tipos sin emitir          |

## Variables de entorno

Ver [`.env.example`](.env.example) y [`docs/SEGURIDAD_Y_SECRETOS.md`](docs/SEGURIDAD_Y_SECRETOS.md).

## Estructura

```
src/
  config/      env, logger, database (placeholder)
  routes/      definición de rutas por recurso
  controllers/ orquestan la petición HTTP
  services/    lógica de dominio
  domain/      modelos y tipos
  middleware/  auth (JWT), companyScope, validación, errores
  utils/       http-errors, response, password, pagination
  docs/        Swagger UI
  tests/       Jest + Supertest
```
