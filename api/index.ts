/**
 * Funcion serverless de Vercel en /api que reexporta la app Express de src/app.ts.
 *
 * OJO (CFG-18): NO es el punto de entrada de la API. vercel.json ya no tiene
 * rewrites: usa el preset "express" (framework: express, outputDirectory dist),
 * que toma dist/app.js, el src/app.ts compilado (el log de build dice
 * «Multiple entrypoints found: app.js, src/app.js. Using app.js.»). El arranque
 * local es src/index.ts (npm run dev; npm start ejecuta su compilado dist/index.js).
 * No se borra sin comprobarlo antes en un despliegue de vista previa.
 *
 * Limitaciones conocidas en serverless (ver docs/ADR / respuesta de despliegue):
 *  - El estado en memoria no persiste entre invocaciones.
 *  - La escritura en disco (storage/...) requiere Vercel Blob/S3.
 */
import { app } from '../src/app';

export default app;
