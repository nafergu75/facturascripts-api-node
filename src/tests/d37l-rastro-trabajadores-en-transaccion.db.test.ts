/**
 * D37 (trabajadores): el rastro del alta, la edición, la baja y el borrado de un trabajador se
 * graba DENTRO de la transacción de la operación. Si el rastro no se puede grabar, la ficha se
 * queda como estaba y el error llega al cliente; si se hace, deja exactamente una fila con la
 * acción y el detalle de siempre (de los datos sensibles, solo el nombre del campo).
 *
 * Antes el rastro lo escribía el controlador después de que el servicio ya había guardado, y
 * un fallo al escribirlo se callaba: el cambio quedaba hecho sin rastro.
 *
 * App REAL (token con su sesión, empresa de la ruta y authorize). Necesita MySQL. NIF inventados.
 * Los casos van en orden: cada uno parte de lo que dejó el anterior.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, jest } from '@jest/globals';
import { prisma } from '../config/database';
import * as auditoria from '../services/auditoria.service';
import { actualizarEmpleado, borrarEmpleado, crearEmpleado, darDeBajaEmpleado } from '../services/empleados.service';
import { controlNaf, letraNif } from '../utils/nif';
import { BD_DE_PRUEBAS, empresaDePrueba, type EmpresaDePrueba } from './b9-ayuda-ventas';

const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

const nif = (n: number) => `${String(n).padStart(8, '0')}${letraNif(n)}`;
const NIF = nif(72000001);
const NAF = `2811223344${controlNaf(28, 11223344)}`;
const OTRO_NAF = `4655667788${controlNaf(46, 55667788)}`;

let e: EmpresaDePrueba;
let idUsuario = '';
let id = '';

/** El rastro dentro de la transacción no se puede grabar (la tabla de auditoría falla). */
function rastroCaido() {
  return jest.spyOn(auditoria, 'registrarAuditoriaEnTransaccion').mockRejectedValue(new Error('rastro caído') as never);
}
const rastro = (accion: string) => prisma.auditLog.findMany({ where: { companyId: e.id, action: accion }, orderBy: { timestamp: 'asc' } });
/** La ficha tal cual está en la base (en texto, para compararla entera). */
const fichaEnTexto = async () => JSON.stringify(await prisma.empleado.findUnique({ where: { id } }));
const ficha = () => prisma.empleado.findUnique({ where: { id } });

