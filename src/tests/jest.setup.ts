import { randomBytes } from 'crypto';
import { comprobarBdDePruebas } from './bd-de-pruebas';

// Variables de entorno minimas para que config/env.ts valide durante los tests.
process.env.NODE_ENV = 'test';
// AUT-10: las pruebas parten de la fase 1, sin depender de la terminal ni del .env.
// Las de la fase 2 ponen PASSWORD_HASH_FORMATO=scrypt ellas mismas.
delete process.env.PASSWORD_HASH_FORMATO;
process.env.PORT = process.env.PORT ?? '3000';
process.env.DATABASE_URL = process.env.DATABASE_URL ?? 'mysql://root@127.0.0.1:3306/fs_api_node';
// CFG-20: nunca contra una base remota (la de produccion exportada en la terminal).
comprobarBdDePruebas(process.env);
process.env.ENCRYPTION_KEY =
  process.env.ENCRYPTION_KEY ?? 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef';
// AUT-12: en test se exigen 32 caracteres como minimo. Secreto sintetico, distinto en cada fichero.
process.env.JWT_SECRET = process.env.JWT_SECRET ?? randomBytes(32).toString('hex');
process.env.FS_API_URL = process.env.FS_API_URL ?? 'http://localhost:8000/api/3';
process.env.FS_API_KEY = process.env.FS_API_KEY ?? 'test-api-key';
// Reloj de la red de seguridad de VERI*FACTU (services/verifactu/redSeguridad.ts):
// fijo antes del plazo (6-10-2028, verifactu/plazos.ts) para que los tests que emiten facturas sigan pasando
// despues. Los tests de la red lo cambian para situarse a un lado y otro de la fecha.
process.env.VERIFACTU_RED_RELOJ_PRUEBAS = process.env.VERIFACTU_RED_RELOJ_PRUEBAS ?? '2026-11-15T12:00:00Z';
