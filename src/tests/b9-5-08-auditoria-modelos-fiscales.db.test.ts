/**
 * B9-5-08: editar a mano las casillas de un modelo fiscal, recalcularlo (que pisa lo
 * editado a mano), omitirlo o recuperarlo no dejaba rastro en AuditLog (sí lo dejaba
 * marcarlo como presentado). Tiene que quedar quién, en qué empresa, qué modelo y periodo
 * y, en las casillas, el antes y el después.
 * App REAL (token con su sesión, empresa de la ruta y authorize). Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { randomBytes } from 'crypto';
import { Prisma } from '@prisma/client';
import request from 'supertest';
import { createApp } from '../app';
import { prisma } from '../config/database';
import { authService } from '../services/auth.service';
import { hashPassword } from '../utils/password';

function hostDeLaBd(): string {
  try {
    return new URL(process.env.DATABASE_URL ?? '').hostname;
  } catch {
    return '';
  }
}
const BD_DE_PRUEBAS = process.env.CI === 'true' || ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(hostDeLaBd());
const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

const SUF = `${Date.now()}${randomBytes(3).toString('hex')}`;
const E = `b9508-${SUF}`;
const CONTRASENA = randomBytes(18).toString('base64url');
const app = createApp({ limiteIp: 100_000, limiteUsuario: 100_000 });
// Un trimestre ya pasado, sea cual sea el día en que se lance la prueba.
const EJERCICIO = new Date().getFullYear() - 1;
const MODELO = `cal-303-${EJERCICIO}-1T`;
const CASILLA = '27';

let token = '';
let idUsuario = '';

const pide = (verbo: 'post' | 'put', ruta: string, cuerpo: object = {}) =>
  request(app)[verbo](`/companies/${E}/impuestos/modelos/${ruta}`).set('Authorization', `Bearer ${token}`).send(cuerpo);
const rastro = (action: string) =>
  prisma.auditLog.findMany({ where: { companyId: E, resourceType: 'MODELO_IMPUESTO', action }, orderBy: { timestamp: 'asc' } });

async function limpiar(): Promise<void> {
  const usuarios = (await prisma.user.findMany({ where: { email: { endsWith: `-${SUF}@test.local` } }, select: { id: true } })).map((u) => u.id);
  await prisma.auditLog.deleteMany({ where: { OR: [{ userId: { in: usuarios } }, { companyId: E }] } });
  const modelos = Prisma.dmmf.datamodel.models.filter((m) => m.name !== 'Company' && m.fields.some((f) => f.name === 'companyId'));
  for (let pasada = 0; pasada < 6; pasada++) {
    let quedan = 0;
    for (const m of modelos) {
      const tabla = (prisma as unknown as Record<string, { deleteMany: (a: unknown) => Promise<unknown> }>)[m.name.charAt(0).toLowerCase() + m.name.slice(1)];
      try {
        await tabla.deleteMany({ where: { companyId: E } });
      } catch {
        quedan += 1;
      }
    }
    if (!quedan) break;
  }
  await prisma.user.deleteMany({ where: { id: { in: usuarios } } });
  await prisma.company.deleteMany({ where: { id: E } });
}

describeBd('B9-5-08: editar, recalcular, omitir y recuperar un modelo fiscal dejan rastro en la auditoría', () => {
  let id = '';
  let calculada: unknown = null;

  beforeAll(async () => {
    await prisma.company.create({
      data: { id: E, name: `Empresa ${E}`, fsBaseUrl: 'http://localhost', fsApiKeyEnc: 'k', isActive: true, createdAt: new Date('2020-01-01T00:00:00Z') },
    });
    await prisma.legalConfig.create({ data: { companyId: E, denominacion: `Empresa ${E}`, nif: 'B10000008' } });
    const email = `admin-${SUF}@test.local`;
    const u = await prisma.user.create({
      data: { email, passwordHash: await hashPassword(CONTRASENA), memberships: { create: { companyId: E, role: 'admin' } } },
      select: { id: true },
    });
    idUsuario = u.id;
    token = (await authService.login({ email, password: CONTRASENA })).token;
    // El borrador, calculado con la contabilidad (vacía): es el punto de partida.
    const r = await pide('post', `${MODELO}/recalcular`);
    expect(r.status).toBe(200);
    id = String(r.body.data.resumen.id);
    calculada = r.body.data.casillas[CASILLA] ?? null;
  }, 120_000);

  afterAll(async () => {
    await limpiar();
  }, 120_000);

  it('editar una casilla a mano queda con su antes y su después', async () => {
    const r = await pide('put', id, { casillas: { [CASILLA]: 123.45 } });
    expect(r.status).toBe(200);
    expect(r.body.data.origen).toBe('manual-mixto');

    const filas = await rastro('MODELO_EDITAR_CASILLAS');
    expect(filas).toHaveLength(1);
    expect(filas[0]).toMatchObject({ companyId: E, userId: idUsuario, resourceId: id });
    expect(filas[0].meta).toMatchObject({ codigo: '303', ejercicio: EJERCICIO, periodo: '1T', casillas: { [CASILLA]: { antes: calculada, despues: 123.45 } } });
  }, 60_000);

  it('recalcular un modelo editado a mano (pisa lo manual) queda con las casillas que se han perdido', async () => {
    const r = await pide('post', `${id}/recalcular`);
    expect(r.status).toBe(200);
    expect(r.body.data.origen).toBe('autorrelleno');

    const filas = await rastro('MODELO_RECALCULAR');
    expect(filas).toHaveLength(1);
    expect(filas[0]).toMatchObject({ companyId: E, userId: idUsuario, resourceId: id });
    expect(filas[0].meta).toMatchObject({
      codigo: '303',
      ejercicio: EJERCICIO,
      periodo: '1T',
      origenAntes: 'manual-mixto',
      casillas: { [CASILLA]: { antes: 123.45, despues: calculada } },
    });
  }, 60_000);

  it('omitir y recuperar quedan con el modelo, el periodo y el estado de antes', async () => {
    expect((await pide('post', `${id}/omitir`)).status).toBe(200);
    expect((await pide('post', `${id}/recuperar`)).status).toBe(200);

    const omitir = await rastro('MODELO_OMITIR');
    expect(omitir).toHaveLength(1);
    expect(omitir[0]).toMatchObject({ companyId: E, userId: idUsuario, resourceId: id });
    expect(omitir[0].meta).toMatchObject({ codigo: '303', ejercicio: EJERCICIO, periodo: '1T', estadoAntes: 'vigente' });

    const recuperar = await rastro('MODELO_RECUPERAR');
    expect(recuperar).toHaveLength(1);
    expect(recuperar[0]).toMatchObject({ companyId: E, userId: idUsuario, resourceId: id });
    expect(recuperar[0].meta).toMatchObject({ codigo: '303', ejercicio: EJERCICIO, periodo: '1T', estadoAntes: 'omitido' });
  }, 60_000);

  it('lo que no se hace no deja fila: un modelo que no existe (404) y un cuerpo que no son casillas (400)', async () => {
    const antes = await prisma.auditLog.count({ where: { companyId: E, resourceType: 'MODELO_IMPUESTO' } });
    expect((await pide('put', 'no-existe', { casillas: { [CASILLA]: 1 } })).status).toBe(404);
    expect((await pide('post', 'no-existe/omitir')).status).toBe(404);
    expect((await pide('put', id, { casillas: [1, 2] })).status).toBe(400);
    expect(await prisma.auditLog.count({ where: { companyId: E, resourceType: 'MODELO_IMPUESTO' } })).toBe(antes);
  }, 60_000);
});