describeBd('D37: el rastro de los trabajadores va dentro de la transacción de la operación', () => {
  beforeAll(async () => {
    e = await empresaDePrueba('d37l-emp');
    idUsuario = (await prisma.membership.findFirstOrThrow({ where: { companyId: e.id }, select: { userId: true } })).userId;
  }, 120_000);

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    await e.limpiar();
  }, 120_000);

  it('si el rastro no se puede grabar, el trabajador no se da de alta', async () => {
    const espia = rastroCaido();
    const r = await e.pide('post', '/empleados', { nif: NIF, nombre: 'Persona', apellidos: 'Inventada', naf: NAF });
    expect(espia).toHaveBeenCalledTimes(1);
    expect(r.status).toBeGreaterThanOrEqual(500);
    expect(await prisma.empleado.count({ where: { companyId: e.id } })).toBe(0);
    expect(await rastro('CREAR_EMPLEADO')).toHaveLength(0);
  }, 60_000);

  it('con el rastro en pie el alta deja una sola fila, y repetirla da 409 sin dejar otra', async () => {
    const r = await e.pide('post', '/empleados', { nif: NIF, nombre: 'Persona', apellidos: 'Inventada', naf: NAF });
    expect(r.status).toBe(201);
    id = String(r.body.data.id);
    expect(r.body.data.naf).toBe(NAF);
    const filas = await rastro('CREAR_EMPLEADO');
    expect(filas).toHaveLength(1);
    expect(filas[0]).toMatchObject({ userId: idUsuario, resourceType: 'EMPLEADO', resourceId: id });
    expect(filas[0].meta).toEqual({ nif: NIF, nombre: 'Persona Inventada' });

    // Dos altas a la vez del mismo NIF: una entra y la otra es el 409 de siempre (índice único).
    const otro = nif(72000002);
    const dos = await Promise.all([1, 2].map(() => e.pide('post', '/empleados', { nif: otro, nombre: 'Doble' })));
    expect(dos.map((x) => x.status).sort()).toEqual([201, 409]);
    expect(await rastro('CREAR_EMPLEADO')).toHaveLength(2);
  }, 60_000);

  it('si el rastro no se puede grabar, la edición no se guarda', async () => {
    const antes = await fichaEnTexto();
    const espia = rastroCaido();
    const r = await e.pide('put', `/empleados/${id}`, { clave190: 'B', observaciones: 'Texto inventado' });
    expect(espia).toHaveBeenCalledTimes(1);
    expect(r.status).toBeGreaterThanOrEqual(500);
    expect(await fichaEnTexto()).toBe(antes);
    expect(await rastro('EDITAR_EMPLEADO')).toHaveLength(0);
  }, 60_000);

  it('con el rastro en pie la edición deja una sola fila; de los datos sensibles, solo el nombre del campo', async () => {
    const r = await e.pide('put', `/empleados/${id}`, { clave190: 'B', observaciones: 'Texto inventado', naf: OTRO_NAF, discapacidad: 2 });
    expect(r.status).toBe(200);
    expect(r.body.data.cambios).toBeUndefined();
    expect(r.body.data).toMatchObject({ naf: OTRO_NAF, discapacidad: 2 });
    const filas = await rastro('EDITAR_EMPLEADO');
    expect(filas).toHaveLength(1);
    expect(filas[0]).toMatchObject({ userId: idUsuario, resourceType: 'EMPLEADO', resourceId: id });
    expect(filas[0].meta).toEqual({
      cambios: { clave190: { antes: 'A', despues: 'B' } },
      camposSinDetalle: ['discapacidad', 'naf', 'observaciones'],
    });
  }, 60_000);

  it('si el rastro no se puede grabar, la baja no se hace', async () => {
    const espia = rastroCaido();
    const r = await e.pide('post', `/empleados/${id}/baja`, { fechaBaja: '2026-06-30' });
    expect(espia).toHaveBeenCalledTimes(1);
    expect(r.status).toBeGreaterThanOrEqual(500);
    expect(await ficha()).toMatchObject({ activo: true, fechaBaja: null });
    expect(await rastro('BAJA_EMPLEADO')).toHaveLength(0);
  }, 60_000);

  it('con el rastro en pie la baja deja una sola fila, con la fecha', async () => {
    const r = await e.pide('post', `/empleados/${id}/baja`, { fechaBaja: '2026-06-30' });
    expect(r.status).toBe(200);
    // La respuesta lleva los datos protegidos descifrados (dentro de la transacción no se puede).
    expect(r.body.data).toMatchObject({ naf: OTRO_NAF, discapacidad: 2 });
    expect(r.body.data.datoIlegible).toBeUndefined();
    expect(await ficha()).toMatchObject({ activo: false, fechaBaja: '2026-06-30' });
    const filas = await rastro('BAJA_EMPLEADO');
    expect(filas).toHaveLength(1);
    expect(filas[0]).toMatchObject({ userId: idUsuario, resourceType: 'EMPLEADO', resourceId: id });
    expect(filas[0].meta).toEqual({ fechaBaja: '2026-06-30' });
  }, 60_000);

  it('si el rastro no se puede grabar, el trabajador no se borra', async () => {
    const espia = rastroCaido();
    const r = await e.pide('delete', `/empleados/${id}`);
    expect(espia).toHaveBeenCalledTimes(1);
    expect(r.status).toBeGreaterThanOrEqual(500);
    expect(await ficha()).not.toBeNull();
    expect(await rastro('BORRAR_EMPLEADO')).toHaveLength(0);
  }, 60_000);

  it('con el rastro en pie el borrado deja una sola fila, con a quién correspondía', async () => {
    const r = await e.pide('delete', `/empleados/${id}`);
    expect(r.status).toBe(200);
    expect(await ficha()).toBeNull();
    const filas = await rastro('BORRAR_EMPLEADO');
    expect(filas).toHaveLength(1);
    expect(filas[0]).toMatchObject({ userId: idUsuario, resourceType: 'EMPLEADO', resourceId: id });
    expect(filas[0].meta).toEqual({ nif: NIF, nombre: 'Persona Inventada' });
  }, 60_000);

  it('los usos internos, sin usuario, siguen sin dejar rastro', async () => {
    const antes = await prisma.auditLog.count({ where: { companyId: e.id } });
    const x = await crearEmpleado(e.id, { nif: nif(72000003), nombre: 'Interna' });
    await actualizarEmpleado(e.id, x.id, { nombre: 'Interna Dos' });
    await darDeBajaEmpleado(e.id, x.id, { fechaBaja: '2026-06-30' });
    await borrarEmpleado(e.id, x.id);
    expect(await prisma.auditLog.count({ where: { companyId: e.id } })).toBe(antes);
  }, 60_000);
});
