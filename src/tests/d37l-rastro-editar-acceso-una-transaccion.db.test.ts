/**
 * D37 («Editar acceso»): el rol en la empresa y, si vienen, el nombre y el teléfono de la cuenta
 * se guardan con sus dos filas de rastro en UNA sola transacción (`datosPersonales` de
 * asignarRol). Si falla la segunda fila, tampoco cambia el rol ni queda la primera.
 *
 * Con dos transacciones (asignarRol y después actualizarUsuario), un fallo en la segunda dejaba el
 * rol cambiado, con su fila, y al administrador un error que decía que no se había guardado.
 *
 * Servicio REAL. Necesita MySQL. Datos inventados. Los casos van en orden.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, jest } from '@jest/globals';
import { randomBytes } from 'crypto';
import { prisma } from '../config/database';
import * as auditoria from '../services/auditoria.service';
import { asignarRol, type OpcionesAcceso } from '../services/admin.service';
import { BD_DE_PRUEBAS, empresaDePrueba, type EmpresaDePrueba } from './b9-ayuda-ventas';

const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

const email = `d37l-editar-${Date.now()}${randomBytes(3).toString('hex')}@test.local`;
let e: EmpresaDePrueba;
let admin = '';
let id = '';

/** Solo falla la fila del nombre y el teléfono; la del rol se graba de verdad. */
function rastroDelNombreCaido() {
  const deVerdad = auditoria.registrarAuditoriaEnTransaccion;
  return jest.spyOn(auditoria, 'registrarAuditoriaEnTransaccion').mockImplementation(async (tx, entrada) => {
    if (entrada.action === 'UPDATE_USUARIO') throw new Error('rastro caído');
    await deVerdad(tx, entrada);
  });
}
const rastro = () => prisma.auditLog.findMany({ where: { companyId: e.id, resourceId: id }, orderBy: [{ timestamp: 'asc' }, { id: 'asc' }] });
const estado = async () => {
  const u = await prisma.user.findUniqueOrThrow({ where: { id }, select: { nombre: true, telefono: true, memberships: { select: { role: true } } } });
  return { nombre: u.nombre, telefono: u.telefono, rol: String(u.memberships[0]?.role) };
};
const editar = (rol: string, datosPersonales?: OpcionesAcceso['datosPersonales']) =>
  asignarRol(id, e.id, rol, undefined, { protegerUltimoAdmin: true, actorId: admin, datosPersonales });

const DE_ANTES = { nombre: 'Vera Vidal', telefono: null, rol: 'ventas' };

describeBd('D37: «Editar acceso» guarda el rol, los datos personales y su rastro en una transacción', () => {
  beforeAll(async () => {
    e = await empresaDePrueba('d37l-edi');
    admin = (await prisma.membership.findFirstOrThrow({ where: { companyId: e.id }, select: { userId: true } })).userId;
    id = (
      await prisma.user.create({
        data: { email, nombre: 'Vera Vidal', passwordHash: 'sin-uso', memberships: { create: { companyId: e.id, role: 'ventas' } } },
        select: { id: true },
      })
    ).id;
  }, 120_000);

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    if (id) {
      await prisma.membership.deleteMany({ where: { userId: id } });
      await prisma.auditLog.deleteMany({ where: { resourceId: id } });
      await prisma.user.delete({ where: { id } });
    }
    await e.limpiar();
  }, 120_000);

  it('si falla la fila del nombre, tampoco cambia el rol ni queda su fila', async () => {
    rastroDelNombreCaido();
    await expect(editar('contable', { nombre: 'Vera Vidal Ruiz', telefono: '600 000 000' })).rejects.toThrow('rastro caído');
    expect(await estado()).toEqual(DE_ANTES);
    expect(await rastro()).toHaveLength(0);
  }, 60_000);

  it('un nombre que no vale no cambia nada', async () => {
    await expect(editar('contable', { nombre: '   ' })).rejects.toMatchObject({ statusCode: 400 });
    expect(await estado()).toEqual(DE_ANTES);
    expect(await rastro()).toHaveLength(0);
  }, 60_000);

  it('con el rastro en pie cambian los dos y quedan dos filas, la del rol y la de los datos', async () => {
    const r = await editar('contable', { nombre: 'Vera Vidal Ruiz' });
    expect(r).toMatchObject({ rol: 'contable', rolAnterior: 'ventas', cambiado: true, cambiosDatos: { nombre: 'Vera Vidal Ruiz' } });
    expect(await estado()).toEqual({ nombre: 'Vera Vidal Ruiz', telefono: null, rol: 'contable' });
    const filas = await rastro();
    expect(filas.map((f) => f.action).sort()).toEqual(['CAMBIAR_ROL_EMPRESA', 'UPDATE_USUARIO']);
    const datos = filas.find((f) => f.action === 'UPDATE_USUARIO')!;
    expect(datos).toMatchObject({ userId: admin, companyId: e.id, resourceType: 'USUARIO', resourceId: id });
    expect(datos.meta).toEqual({ email, nombre: 'Vera Vidal Ruiz' });
  }, 60_000);

  it('guardar lo mismo no cambia nada ni deja fila; y sin datos personales no se tocan', async () => {
    expect(await editar('contable', { nombre: 'Vera Vidal Ruiz' })).toMatchObject({ cambiado: false, cambiosDatos: {} });
    expect((await editar('contable')).cambiosDatos).toBeUndefined();
    expect(await rastro()).toHaveLength(2);
  }, 60_000);

  it('solo el teléfono: deja su fila y ninguna del rol', async () => {
    const r = await editar('contable', { telefono: '600000000' });
    expect(r.cambiado).toBe(false);
    const { telefono } = await estado();
    expect(telefono).toBeTruthy();
    const filas = await rastro();
    expect(filas).toHaveLength(3);
    expect(filas.map((f) => f.meta)).toContainEqual({ email, telefono });
  }, 60_000);
});
