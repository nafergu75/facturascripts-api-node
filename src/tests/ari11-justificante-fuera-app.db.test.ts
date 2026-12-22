/**
 * ARI-11: al marcar un modelo como «presentado fuera de la app» se puede
 * adjuntar, de forma opcional, el justificante en PDF (cabecera %PDF-, 4 MB
 * como mucho) y descargarlo después con el permiso de lectura de impuestos.
 * Sin fichero se sigue pudiendo marcar. Otra empresa no lo ve (404).
 * Autenticación y permisos reales; PDF sintético generado en el test.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from '@jest/globals';
import { randomBytes } from 'crypto';
import request from 'supertest';
import { app } from '../app';
import { prisma } from '../config/database';
import { authService, huellaContrasena } from '../services/auth.service';
import { hashPassword } from '../utils/password';
import { deleteObject } from '../utils/storage';
import { relojEn, relojReal } from './reloj-falso';

let HASH_PRUEBA = '';
const SUFIJO = `${Date.now()}${randomBytes(3).toString('hex')}`;
const EMPRESA = `a11-a-${SUFIJO}`;
const OTRA = `a11-b-${SUFIJO}`;
const TODAS = [EMPRESA, OTRA];
const EMAIL = `a11-${SUFIJO}@test.local`;
const EMAIL_OTRA = `a11-otra-${SUFIJO}@test.local`;
let userId = '';
let userOtraId = '';
/** Referencias guardadas: se borran al acabar (también las que «no presentado» deja sueltas). */
const refs: string[] = [];

const token = (uid: string, email: string) =>
  authService.generateToken({ huellaContrasena: huellaContrasena(HASH_PRUEBA), userId: uid, email, roles: [], companies: [] });
const auth = () => `Bearer ${token(userId, EMAIL)}`;
const PDF = Buffer.from(`%PDF-1.4\n% justificante sintetico ${SUFIJO}\n%%EOF\n`);

beforeAll(async () => {
  HASH_PRUEBA = await hashPassword(randomBytes(18).toString('base64url'));
  for (const id of TODAS) {
    await prisma.company.create({ data: { id, name: `Empresa ${id}`, fsBaseUrl: 'http://localhost:8080', fsApiKeyEnc: 'k', createdAt: new Date('2020-01-01T00:00:00Z') } });
  }
  const u = await prisma.user.create({ data: { email: EMAIL, passwordHash: HASH_PRUEBA } });
  userId = u.id;
  await prisma.membership.create({ data: { userId, companyId: EMPRESA, role: 'admin' } });
  const o = await prisma.user.create({ data: { email: EMAIL_OTRA, passwordHash: HASH_PRUEBA } });
  userOtraId = o.id;
  await prisma.membership.create({ data: { userId: userOtraId, companyId: OTRA, role: 'admin' } });
});

afterAll(async () => {
  relojReal();
  for (const ref of refs) await deleteObject(ref);
  await prisma.user.deleteMany({ where: { email: { in: [EMAIL, EMAIL_OTRA] } } });
  await prisma.modeloImpuesto.deleteMany({ where: { companyId: { in: TODAS } } });
  await prisma.auditLog.deleteMany({ where: { companyId: { in: TODAS } } });
  await prisma.company.deleteMany({ where: { id: { in: TODAS } } });
});

afterEach(relojReal);

const marcar = (id: string) => request(app).post(`/companies/${EMPRESA}/impuestos/modelos/${id}/presentado-fuera-app`).set('Authorization', auth());

describe('ARI-11: justificante opcional de «presentado fuera de la app»', () => {
  it('con un PDF válido: lo guarda (nombre saneado) y se descarga igual', async () => {
    relojEn('2026-11-02T10:00:00Z');
    const r = await marcar('cal-303-2026-1T').attach('justificante', PDF, { filename: '../../justificante 303.pdf', contentType: 'application/pdf' });
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({ estado: 'presentado', origen: 'fuera-app', tieneJustificante: true });
    const fila = await prisma.modeloImpuesto.findUniqueOrThrow({ where: { id: r.body.data.id } });
    const ref = (fila as { justificanteRef?: string | null }).justificanteRef ?? '';
    expect(ref).toBeTruthy();
    refs.push(ref);
    expect(ref.split('/')).not.toContain('..');
    expect(ref).not.toMatch(/\s/);

    const d = await request(app)
      .get(`/companies/${EMPRESA}/impuestos/modelos/${r.body.data.id}/justificante`)
      .set('Authorization', auth())
      .buffer(true)
      .parse((res, cb) => {
        const trozos: Buffer[] = [];
        res.on('data', (c: Buffer) => trozos.push(c));
        res.on('end', () => cb(null, Buffer.concat(trozos)));
      });
    expect(d.status).toBe(200);
    expect(d.headers['content-type']).toMatch(/application\/pdf/);
    expect((d.body as Buffer).equals(PDF)).toBe(true);
    const rastro = await prisma.auditLog.count({ where: { companyId: EMPRESA, action: 'DOWNLOAD_JUSTIFICANTE_FUERA_APP' } });
    expect(rastro).toBe(1);
  });

  it('con un fichero que no es PDF: 400 y el modelo sigue sin presentar', async () => {
    relojEn('2026-11-02T10:00:00Z');
    const r = await marcar('cal-303-2026-2T').attach('justificante', Buffer.from('esto no es un pdf'), { filename: 'falso.pdf', contentType: 'application/pdf' });
    expect(r.status).toBe(400);
    const fila = await prisma.modeloImpuesto.findFirst({ where: { companyId: EMPRESA, codigo: '303', ejercicio: 2026, periodo: '2T' } });
    expect(fila?.estado ?? 'vigente').not.toBe('presentado');
  });

  it('sin fichero: se marca igual y la descarga da 404', async () => {
    relojEn('2026-11-02T10:00:00Z');
    const r = await marcar('cal-303-2026-3T');
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({ estado: 'presentado', origen: 'fuera-app', tieneJustificante: false });
    const d = await request(app).get(`/companies/${EMPRESA}/impuestos/modelos/${r.body.data.id}/justificante`).set('Authorization', auth());
    expect(d.status).toBe(404);
  });

  it('descargarlo desde otra empresa: 404', async () => {
    relojEn('2026-11-02T10:00:00Z');
    const fila = await prisma.modeloImpuesto.findFirstOrThrow({ where: { companyId: EMPRESA, codigo: '303', ejercicio: 2026, periodo: '1T' } });
    const d = await request(app)
      .get(`/companies/${OTRA}/impuestos/modelos/${fila.id}/justificante`)
      .set('Authorization', `Bearer ${token(userOtraId, EMAIL_OTRA)}`);
    expect(d.status).toBe(404);
  });

  it('«no presentado» lo deshace y deja el modelo sin justificante', async () => {
    relojEn('2026-11-02T10:00:00Z');
    const fila = await prisma.modeloImpuesto.findFirstOrThrow({ where: { companyId: EMPRESA, codigo: '303', ejercicio: 2026, periodo: '1T' } });
    const r = await request(app).post(`/companies/${EMPRESA}/impuestos/modelos/${fila.id}/no-presentado`).set('Authorization', auth());
    expect(r.status).toBe(200);
    expect(r.body.data.tieneJustificante).toBe(false);
    const d = await request(app).get(`/companies/${EMPRESA}/impuestos/modelos/${fila.id}/justificante`).set('Authorization', auth());
    expect(d.status).toBe(404);
  });
});
