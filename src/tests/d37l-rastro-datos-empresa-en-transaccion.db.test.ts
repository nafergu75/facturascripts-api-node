/**
 * D37 (datos de la empresa): el rastro de cambiar los datos legales y de poner o quitar el logo
 * se graba DENTRO de la transacción de la operación. Si el rastro no se puede grabar, los datos
 * y el logo se quedan como estaban y el error llega al cliente; si se hace, deja exactamente una
 * fila con la acción y el detalle de siempre.
 *
 * Antes el rastro lo escribía el controlador después de que el servicio ya había guardado, y
 * un fallo al escribirlo se callaba: el cambio quedaba hecho sin rastro.
 *
 * App REAL (token con su sesión, empresa de la ruta y authorize). Necesita MySQL. Datos inventados.
 * Los casos van en orden: cada uno parte de lo que dejó el anterior.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, jest } from '@jest/globals';
import { randomBytes, randomInt } from 'crypto';
import request from 'supertest';
import { app } from '../app';
import { prisma } from '../config/database';
import * as auditoria from '../services/auditoria.service';
import { authService } from '../services/auth.service';
import { legalConfigService } from '../services/legalConfig.service';
import { hashPassword } from '../utils/password';
import { BD_DE_PRUEBAS, empresaDePrueba, type EmpresaDePrueba } from './b9-ayuda-ventas';

const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('logo inventado')]);

let e: EmpresaDePrueba;
let idUsuario = '';
let token = '';

/** El rastro dentro de la transacción no se puede grabar (la tabla de auditoría falla). */
function rastroCaido() {
  return jest.spyOn(auditoria, 'registrarAuditoriaEnTransaccion').mockRejectedValue(new Error('rastro caído') as never);
}
const rastro = (accion: string) => prisma.auditLog.findMany({ where: { companyId: e.id, action: accion }, orderBy: { timestamp: 'asc' } });
/** Los datos de la empresa tal cual están en la base (en texto, para compararlos enteros). */
const datos = async () => JSON.stringify(await prisma.legalConfig.findUnique({ where: { companyId: e.id } }));
/** Un CIF de sociedad limitada inventado, con su control. */
function cifSl(): string {
  const cuerpo = String(randomInt(1_000_000, 9_999_999));
  const suma = [...cuerpo].reduce((t, c, i) => {
    const n = Number(c) * (i % 2 === 0 ? 2 : 1);
    return t + Math.floor(n / 10) + (n % 10);
  }, 0);
  return `B${cuerpo}${(10 - (suma % 10)) % 10}`;
}
const poner = (cuerpo: object) => request(app).put(`/companies/${e.id}/legal-config`).set('Authorization', `Bearer ${token}`).send(cuerpo);
const quitarLogo = () => request(app).delete(`/companies/${e.id}/legal-config/logo`).set('Authorization', `Bearer ${token}`);
const subirLogo = () =>
  request(app)
    .put(`/companies/${e.id}/legal-config/logo`)
    .set('Authorization', `Bearer ${token}`)
    .attach('logo', PNG, { filename: 'logo.png', contentType: 'image/png' });

