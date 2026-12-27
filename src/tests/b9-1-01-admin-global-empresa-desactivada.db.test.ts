/**
 * B9-1-01: el administrador global entra y ESCRIBE en una empresa desactivada.
 * companyScope solo comprueba que la empresa existe (select { id }); los demás usuarios
 * quedan fuera porque su sesión solo carga empresas activas, pero el administrador
 * global pasa y ningún servicio de escritura mira Company.isActive.
 *
 * Por el camino real: la app entera, con el token de un administrador global.
 * Necesita MySQL. Crea un administrador global de usar y tirar (solo BD local o CI).
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { randomBytes } from 'crypto';
import request from 'supertest';
import { PrismaClient } from '@prisma/client';
import { createApp } from '../app';
import { prisma } from '../config/database';
import { authService } from '../services/auth.service';
import { hashPassword } from '../utils/password';
import { BD_DE_PRUEBAS, empresaDePrueba, linea, type EmpresaDePrueba, type Respuesta } from './b9-ayuda-ventas';

const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

let e: EmpresaDePrueba;
let adminId = '';
let token = '';
const app = createApp({ limiteIp: 100_000, limiteUsuario: 100_000 });

/** Petición del administrador global (que no es miembro de la empresa) bajo /companies/:id. */
const comoAdmin = (verbo: 'get' | 'post', ruta: string, cuerpo?: object): Promise<Respuesta> => {
  const r = request(app)[verbo](`/companies/${e.id}${ruta}`).set('Authorization', `Bearer ${token}`);
  return (cuerpo === undefined ? r : r.send(cuerpo)).then((x) => ({ status: x.status, body: x.body }));
};
const borrador = () => comoAdmin('post', '/income-invoices', { customer: { id: e.clienteId }, borrador: true, lineas: [linea(100)] });
const facturas = () => prisma.incomeInvoice.count({ where: { companyId: e.id } });
const activar = (isActive: boolean) => prisma.company.update({ where: { id: e.id }, data: { isActive } });

describeBd('B9-1-01: el administrador global en una empresa desactivada', () => {
  beforeAll(async () => {
    e = await empresaDePrueba('b9-1-01', { planContable: true });
    const email = `b9-1-01-global-${Date.now()}${randomBytes(3).toString('hex')}@test.local`;
    const contrasena = randomBytes(18).toString('base64url');
    adminId = (await prisma.user.create({ data: { email, passwordHash: await hashPassword(contrasena), isGlobalAdmin: true } })).id;
    token = (await authService.login({ email, password: contrasena })).token;
  }, 120_000);

  afterAll(async () => {
    await e.limpiar();
    const bruto = new PrismaClient();
    try {
      await bruto.auditLog.deleteMany({ where: { userId: adminId } });
      await bruto.user.deleteMany({ where: { id: adminId } });
    } finally {
      await bruto.$disconnect();
    }
  }, 120_000);

  it('control: con la empresa activa, el administrador global crea un borrador (201)', async () => {
    const r = await borrador();
    expect(r.status).toBe(201);
    expect(await facturas()).toBe(1);
  });

  it('control: con la empresa desactivada, el administrador global sigue pudiendo consultarla (200)', async () => {
    await activar(false);
    try {
      expect((await comoAdmin('get', '/income-invoices')).status).toBe(200);
    } finally {
      await activar(true);
    }
  });

  // PENDIENTE DE DECISIÓN del propietario (visto en rojo: hoy responde 201 y crea el borrador).
  // No se corrige porque la corrección cambia respuestas que hoy son 2xx: cortar en companyScope
  // todo lo que no sea GET daría 409 también a los POST que solo consultan (vistas previas),
  // y no está decidido si el administrador global debe poder trabajar en una empresa desactivada.
  // Cuando se decida que no, quitar «.failing».
  it.failing('con la empresa desactivada, el administrador global NO crea documentos en ella', async () => {
    const antes = await facturas();
    await activar(false);
    try {
      const r = await borrador();
      expect(r.status).toBeGreaterThanOrEqual(400);
      expect(r.status).toBeLessThan(500);
      expect(await facturas()).toBe(antes);
    } finally {
      await activar(true);
    }
  });
});
