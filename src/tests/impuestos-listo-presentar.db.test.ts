/**
 * ARI-10: POST /impuestos/modelos/:id/listo-para-presentar marca el modelo
 * como presentado. Tiene que exigir el justificante de la sede (número y
 * fecha), igual que POST /presentado de las declaraciones: sin él, 400 y el
 * modelo sigue pendiente. Vale para los modelos con historial (303) y para
 * los que no lo tienen (130).
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { randomBytes } from 'crypto';
import request from 'supertest';
import { app } from '../app';
import { prisma } from '../config/database';
import { authService, huellaContrasena } from '../services/auth.service';
import { hashPassword } from '../utils/password';

let HASH_PRUEBA = '';
beforeAll(async () => {
  HASH_PRUEBA = await hashPassword(randomBytes(18).toString('base64url'));
});
const SUFIJO = `${Date.now()}${randomBytes(3).toString('hex')}`;
const EMPRESA = `ilp-${SUFIJO}`;
const EMAIL = `ilp-${SUFIJO}@test.local`;
let userId = '';

const token = () => authService.generateToken({ huellaContrasena: huellaContrasena(HASH_PRUEBA), userId, email: EMAIL, roles: [], companies: [] });
const post = (ruta: string, body: object = {}) =>
  request(app).post(`/companies/${EMPRESA}${ruta}`).set('Authorization', `Bearer ${token()}`).send(body);
const estado = async (codigo: string, periodo: string) =>
  (await prisma.modeloImpuesto.findFirst({ where: { companyId: EMPRESA, codigo, ejercicio: 2026, periodo } }))?.estado ?? null;

beforeAll(async () => {
  await prisma.company.create({ data: { id: EMPRESA, name: `Empresa ${EMPRESA}`, fsBaseUrl: 'http://localhost:8080', fsApiKeyEnc: 'k', createdAt: new Date('2020-01-01T00:00:00Z') } });
  const u = await prisma.user.create({ data: { email: EMAIL, passwordHash: HASH_PRUEBA } });
  userId = u.id;
  await prisma.membership.create({ data: { userId, companyId: EMPRESA, role: 'admin' } });
  // Autónomo: su calendario lleva el 130 (sin historial de declaraciones).
  await prisma.legalConfig.create({ data: { companyId: EMPRESA, tipoSociedad: 'AUTONOMO' } });
});

afterAll(async () => {
  await prisma.user.deleteMany({ where: { email: EMAIL } });
  await prisma.declaracionAeat.deleteMany({ where: { companyId: EMPRESA } });
  await prisma.modeloImpuesto.deleteMany({ where: { companyId: EMPRESA } });
  await prisma.auditLog.deleteMany({ where: { companyId: EMPRESA } });
  await prisma.legalConfig.deleteMany({ where: { companyId: EMPRESA } });
  await prisma.company.deleteMany({ where: { id: EMPRESA } });
  await prisma.$disconnect();
});

describe('listo-para-presentar exige el justificante (ARI-10)', () => {
  it('303 sin justificante: 400 y no queda presentado', async () => {
    const r = await post('/impuestos/modelos/cal-303-2026-1T/listo-para-presentar');
    expect(r.status).toBe(400);
    expect(r.body.error?.message ?? JSON.stringify(r.body)).toMatch(/justificante/);
    expect(await estado('303', '1T')).not.toBe('presentado');
  });

  it('130 (sin historial) sin justificante: 400 y no queda presentado', async () => {
    const r = await post('/impuestos/modelos/cal-130-2026-1T/listo-para-presentar', { justificante: { numero: '', fecha: '' } });
    expect(r.status).toBe(400);
    expect(await estado('130', '1T')).not.toBe('presentado');
  });

  it('ARI-12 130 con fecha anterior al fin del trimestre o futura: 400 y no queda presentado', async () => {
    const antes = await post('/impuestos/modelos/cal-130-2026-1T/listo-para-presentar', { justificante: { numero: '1302026ABC123', fecha: '2026-03-01' } });
    expect(antes.status).toBe(400);
    const futura = await post('/impuestos/modelos/cal-130-2026-1T/listo-para-presentar', { justificante: { numero: '1302026ABC123', fecha: '2999-01-01' } });
    expect(futura.status).toBe(400);
    expect(await estado('130', '1T')).not.toBe('presentado');
  });

  it('130 con número y fecha: queda presentado y el justificante va a la auditoría', async () => {
    const r = await post('/impuestos/modelos/cal-130-2026-1T/listo-para-presentar', { justificante: { numero: '1302026ABC123', fecha: '2026-04-15' } });
    expect(r.status).toBe(200);
    expect(r.body.data.estado).toBe('presentado');
    const rastro = await prisma.auditLog.findFirst({ where: { companyId: EMPRESA, action: 'MODELO_LISTO_PRESENTAR' } });
    expect(JSON.stringify(rastro)).toContain('1302026ABC123');
  });
});