describeBd('D37: el rastro de los datos de la empresa va dentro de la transacción de la operación', () => {
  beforeAll(async () => {
    e = await empresaDePrueba('d37l-leg');
    const u = (await prisma.membership.findFirstOrThrow({ where: { companyId: e.id }, select: { user: { select: { id: true, email: true } } } })).user;
    idUsuario = u.id;
    // `e.pide` no sube ficheros: una sesión propia del mismo administrador (la suya deja de valer).
    const contrasena = randomBytes(18).toString('base64url');
    await prisma.user.update({ where: { id: u.id }, data: { passwordHash: await hashPassword(contrasena) } });
    token = (await authService.login({ email: u.email, password: contrasena })).token;
  }, 120_000);

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    await e.limpiar();
  }, 120_000);

  const NIF_NUEVO = cifSl();

  it.each([
    ['un dato suelto', { denominacion: 'Razón Inventada SL' }],
    ['la forma jurídica', { tipoSociedad: 'SLU' }],
    ['el NIF', { nif: NIF_NUEVO }],
  ])('si el rastro no se puede grabar, no se guarda %s', async (_nombre, cuerpo) => {
    const antes = await datos();
    const espia = rastroCaido();
    const r = await poner(cuerpo);
    expect(espia).toHaveBeenCalledTimes(1);
    expect(r.status).toBeGreaterThanOrEqual(500);
    expect(await datos()).toBe(antes);
    expect(await rastro('UPDATE_LEGAL_CONFIG')).toHaveLength(0);
    expect(await rastro('NIF_EMPRESA_CAMBIADO')).toHaveLength(0);
  }, 60_000);

  it('con el rastro en pie el cambio deja una sola fila, con el antes y el después', async () => {
    const r = await poner({ denominacion: 'Razón Inventada SL', telefono: '600000000' });
    expect(r.status).toBe(200);
    expect(r.body.data.cambios).toBeUndefined();
    const filas = await rastro('UPDATE_LEGAL_CONFIG');
    expect(filas).toHaveLength(1);
    expect(filas[0]).toMatchObject({ userId: idUsuario, resourceType: 'LEGAL_CONFIG', resourceId: r.body.data.id });
    expect(filas[0].meta).toEqual({
      cambios: { denominacion: { antes: `Empresa ${e.id}`, despues: 'Razón Inventada SL' } },
      camposSinDetalle: ['telefono'],
    });
  }, 60_000);

  it('con el rastro en pie el cambio de NIF deja su fila y la del NIF, una de cada', async () => {
    const r = await poner({ nif: NIF_NUEVO });
    expect(r.status).toBe(200);
    const filas = await rastro('UPDATE_LEGAL_CONFIG');
    expect(filas).toHaveLength(2);
    expect(filas[1].meta).toEqual({ cambios: { nif: { antes: 'B10000008', despues: NIF_NUEVO } } });
    expect(await rastro('NIF_EMPRESA_CAMBIADO')).toHaveLength(1);
  }, 60_000);

  it('si el rastro no se puede grabar, el logo no se guarda', async () => {
    const antes = await datos();
    const espia = rastroCaido();
    const r = await subirLogo();
    expect(espia).toHaveBeenCalledTimes(1);
    expect(r.status).toBeGreaterThanOrEqual(500);
    expect(await datos()).toBe(antes);
    expect(await rastro('UPDATE_COMPANY_LOGO')).toHaveLength(0);
  }, 60_000);

  it('con el rastro en pie el logo se guarda y deja una sola fila', async () => {
    expect((await subirLogo()).status).toBe(200);
    expect(await legalConfigService.obtenerLogo(e.id)).toMatchObject({ mime: 'image/png' });
    const filas = await rastro('UPDATE_COMPANY_LOGO');
    expect(filas).toHaveLength(1);
    expect(filas[0]).toMatchObject({ userId: idUsuario, resourceType: 'LEGAL_CONFIG', resourceId: e.id, meta: null });
  }, 60_000);

  it('si el rastro no se puede grabar, el logo no se quita', async () => {
    const espia = rastroCaido();
    const r = await quitarLogo();
    expect(espia).toHaveBeenCalledTimes(1);
    expect(r.status).toBeGreaterThanOrEqual(500);
    expect(await legalConfigService.obtenerLogo(e.id)).not.toBeNull();
    expect(await rastro('DELETE_COMPANY_LOGO')).toHaveLength(0);
  }, 60_000);

  it('con el rastro en pie quitar el logo deja una sola fila; repetirlo, sin logo, ninguna más', async () => {
    expect((await quitarLogo()).status).toBe(200);
    expect(await legalConfigService.obtenerLogo(e.id)).toBeNull();
    expect((await quitarLogo()).status).toBe(200);
    const filas = await rastro('DELETE_COMPANY_LOGO');
    expect(filas).toHaveLength(1);
    expect(filas[0]).toMatchObject({ userId: idUsuario, resourceType: 'LEGAL_CONFIG', resourceId: e.id, meta: null });
  }, 60_000);
});
