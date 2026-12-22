/**
 * ARI-13 / SOB-03 / CAL-08: restos de FacturaScripts.
 *  - GET /impuestos/ingresos-gastos/excel leía las facturas de FacturaScripts
 *    (fallaba siempre y cortaba en 1.000): la ruta ya no existe (404 con un
 *    usuario autenticado y con permiso, no el 401 genérico).
 *  - El cliente facturascripts-client ya no existe y nadie lee Company.fsBaseUrl.
 *    Las columnas fsBaseUrl y fsApiKeyEnc siguen en la BD (no se borran).
 *  - El cálculo del modelo 200 toma NIF y razón social de la configuración legal
 *    de la empresa, no de FacturaScripts.
 * Autenticación y permisos reales; datos sintéticos.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { randomBytes } from 'crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'fs';
import { join } from 'path';
import request from 'supertest';
import { app } from '../app';
import { prisma } from '../config/database';
import { authService, huellaContrasena } from '../services/auth.service';
import { hashPassword } from '../utils/password';
import { calcularModelo200 } from '../services/impuestoSociedadesCalculo.service';

let HASH_PRUEBA = '';
const SUFIJO = `${Date.now()}${randomBytes(3).toString('hex')}`;
const EMPRESA = `a13-${SUFIJO}`;
const EMAIL = `a13-${SUFIJO}@test.local`;
let userId = '';

const auth = () =>
  `Bearer ${authService.generateToken({ huellaContrasena: huellaContrasena(HASH_PRUEBA), userId, email: EMAIL, roles: [], companies: [] })}`;

beforeAll(async () => {
  HASH_PRUEBA = await hashPassword(randomBytes(18).toString('base64url'));
  // fsBaseUrl/fsApiKeyEnc siguen siendo obligatorias en el esquema: valores de relleno.
  await prisma.company.create({ data: { id: EMPRESA, name: `Empresa ${EMPRESA}`, fsBaseUrl: 'http://localhost:8080', fsApiKeyEnc: 'k' } });
  await prisma.legalConfig.create({ data: { companyId: EMPRESA, denominacion: 'Sintetica Pruebas SL', nif: 'B00000000' } });
  const u = await prisma.user.create({ data: { email: EMAIL, passwordHash: HASH_PRUEBA } });
  userId = u.id;
  await prisma.membership.create({ data: { userId, companyId: EMPRESA, role: 'admin' } });
});

afterAll(async () => {
  await prisma.user.deleteMany({ where: { email: EMAIL } });
  await prisma.modeloImpuesto.deleteMany({ where: { companyId: EMPRESA } });
  await prisma.auditLog.deleteMany({ where: { companyId: EMPRESA } });
  await prisma.legalConfig.deleteMany({ where: { companyId: EMPRESA } });
  await prisma.company.deleteMany({ where: { id: EMPRESA } });
});

describe('ARI-13: Excel de ingresos y gastos retirado', () => {
  it('la ruta devuelve 404 a un usuario autenticado con permiso de impuestos', async () => {
    // Control: el mismo usuario sí entra en el módulo de impuestos.
    const control = await request(app).get(`/companies/${EMPRESA}/impuestos/modelos?ejercicio=2026`).set('Authorization', auth());
    expect(control.status).toBe(200);

    const r = await request(app)
      .get(`/companies/${EMPRESA}/impuestos/ingresos-gastos/excel?ejercicio=2026&periodo=1T`)
      .set('Authorization', auth());
    expect(r.status).toBe(404);
    expect(String(r.headers['content-type'] ?? '')).not.toMatch(/spreadsheetml/);
  });
});

/** Ficheros .ts de src (sin los tests). */
function fuentes(dir: string): string[] {
  const out: string[] = [];
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) {
      if (n !== 'tests') out.push(...fuentes(p));
    } else if (p.endsWith('.ts')) out.push(p);
  }
  return out;
}

describe('SOB-03 / CAL-08: sin cliente de FacturaScripts', () => {
  const SRC = join(__dirname, '..');

  it('el cliente ya no existe y nadie lo importa', () => {
    expect(existsSync(join(SRC, 'services', 'facturascripts-client.ts'))).toBe(false);
    const importadores = fuentes(SRC).filter((f) => /facturascripts-client/.test(readFileSync(f, 'utf8')));
    expect(importadores).toEqual([]);
  });

  it('ningún código lee Company.fsBaseUrl (la columna sigue en la BD)', () => {
    const lectores = fuentes(SRC).filter((f) => /\.fsBaseUrl\b/.test(readFileSync(f, 'utf8')));
    expect(lectores).toEqual([]);
  });

  it('el modelo 200 toma NIF y razón social de la configuración legal', async () => {
    const d = await calcularModelo200(EMPRESA, 2026);
    expect(d.nif).toBe('B00000000');
    expect(d.razonSocial).toBe('Sintetica Pruebas SL');
  });
});
