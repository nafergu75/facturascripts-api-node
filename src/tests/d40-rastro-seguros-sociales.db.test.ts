/**
 * D40: guardar los seguros sociales de un mes (RLC real, IT compensada, fecha de cargo)
 * deja rastro, con los importes de antes y de después, y lo deja DENTRO de la transacción
 * que guarda: si el rastro no se puede grabar, no se guarda nada. Consultar los seguros
 * sociales o la ficha de un trabajador sigue sin dejar rastro.
 *
 * App REAL (token con su sesión) y una empresa propia que se borra al acabar. Necesita
 * MySQL. Los casos van en orden: cada uno parte de lo que dejó el anterior.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, jest } from '@jest/globals';
import { randomBytes } from 'crypto';
import { prisma } from '../config/database';
import { authService } from '../services/auth.service';
import * as auditoria from '../services/auditoria.service';
import { hashPassword } from '../utils/password';
import { controlCif, letraNif } from '../utils/nif';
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
const ACCION = 'GUARDAR_SEGUROS_SOCIALES';

let E = '';
let R = '';
let admin = '';
let c: Cliente;

/** El rastro dentro de la transacción no se puede grabar (la tabla de auditoría falla). */
function rastroCaido() {
  return jest.spyOn(auditoria, 'registrarAuditoriaEnTransaccion').mockRejectedValue(new Error('rastro caído') as never);
}
const rastro = () => prisma.auditLog.findMany({ where: { companyId: E, action: ACCION }, orderBy: { timestamp: 'asc' } });
const fila = (tipo = 'NORMAL') =>
  prisma.liquidacionSS.findUnique({ where: { companyId_ejercicio_mes_tipo: { companyId: E, ejercicio: 2026, mes: 1, tipo } }, select: { totalRlc: true, compensacionIt: true, fechaCargoPrevista: true, observaciones: true } });
const importes = async (tipo = 'NORMAL') => {
  const f = await fila(tipo);
  return f ? { totalRlc: f.totalRlc === null ? null : Number(f.totalRlc), compensacionIt: Number(f.compensacionIt), fechaCargoPrevista: f.fechaCargoPrevista } : null;
};

