/**
 * B9-5-14: el alta, la edición y el borrado de un trabajador dejaban CREAR/EDITAR/BORRAR_EMPLEADO
 * con el meta vacío: no se sabía qué cambió ni, tras el borrado, a quién correspondía la fila.
 * Tiene que quedar a quién (NIF y nombre) y qué campos cambiaron, con su antes y su después;
 * del número de afiliación, la discapacidad (dato de salud), los datos familiares y las
 * observaciones, solo el nombre del campo, nunca el valor.
 * App REAL (token con su sesión, empresa de la ruta y authorize). Necesita MySQL.
 * NIF y NAF inventados (con su control).
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { prisma } from '../config/database';
import { controlNaf, letraNif } from '../utils/nif';
import { BD_DE_PRUEBAS, empresaDePrueba, type EmpresaDePrueba } from './b9-ayuda-ventas';

const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

const nif = (n: number) => `${String(n).padStart(8, '0')}${letraNif(n)}`;
const naf = (prov: number, num: number) => `${String(prov).padStart(2, '0')}${String(num).padStart(8, '0')}${controlNaf(prov, num)}`;

let e: EmpresaDePrueba;
let idUsuario = '';

const rastro = (id: string, action: string) =>
  prisma.auditLog.findMany({ where: { companyId: e.id, resourceType: 'EMPLEADO', resourceId: id, action }, orderBy: { timestamp: 'asc' } });

describeBd('B9-5-14: alta, edición y borrado de un trabajador dicen a quién y qué cambió', () => {
  beforeAll(async () => {
    e = await empresaDePrueba('b9-5-14');
    idUsuario = (await prisma.membership.findFirstOrThrow({ where: { companyId: e.id }, select: { userId: true } })).userId;
  }, 120_000);

  afterAll(async () => {
    await e.limpiar();
  }, 120_000);

  it('alta, edición y borrado quedan con el trabajador y lo que cambió, sin NAF, discapacidad ni datos familiares', async () => {
    const NAF = naf(28, 11223344);
    const OTRO_NAF = naf(46, 55667788);
    const alta = await e.pide('post', '/empleados', { nif: nif(71000001), nombre: 'Persona', apellidos: 'Inventada', naf: NAF, discapacidad: 1, porcentajeIrpfActual: 12 });
    expect(alta.status).toBe(201);
    const id = String(alta.body.data.id);

    const filasAlta = await rastro(id, 'CREAR_EMPLEADO');
    expect(filasAlta).toHaveLength(1);
    expect(filasAlta[0]).toMatchObject({ companyId: e.id, userId: idUsuario });
    expect(filasAlta[0].meta).toEqual({ nif: nif(71000001), nombre: 'Persona Inventada' });

    const cambio = await e.pide('put', `/empleados/${id}`, {
      nif: nif(71000002),
      clave190: 'B',
      porcentajeIrpfActual: 15,
      naf: OTRO_NAF,
      discapacidad: 2,
      situacionFamiliar: 2,
      nifConyuge: nif(71000003),
      observaciones: 'Texto libre inventado',
      nombre: 'Persona',
    });
    expect(cambio.status).toBe(200);
    // Lo que cambió no viaja en la respuesta.
    expect(cambio.body.data.cambios).toBeUndefined();
    const filasCambio = await rastro(id, 'EDITAR_EMPLEADO');
    expect(filasCambio).toHaveLength(1);
    expect(filasCambio[0]).toMatchObject({ companyId: e.id, userId: idUsuario });
    expect(filasCambio[0].meta).toEqual({
      cambios: {
        nif: { antes: nif(71000001), despues: nif(71000002) },
        clave190: { antes: 'A', despues: 'B' },
      },
      // El % de IRPF, solo por nombre: de su valor se podria deducir la situacion personal (decision del propietario).
      camposSinDetalle: ['discapacidad', 'naf', 'nifConyuge', 'observaciones', 'porcentajeIrpfActual', 'situacionFamiliar'],
    });
    const texto = JSON.stringify(filasCambio[0].meta);
    for (const dato of [NAF, OTRO_NAF, nif(71000003), 'Texto libre']) expect(texto).not.toContain(dato);

    const borrado = await e.pide('delete', `/empleados/${id}`);
    expect(borrado.status).toBe(200);
    const filasBorrado = await rastro(id, 'BORRAR_EMPLEADO');
    expect(filasBorrado).toHaveLength(1);
    expect(filasBorrado[0]).toMatchObject({ companyId: e.id, userId: idUsuario });
    expect(filasBorrado[0].meta).toEqual({ nif: nif(71000002), nombre: 'Persona Inventada' });
  }, 60_000);

  it('lo que no se hace no deja fila: un alta repetida (409) y editar o borrar a quien no existe (404)', async () => {
    const alta = await e.pide('post', '/empleados', { nif: nif(71000009), nombre: 'Otra', apellidos: 'Inventada' });
    expect(alta.status).toBe(201);
    const antes = await prisma.auditLog.count({ where: { companyId: e.id, resourceType: 'EMPLEADO' } });
    expect((await e.pide('post', '/empleados', { nif: nif(71000009), nombre: 'Repetida' })).status).toBe(409);
    expect((await e.pide('put', '/empleados/no-existe', { nombre: 'Nadie' })).status).toBe(404);
    expect((await e.pide('delete', '/empleados/no-existe')).status).toBe(404);
    expect(await prisma.auditLog.count({ where: { companyId: e.id, resourceType: 'EMPLEADO' } })).toBe(antes);
  }, 60_000);
});
