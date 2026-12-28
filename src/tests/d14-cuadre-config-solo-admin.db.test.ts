/**
 * D14: los ajustes del cuadre de bancos previo al cierre (exigirlo o no, y el margen de
 * descuadre) son la última red antes de cerrar el año.
 *  - Cambiarlos queda reservado al administrador de la empresa (y al administrador global);
 *    el contable los sigue pudiendo LEER.
 *  - El margen solo se acepta entre 0 y 5 euros al escribirlo. Lo ya guardado no se revalida:
 *    con un margen antiguo fuera de rango, el administrador puede seguir encendiendo el control.
 *
 * Antes lo cambiaba cualquiera con escritura en contabilidad y el margen admitía cualquier
 * número (uno enorme equivale a quitar el control; uno negativo, a que nada cuadre nunca).
 *
 * App REAL (token con su sesión, empresa de la ruta y authorize) y una empresa propia que se
 * borra al acabar. Necesita MySQL. Los casos van en orden.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { randomBytes } from 'crypto';
import { prisma } from '../config/database';
import { authService, huellaContrasena } from '../services/auth.service';
import { actualizarCierreConfig } from '../services/cierreConfig.service';
import { hashPassword } from '../utils/password';
import { borrarEmpresas } from './b7-c1-limpieza';
import { como, type Cliente } from './b7-e1-ayuda';

function hostDeLaBd(): string {
  try {
    return new URL(process.env.DATABASE_URL ?? '').hostname;
  } catch {
    return '';
  }
}
const BD_DE_PRUEBAS = process.env.CI === 'true' || ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(hostDeLaBd());
const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

const SUFIJO = `${Date.now()}${randomBytes(3).toString('hex')}`;
const CONTRASENA = randomBytes(18).toString('base64url');

let E = '';
let R = '';
const ids: string[] = [];
let admin: Cliente;
let contable: Cliente;
let global: Cliente;

async function usuario(nombre: string, datos: { role?: 'admin' | 'contable'; esAdminGlobal?: boolean }): Promise<Cliente> {
  const u = await prisma.user.create({
    data: {
      email: `d14-${nombre}-${SUFIJO}@test.local`,
      passwordHash: await hashPassword(CONTRASENA),
      ...(datos.esAdminGlobal ? { isGlobalAdmin: true } : {}),
      ...(datos.role ? { memberships: { create: { companyId: E, role: datos.role } } } : {}),
    },
    select: { id: true, email: true, passwordHash: true },
  });
  ids.push(u.id);
  return como(authService.generateToken({ userId: u.id, email: u.email, roles: [], companies: [], esAdminGlobal: !!datos.esAdminGlobal, huellaContrasena: huellaContrasena(u.passwordHash) }));
}

const config = () => prisma.companyCierreConfig.findUniqueOrThrow({ where: { companyId: E }, select: { exigirCuadreBancos: true, toleranciaCuadre: true } });
const filasDeRastro = () => prisma.auditLog.count({ where: { companyId: E, action: 'UPDATE_CIERRE_CONFIG' } });

describeBd('D14: los ajustes del cuadre de bancos los cambia solo el administrador, y el margen va de 0 a 5 euros', () => {
  beforeAll(async () => {
    E = (await prisma.company.create({ data: { name: `D14 ${SUFIJO}`, fsBaseUrl: '', fsApiKeyEnc: '', isActive: true }, select: { id: true } })).id;
    R = `/companies/${E}/cuadre-bancos/config`;
    await prisma.companyCierreConfig.create({ data: { companyId: E, exigirCuadreBancos: true, toleranciaCuadre: 0.01 } });
    admin = await usuario('admin', { role: 'admin' });
    contable = await usuario('contable', { role: 'contable' });
    global = await usuario('global', { esAdminGlobal: true });
  }, 120_000);

  afterAll(async () => {
    if (!E) return;
    await prisma.auditLog.deleteMany({ where: { OR: [{ userId: { in: ids } }, { companyId: E }] } });
    await borrarEmpresas([E]);
    await prisma.user.deleteMany({ where: { id: { in: ids } } });
  }, 120_000);

  it('el contable no puede apagar la comprobación: 403, el ajuste no cambia y no queda rastro', async () => {
    const r = await contable.put(R, { exigirCuadreBancos: false });
    expect(r.status).toBe(403);
    expect(await config()).toEqual({ exigirCuadreBancos: true, toleranciaCuadre: 0.01 });
    expect(await filasDeRastro()).toBe(0);
  }, 60_000);

  it('el contable tampoco puede cambiar el margen, pero sí leer los ajustes', async () => {
    expect((await contable.put(R, { toleranciaCuadre: 1 })).status).toBe(403);
    const r = await contable.get(R);
    expect(r.status).toBe(200);
    expect(r.body.data).toEqual({ exigirCuadreBancos: true, toleranciaCuadre: 0.01 });
  }, 60_000);

  it.each([500, 5.01, -1, -0.01, '500', null, '', true, [1], '1e3'])('el administrador no puede guardar el margen %p: 400, sin cambio y sin rastro', async (margen) => {
    const r = await admin.put(R, { toleranciaCuadre: margen });
    expect(r.status).toBe(400);
    expect(r.body.details).toMatchObject({ campo: 'toleranciaCuadre' });
    expect(await config()).toEqual({ exigirCuadreBancos: true, toleranciaCuadre: 0.01 });
    expect(await filasDeRastro()).toBe(0);
  }, 60_000);

  it('un margen fuera de rango tampoco pasa con un interruptor válido en el mismo cuerpo', async () => {
    expect((await admin.put(R, { exigirCuadreBancos: false, toleranciaCuadre: 500 })).status).toBe(400);
    expect(await config()).toEqual({ exigirCuadreBancos: true, toleranciaCuadre: 0.01 });
  }, 60_000);

  it.each([0, 5, 2.5, 0.01])('el administrador sí guarda el margen %p', async (margen) => {
    const r = await admin.put(R, { toleranciaCuadre: margen });
    expect(r.status).toBe(200);
    expect((await config()).toleranciaCuadre).toBe(margen);
  }, 60_000);

  it('el administrador apaga y enciende la comprobación, con su rastro', async () => {
    const antes = await filasDeRastro();
    expect((await admin.put(R, { exigirCuadreBancos: false })).status).toBe(200);
    expect((await config()).exigirCuadreBancos).toBe(false);
    expect((await admin.put(R, { exigirCuadreBancos: true })).status).toBe(200);
    expect(await filasDeRastro()).toBe(antes + 2);
  }, 60_000);

  it('el administrador global también puede cambiarlos', async () => {
    const r = await global.put(R, { toleranciaCuadre: 0.02 });
    expect(r.status).toBe(200);
    expect((await config()).toleranciaCuadre).toBe(0.02);
  }, 60_000);

  it('el servicio rechaza por su cuenta un margen fuera de rango (defensa ante otro llamador), sin tocar nada', async () => {
    const antes = await filasDeRastro();
    await expect(actualizarCierreConfig(E, { toleranciaCuadre: 500 })).rejects.toMatchObject({ statusCode: 400 });
    await expect(actualizarCierreConfig(E, { toleranciaCuadre: -1 })).rejects.toMatchObject({ statusCode: 400 });
    await expect(actualizarCierreConfig(E, { toleranciaCuadre: Number.NaN })).rejects.toMatchObject({ statusCode: 400 });
    expect((await config()).toleranciaCuadre).toBe(0.02);
    expect(await filasDeRastro()).toBe(antes);
  }, 60_000);

  it('un margen antiguo fuera de rango no se revalida: el administrador puede seguir encendiendo el control', async () => {
    // Fila escrita antes del tope (directa a la base, como estaría una empresa antigua).
    await prisma.companyCierreConfig.update({ where: { companyId: E }, data: { exigirCuadreBancos: false, toleranciaCuadre: 500 } });
    const r = await admin.put(R, { exigirCuadreBancos: true });
    expect(r.status).toBe(200);
    expect(await config()).toEqual({ exigirCuadreBancos: true, toleranciaCuadre: 500 });
    expect((await admin.get(R)).body.data).toEqual({ exigirCuadreBancos: true, toleranciaCuadre: 500 });
  }, 60_000);
});
