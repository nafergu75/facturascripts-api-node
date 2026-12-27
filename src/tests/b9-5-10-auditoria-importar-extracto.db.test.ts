/**
 * B9-5-10: importar movimientos del banco (CSV pegado o fichero) no dejaba rastro de quién
 * ni cuándo: BankMovement no guarda usuario ni fichero, y AuditLog no decía nada. Por las
 * tres rutas HTTP que guardan movimientos tiene que quedar quién, en qué empresa, en qué
 * cuenta y cuántos movimientos entraron (y, en la del fichero, su nombre y los repetidos).
 * La vista previa (?vistaPrevia=1) no guarda nada y no deja fila.
 * App REAL (token con su sesión, empresa de la ruta y authorize). Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { randomBytes } from 'crypto';
import { Prisma } from '@prisma/client';
import request from 'supertest';
import { createApp } from '../app';
import { prisma } from '../config/database';
import { authService } from '../services/auth.service';
import { hashPassword } from '../utils/password';

function hostDeLaBd(): string {
  try {
    return new URL(process.env.DATABASE_URL ?? '').hostname;
  } catch {
    return '';
  }
}
const BD_DE_PRUEBAS = process.env.CI === 'true' || ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(hostDeLaBd());
const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

const SUF = `${Date.now()}${randomBytes(3).toString('hex')}`;
const E = `b9510-${SUF}`;
const CONTRASENA = randomBytes(18).toString('base64url');
const app = createApp({ limiteIp: 100_000, limiteUsuario: 100_000 });

let cuentaId = '';
let token = '';
let idUsuario = '';

const ruta = (r: string) => request(app).post(`/companies/${E}${r}`).set('Authorization', `Bearer ${token}`);
const rastro = () => prisma.auditLog.findMany({ where: { companyId: E, action: 'IMPORTAR_EXTRACTO' }, orderBy: { timestamp: 'asc' } });
const movimientos = () => prisma.bankMovement.count({ where: { companyId: E, cuentaBancariaId: cuentaId } });

async function limpiar(): Promise<void> {
  const usuarios = (await prisma.user.findMany({ where: { email: { endsWith: `-${SUF}@test.local` } }, select: { id: true } })).map((u) => u.id);
  await prisma.auditLog.deleteMany({ where: { OR: [{ userId: { in: usuarios } }, { companyId: E }] } });
  const modelos = Prisma.dmmf.datamodel.models.filter((m) => m.name !== 'Company' && m.fields.some((f) => f.name === 'companyId'));
  for (let pasada = 0; pasada < 6; pasada++) {
    let quedan = 0;
    for (const m of modelos) {
      const tabla = (prisma as unknown as Record<string, { deleteMany: (a: unknown) => Promise<unknown> }>)[m.name.charAt(0).toLowerCase() + m.name.slice(1)];
      try {
        await tabla.deleteMany({ where: { companyId: E } });
      } catch {
        quedan += 1;
      }
    }
    if (!quedan) break;
  }
  await prisma.user.deleteMany({ where: { id: { in: usuarios } } });
  await prisma.company.deleteMany({ where: { id: E } });
}

describeBd('B9-5-10: importar movimientos del banco deja rastro en la auditoría', () => {
  beforeAll(async () => {
    await prisma.company.create({ data: { id: E, name: `Empresa ${E}`, fsBaseUrl: 'http://localhost', fsApiKeyEnc: 'k', isActive: true } });
    await prisma.legalConfig.create({ data: { companyId: E, denominacion: `Empresa ${E}`, nif: 'B10000008' } });
    cuentaId = (await prisma.bankAccount.create({ data: { companyId: E, iban: 'ES9121000418450200051332', subcuentaCodigo: '57200001', bancoNombre: 'Banco Inventado' } })).id;
    const email = `admin-${SUF}@test.local`;
    const u = await prisma.user.create({
      data: { email, passwordHash: await hashPassword(CONTRASENA), memberships: { create: { companyId: E, role: 'admin' } } },
      select: { id: true },
    });
    idUsuario = u.id;
    token = (await authService.login({ email, password: CONTRASENA })).token;
  }, 120_000);

  afterAll(async () => {
    await limpiar();
  }, 120_000);

  it('el CSV de la ruta de bancos (…/bancos/cuentas/:id/importar-csv) queda en AuditLog', async () => {
    const r = await ruta(`/bancos/cuentas/${cuentaId}/importar-csv`).send({ csv: 'fecha;importe;concepto\n2026-03-02;100,00;COBRO UNO\n2026-03-03;-25,50;COMISION UNO' });
    expect(r.status).toBe(201);
    expect(r.body.data.importados).toBe(2);

    const filas = await rastro();
    expect(filas).toHaveLength(1);
    expect(filas[0]).toMatchObject({ companyId: E, userId: idUsuario, resourceType: 'BankAccount', resourceId: cuentaId });
    expect(filas[0].meta).toMatchObject({ via: 'csv', importados: 2 });
  }, 60_000);

  it('el CSV de la ruta de tesorería (…/treasury/bank-accounts/:id/statements) queda en AuditLog', async () => {
    const antes = (await rastro()).length;
    const r = await ruta(`/treasury/bank-accounts/${cuentaId}/statements`).send({ contenidoCSV: 'fecha;importe;concepto\n2026-03-04;300,00;COBRO DOS' });
    expect(r.status).toBe(201);
    expect(r.body.data.movimientosCreados).toBe(1);

    const filas = await rastro();
    expect(filas).toHaveLength(antes + 1);
    const fila = filas[filas.length - 1];
    expect(fila).toMatchObject({ companyId: E, userId: idUsuario, resourceType: 'BankAccount', resourceId: cuentaId });
    expect(fila.meta).toMatchObject({ via: 'csv', importados: 1 });
  }, 60_000);

  it('el fichero (…/statements/archivo) queda con su nombre, los nuevos y los repetidos; la vista previa, no', async () => {
    const antes = (await rastro()).length;
    // Uno ya importado arriba (repetido) y uno nuevo.
    const csv = Buffer.from('Fecha;Concepto;Importe\n04/03/2026;COBRO DOS;300,00\n05/03/2026;COBRO TRES;40,00\n');
    const hayAntes = await movimientos();

    const previa = await ruta(`/treasury/bank-accounts/${cuentaId}/statements/archivo?vistaPrevia=1`).attach('archivo', csv, 'extracto-marzo.csv');
    expect(previa.status).toBe(200);
    expect(previa.body.data).toMatchObject({ nuevos: 1, repetidos: 1 });
    expect(await movimientos()).toBe(hayAntes);
    expect(await rastro()).toHaveLength(antes);

    const r = await ruta(`/treasury/bank-accounts/${cuentaId}/statements/archivo`).attach('archivo', csv, 'extracto-marzo.csv');
    expect(r.status).toBe(201);
    expect(r.body.data).toMatchObject({ importados: 1, repetidos: 1 });
    expect(await movimientos()).toBe(hayAntes + 1);

    const filas = await rastro();
    expect(filas).toHaveLength(antes + 1);
    const fila = filas[filas.length - 1];
    expect(fila).toMatchObject({ companyId: E, userId: idUsuario, resourceType: 'BankAccount', resourceId: cuentaId });
    expect(fila.meta).toMatchObject({ via: 'archivo', archivo: 'extracto-marzo.csv', formato: 'csv', importados: 1, repetidos: 1 });
  }, 60_000);

  // B9-5-10-R1: los extractos que se bajan del banco suelen llevar la cuenta en el nombre.
  it.each([
    ['pegado a un guion bajo', 'ES9121000418450200051332_movimientos.csv'],
    ['en minúsculas y con guiones', 'extracto-es91-2100-0418-4502-0005-1332-abril.csv'],
  ])('el nombre del fichero se guarda con el IBAN tapado (%s)', async (_caso, nombre) => {
    const antes = (await rastro()).length;
    const csv = Buffer.from(`Fecha;Concepto;Importe\n06/04/2026;COBRO ${antes};${50 + antes},00\n`);
    const r = await ruta(`/treasury/bank-accounts/${cuentaId}/statements/archivo`).attach('archivo', csv, nombre);
    expect(r.status).toBe(201);

    const filas = await rastro();
    expect(filas).toHaveLength(antes + 1);
    const meta = filas[filas.length - 1].meta as { archivo?: string };
    const sinSeparar = JSON.stringify(meta).replace(/[\s-]/g, '').toUpperCase();
    expect(sinSeparar).not.toContain('ES9121000418450200051332');
    expect(sinSeparar).not.toContain('21000418450200051332');
    // Sigue sabiendose que fichero era: queda el resto del nombre y las cuatro ultimas cifras.
    expect(meta.archivo).toMatch(/1332/);
    expect(meta.archivo).toMatch(/\.csv$/);
  }, 60_000);

  it('una importación que no se hace (cuenta de otra empresa o que no existe) no deja fila', async () => {
    const antes = (await rastro()).length;
    const r = await ruta('/bancos/cuentas/no-existe/importar-csv').send({ csv: 'fecha;importe;concepto\n2026-03-06;1,00;NADA' });
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(await rastro()).toHaveLength(antes);
  }, 60_000);
});
