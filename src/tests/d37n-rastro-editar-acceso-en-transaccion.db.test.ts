/**
 * D37 («Editar acceso», Configuración > Usuarios): el rol o los permisos y, si vienen, el nombre y
 * el teléfono se guardan con su rastro en UNA transacción. Eran dos: si fallaba la segunda, el
 * administrador recibía un error pero el rol ya estaba cambiado.
 *
 * Y ACE-2: dos ediciones a la vez, cada una bloqueando su cuenta y después a los administradores de
 * la empresa, no acaban en un error de interbloqueo.
 *
 * Por la ruta real (PUT /usuarios/:userId). Necesita MySQL. Datos inventados.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, jest } from '@jest/globals';
import { randomBytes } from 'crypto';
import { prisma } from '../config/database';
import { BD_DE_PRUEBAS, empresaDePrueba, type EmpresaDePrueba } from './b9-ayuda-ventas';
import { rastroCaido } from './d37n-ayuda';

const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

const sufijo = `${Date.now()}${randomBytes(3).toString('hex')}`;
const correo = (n: string) => `d37n-${n}-${sufijo}@test.local`;
let e: EmpresaDePrueba;
let quien = '';
const creados: string[] = [];

const crear = async (n: string, rol: 'admin' | 'ventas') => {
  const { id } = await prisma.user.create({
    data: { email: correo(n), nombre: `Persona ${n}`, passwordHash: 'sin-uso', memberships: { create: { companyId: e.id, role: rol } } },
    select: { id: true },
  });
  creados.push(id);
  return id;
};
const estado = async (id: string) => {
  const u = await prisma.user.findUniqueOrThrow({ where: { id }, select: { nombre: true, telefono: true, memberships: { select: { role: true } } } });
  return { nombre: u.nombre, telefono: u.telefono, rol: String(u.memberships[0]?.role) };
};
const rastro = (id: string) => prisma.auditLog.findMany({ where: { companyId: e.id, resourceId: id } });
const editar = (id: string, cuerpo: object) => e.pide('put', `/usuarios/${id}`, cuerpo);

describeBd('D37: «Editar acceso» guarda el rol, los datos y su rastro en una transacción', () => {
  let vera = '';

  beforeAll(async () => {
    e = await empresaDePrueba('d37n-edi');
    quien = (await prisma.membership.findFirstOrThrow({ where: { companyId: e.id }, select: { userId: true } })).userId;
    vera = await crear('vera', 'ventas');
  }, 120_000);

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    await prisma.auditLog.deleteMany({ where: { resourceId: { in: creados } } });
    await prisma.membership.deleteMany({ where: { userId: { in: creados } } });
    await prisma.user.deleteMany({ where: { id: { in: creados } } });
    await e.limpiar();
  }, 120_000);

  it.each(['UPDATE_USUARIO', 'CAMBIAR_ROL_EMPRESA'])('si falla la fila %s, no cambia ni el rol ni el nombre, y el cliente recibe el error', async (accion) => {
    rastroCaido(accion);
    const r = await editar(vera, { rol: 'contable', nombre: 'Vera Inventada', telefono: '600 000 000' });
    expect(await estado(vera)).toEqual({ nombre: 'Persona vera', telefono: null, rol: 'ventas' });
    expect(await rastro(vera)).toHaveLength(0);
    expect(r.status).toBeGreaterThanOrEqual(500);
  }, 60_000);

  it('en el caso normal quedan los dos cambios y una fila de cada, con el detalle de siempre', async () => {
    const r = await editar(vera, { rol: 'contable', nombre: 'Vera Inventada' });
    expect([r.status, r.body.data?.cambiado]).toEqual([200, true]);
    expect(await estado(vera)).toEqual({ nombre: 'Vera Inventada', telefono: null, rol: 'contable' });
    const filas = await rastro(vera);
    expect(filas.map((f) => f.action).sort()).toEqual(['CAMBIAR_ROL_EMPRESA', 'UPDATE_USUARIO']);
    expect(filas.every((f) => f.userId === quien)).toBe(true);
    expect(filas.find((f) => f.action === 'UPDATE_USUARIO')).toMatchObject({ resourceType: 'USUARIO', meta: { email: correo('vera'), nombre: 'Vera Inventada' } });
    expect(filas.find((f) => f.action === 'CAMBIAR_ROL_EMPRESA')).toMatchObject({ resourceType: 'MEMBERSHIP', meta: { rol: 'contable', rolAnterior: 'ventas' } });
  }, 60_000);

  it('guardar lo mismo no deja fila; un nombre vacío es un 400 y no cambia el rol', async () => {
    const igual = await editar(vera, { rol: 'contable', nombre: 'Vera Inventada' });
    expect([igual.status, igual.body.data?.cambiado]).toEqual([200, false]);
    expect((await editar(vera, { rol: 'ventas', nombre: '   ' })).status).toBe(400);
    expect((await estado(vera)).rol).toBe('contable');
    expect(await rastro(vera)).toHaveLength(2);
  }, 60_000);

  it('ACE-2: rebajar a la vez a dos administradores, cambiándoles también el nombre, sale bien siempre', async () => {
    for (let i = 0; i < 8; i++) {
      const [a, b] = [await crear(`a${i}`, 'admin'), await crear(`b${i}`, 'admin')];
      const rs = await Promise.all([a, b].map((id) => editar(id, { rol: 'solo_lectura', nombre: `Rebajado ${i}` })));
      expect(rs.map((r) => r.status)).toEqual([200, 200]);
      for (const id of [a, b]) {
        expect(await estado(id)).toMatchObject({ nombre: `Rebajado ${i}`, rol: 'solo_lectura' });
        expect(await rastro(id)).toHaveLength(2);
      }
    }
  }, 120_000);
});
