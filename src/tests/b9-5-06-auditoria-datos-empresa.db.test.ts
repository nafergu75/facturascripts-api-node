/**
 * B9-5-06: cambiar los datos fiscales de la empresa dejaba UPDATE_LEGAL_CONFIG con el meta
 * vacío (no se sabía qué dato había antes), y quitar el logo no dejaba fila. Tiene que quedar
 * qué campos cambiaron, con su antes y su después; del teléfono, el correo, la persona de
 * contacto y la dirección, solo el nombre del campo.
 * App REAL (token con su sesión, empresa de la ruta y authorize). Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { prisma } from '../config/database';
import { BD_DE_PRUEBAS, empresaDePrueba, type EmpresaDePrueba } from './b9-ayuda-ventas';

const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

let e: EmpresaDePrueba;
let idUsuario = '';

const rastro = (action: string) =>
  prisma.auditLog.findMany({ where: { companyId: e.id, resourceType: 'LEGAL_CONFIG', action }, orderBy: { timestamp: 'asc' } });

describeBd('B9-5-06: cambiar los datos de la empresa o quitar el logo deja rastro de qué cambió', () => {
  beforeAll(async () => {
    e = await empresaDePrueba('b9-5-06');
    idUsuario = (await prisma.membership.findFirstOrThrow({ where: { companyId: e.id }, select: { userId: true } })).userId;
  }, 120_000);

  afterAll(async () => {
    await e.limpiar();
  }, 120_000);

  it('el cambio de denominación, municipio y actividad queda con el antes y el después', async () => {
    const r = await e.pide('put', '/legal-config', { denominacion: 'Razón Inventada SL', municipio: 'Villa Ficticia', actividad: 'Venta de humo' });
    expect(r.status).toBe(200);
    // Lo que cambió no viaja en la respuesta.
    expect(r.body.data.cambios).toBeUndefined();

    const filas = await rastro('UPDATE_LEGAL_CONFIG');
    expect(filas).toHaveLength(1);
    expect(filas[0]).toMatchObject({ companyId: e.id, userId: idUsuario, resourceId: r.body.data.id });
    expect(filas[0].meta).toEqual({
      cambios: {
        denominacion: { antes: `Empresa ${e.id}`, despues: 'Razón Inventada SL' },
        municipio: { antes: null, despues: 'Villa Ficticia' },
        actividad: { antes: null, despues: 'Venta de humo' },
      },
    });
  }, 60_000);

  it('del teléfono, el correo, la persona de contacto y la dirección solo queda el nombre del campo', async () => {
    const r = await e.pide('put', '/legal-config', {
      denominacion: 'Razón Inventada SL',
      telefono: '600000000',
      email: 'nadie@ejemplo.test',
      personaContacto: 'Apellido Inventado Nombre',
      domicilioSocial: 'Calle de Mentira 1',
      codigoPostal: '46001',
      provincia: 'Valencia',
    });
    expect(r.status).toBe(200);

    const fila = (await rastro('UPDATE_LEGAL_CONFIG')).pop();
    expect(fila?.meta).toEqual({
      cambios: { provincia: { antes: null, despues: 'Valencia' } },
      camposSinDetalle: ['codigoPostal', 'domicilioSocial', 'email', 'personaContacto', 'telefono'],
    });
    const texto = JSON.stringify(fila?.meta);
    for (const dato of ['600000000', 'nadie@ejemplo.test', 'Apellido Inventado', 'Calle de Mentira', '46001']) expect(texto).not.toContain(dato);
  }, 60_000);

  it('quitar el logo deja su fila; si no había logo, no deja ninguna (B9-5-06-R1)', async () => {
    // Sin logo: 200 como siempre, pero no hay borrado que anotar.
    expect((await e.pide('delete', '/legal-config/logo')).status).toBe(200);
    expect(await rastro('DELETE_COMPANY_LOGO')).toHaveLength(0);

    await prisma.legalConfig.update({ where: { companyId: e.id }, data: { logo: Buffer.from([1, 2, 3]), logoMime: 'image/png' } });
    const r = await e.pide('delete', '/legal-config/logo');
    expect(r.status).toBe(200);
    const filas = await rastro('DELETE_COMPANY_LOGO');
    expect(filas).toHaveLength(1);
    expect(filas[0]).toMatchObject({ companyId: e.id, userId: idUsuario });
  }, 60_000);

  it('un cambio rechazado (400) no deja fila', async () => {
    const antes = await prisma.auditLog.count({ where: { companyId: e.id, resourceType: 'LEGAL_CONFIG' } });
    expect((await e.pide('put', '/legal-config', { pais: 'SP' })).status).toBe(400);
    expect(await prisma.auditLog.count({ where: { companyId: e.id, resourceType: 'LEGAL_CONFIG' } })).toBe(antes);
  }, 60_000);
});