describeBd('D40: guardar los seguros sociales de un mes deja rastro dentro de la transacción', () => {
  beforeAll(async () => {
    const siete = String(randomBytes(4).readUInt32BE(0) % 10_000_000).padStart(7, '0');
    E = (await prisma.company.create({ data: { name: `D40 ${SUFIJO}`, fsBaseUrl: '', fsApiKeyEnc: '', isActive: true }, select: { id: true } })).id;
    R = `/companies/${E}/nominas/seguros-sociales/2026/1`;
    await prisma.legalConfig.create({ data: { companyId: E, tipoSociedad: 'SL', pais: 'ES', denominacion: `D40 ${SUFIJO} SL`, nif: `B${siete}${controlCif(siete).cifra}` } });
    const email = `d40-${SUFIJO}@test.local`;
    admin = (await prisma.user.create({ data: { email, passwordHash: await hashPassword(CONTRASENA), memberships: { create: { companyId: E, role: 'admin' } } }, select: { id: true } })).id;
    c = como((await authService.login({ email, password: CONTRASENA })).token);
  }, 120_000);

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    if (!E) return;
    await prisma.auditLog.deleteMany({ where: { OR: [{ userId: admin }, { companyId: E }] } });
    await borrarEmpresas([E]);
    await prisma.user.deleteMany({ where: { id: admin } });
  }, 120_000);

  it('si el rastro no se puede grabar, no se guarda nada', async () => {
    rastroCaido();
    const r = await c.put(R, { totalRlc: 999, compensacionIt: 5 });
    expect(r.status).toBeGreaterThanOrEqual(500);
    expect(await fila()).toBeNull();
    expect(await rastro()).toHaveLength(0);
  }, 60_000);

  it('la primera vez deja una fila con los importes guardados y sin «antes»', async () => {
    const r = await c.put(R, { totalRlc: 1234.56, compensacionIt: 10, fechaCargoPrevista: '2026-02-27' });
    expect(r.status).toBe(200);
    expect(await importes()).toEqual({ totalRlc: 1234.56, compensacionIt: 10, fechaCargoPrevista: '2026-02-27' });
    const filas = await rastro();
    expect(filas).toHaveLength(1);
    expect(filas[0]).toMatchObject({ userId: admin, resourceType: 'NOMINA', resourceId: '2026-01' });
    expect(filas[0].meta).toEqual({ tipo: 'NORMAL', antes: null, despues: { totalRlc: 1234.56, compensacionIt: 10, fechaCargoPrevista: '2026-02-27' } });
  }, 60_000);

  it('al cambiarlo deja otra fila con el antes y el después', async () => {
    const r = await c.put(R, { totalRlc: 1300 });
    expect(r.status).toBe(200);
    const filas = await rastro();
    expect(filas).toHaveLength(2);
    expect(filas[1].meta).toEqual({
      tipo: 'NORMAL',
      antes: { totalRlc: 1234.56, compensacionIt: 10, fechaCargoPrevista: '2026-02-27' },
      despues: { totalRlc: 1300, compensacionIt: 10, fechaCargoPrevista: '2026-02-27' },
    });
  }, 60_000);

  it('si el rastro no se puede grabar, el cambio no queda hecho', async () => {
    rastroCaido();
    const r = await c.put(R, { totalRlc: 5000, compensacionIt: 0 });
    expect(r.status).toBeGreaterThanOrEqual(500);
    expect(await importes()).toEqual({ totalRlc: 1300, compensacionIt: 10, fechaCargoPrevista: '2026-02-27' });
    expect(await rastro()).toHaveLength(2);
  }, 60_000);

  it('las observaciones (texto libre) no van al rastro: solo consta que se han cambiado', async () => {
    const TEXTO = 'Baja de Fulano por enfermedad comun';
    const r = await c.put(R, { observaciones: TEXTO });
    expect(r.status).toBe(200);
    expect((await fila())?.observaciones).toBe(TEXTO);
    const filas = await rastro();
    expect(filas).toHaveLength(3);
    expect(filas[2].meta).toMatchObject({ tipo: 'NORMAL', camposSinDetalle: ['observaciones'] });
    expect(JSON.stringify(filas[2].meta)).not.toContain('Fulano');
  }, 60_000);

  it('la complementaria del mismo mes lleva su tipo en el rastro', async () => {
    const r = await c.put(R, { tipo: 'COMPLEMENTARIA', totalRlc: 80 });
    expect(r.status).toBe(200);
    const filas = await rastro();
    expect(filas).toHaveLength(4);
    expect(filas[3]).toMatchObject({ resourceId: '2026-01' });
    expect(filas[3].meta).toMatchObject({ tipo: 'COMPLEMENTARIA', antes: null, despues: { totalRlc: 80 } });
  }, 60_000);

  it('consultar los seguros sociales o la ficha de un trabajador sigue sin dejar rastro', async () => {
    const n = 40_400_001;
    const alta = await c.post(`/companies/${E}/empleados`, { nif: `${String(n).padStart(8, '0')}${letraNif(n)}`, nombre: 'Persona', apellidos: 'Consultada' });
    expect(alta.status).toBe(201);
    const antes = await prisma.auditLog.count({ where: { companyId: E } });
    expect((await c.get(R)).status).toBe(200);
    expect((await c.get(`/companies/${E}/nominas/seguros-sociales?ejercicio=2026`)).status).toBe(200);
    expect((await c.get(`/companies/${E}/empleados/${alta.body.data.id}`)).status).toBe(200);
    expect(await prisma.auditLog.count({ where: { companyId: E } })).toBe(antes);
  }, 60_000);
});
