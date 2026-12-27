/**
 * B9-5-15 (lector por correo): cambiar la dirección de correo del lector de facturas o
 * activarlo/desactivarlo (POST /income-reader/config, administrador de la empresa) no dejaba
 * fila en AuditLog. Tiene que quedar quién y qué; de la dirección, solo el nombre del campo.
 * App REAL (token con su sesión, empresa de la ruta y authorize). Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { prisma } from '../config/database';
import { BD_DE_PRUEBAS, empresaDePrueba, type EmpresaDePrueba } from './b9-ayuda-ventas';

const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

let e: EmpresaDePrueba;
let idUsuario = '';

const filas = () => prisma.auditLog.findMany({ where: { companyId: e.id, action: 'UPDATE_LECTOR_CONFIG' }, orderBy: { timestamp: 'asc' } });

describeBd('B9-5-15: cambiar la configuración del lector por correo deja rastro', () => {
  beforeAll(async () => {
    e = await empresaDePrueba('b9-5-15-lector');
    idUsuario = (await prisma.membership.findFirstOrThrow({ where: { companyId: e.id }, select: { userId: true } })).userId;
  }, 120_000);

  afterAll(async () => {
    await e.limpiar();
  }, 120_000);

  it('queda en AuditLog con empresa y usuario, sin la dirección de correo', async () => {
    const correo = `facturas-${e.id}@lector.test`;
    const r = await e.pide('post', '/income-reader/config', { readerEmail: correo, isActive: false });
    expect(r.status).toBe(201);

    const rastro = await filas();
    expect(rastro).toHaveLength(1);
    expect(rastro[0]).toMatchObject({ companyId: e.id, userId: idUsuario, resourceType: 'READER_EMAIL_CONFIG', resourceId: e.id });
    expect(rastro[0].meta).toEqual({ activo: false, campos: ['readerEmail', 'isActive'] });
    expect(JSON.stringify(rastro[0].meta)).not.toContain(correo);
  }, 60_000);

  it('un cuerpo sin dirección (400) no deja fila', async () => {
    const antes = (await filas()).length;
    expect((await e.pide('post', '/income-reader/config', { isActive: true })).status).toBe(400);
    expect((await filas()).length).toBe(antes);
  }, 60_000);
});
