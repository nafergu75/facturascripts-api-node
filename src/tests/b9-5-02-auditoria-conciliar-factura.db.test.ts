/**
 * B9-5-02: conciliar un movimiento del banco con una factura crea el cobro y su asiento.
 * Tiene que quedar en AuditLog quién lo hizo, en qué empresa, sobre qué movimiento y lo
 * esencial del cobro, por las dos rutas HTTP que llegan ahí (la de bancos y la de
 * tesorería, que es la de la pantalla). Y el cobro, con su usuario (createdBy).
 * App REAL (token con su sesión, empresa de la ruta y authorize). Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { randomBytes } from 'crypto';
import { Prisma } from '@prisma/client';
import request from 'supertest';
import { app } from '../app';
import { prisma } from '../config/database';
import { authService } from '../services/auth.service';
import { asegurarPlanContableEmpresa } from '../services/chart-of-accounts.service';
import { incomeInvoicesService } from '../services/income-invoices.service';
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
const E = `b9502-${SUF}`;
const CONTRASENA = randomBytes(18).toString('base64url');
const BANCO = '57200001';

let bancoId = '';
let clienteId = '';
let token = '';
let idUsuario = '';

const post = (ruta: string, body: object) =>
  request(app).post(`/companies/${E}${ruta}`).set('Authorization', `Bearer ${token}`).send(body);

async function venta(precio: number) {
  const f = await incomeInvoicesService.crearIngreso({
    companyId: E,
    customer: { id: clienteId },
    fechaEmision: '2026-11-08',
    fechaVencimiento: '2099-12-31',
    lineas: [{ descripcion: 'Azulejo', cantidad: 1, precioUnitario: precio, tipoIva: 21 }],
  });
  const g = await prisma.incomeInvoice.findUniqueOrThrow({ where: { id: f.id }, select: { id: true, totalFactura: true } });
  return { id: g.id, total: Number(g.totalFactura) };
}
const movimiento = async (importe: number) =>
  (await prisma.bankMovement.create({ data: { companyId: E, cuentaBancariaId: bancoId, fecha: '2026-12-05', importe, concepto: 'TRANSFERENCIA', origen: 'csv' } })).id;
const rastro = (movId: string) => prisma.auditLog.findMany({ where: { companyId: E, resourceType: 'BankMovement', resourceId: movId } });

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

describeBd('B9-5-02: conciliar un movimiento con una factura deja rastro en la auditoría', () => {
  beforeAll(async () => {
    await prisma.company.create({ data: { id: E, name: `Empresa ${E}`, fsBaseUrl: 'http://localhost', fsApiKeyEnc: 'k', isActive: true } });
    await prisma.legalConfig.create({ data: { companyId: E, denominacion: `Empresa ${E}`, nif: 'B10000008' } });
    await asegurarPlanContableEmpresa(E);
    await prisma.chartOfAccounts.create({ data: { companyId: E, codigo: BANCO, nombre: 'Banco', grupo: 5, nivel: 4, naturaleza: 'ACTIVO', tipoUso: 'BALANCE' } });
    bancoId = (await prisma.bankAccount.create({ data: { companyId: E, iban: 'ES9121000418450200051332', subcuentaCodigo: BANCO, bancoNombre: 'Banco' } })).id;
    clienteId = (await prisma.customer.create({ data: { companyId: E, nombreFiscal: 'Reformas Inventadas SL', nifCif: 'B20000006' } })).id;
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

  const RUTAS: Array<[string, (m: string, f: string) => request.Test, number]> = [
    ['la ruta de bancos (…/bancos/movimientos/:id/conciliar-factura)', (m: string, f: string) => post(`/bancos/movimientos/${m}/conciliar-factura`, { facturaId: f }), 100],
    ['la ruta de tesorería (…/treasury/movements/:id/reconcile)', (m: string, f: string) => post(`/treasury/movements/${m}/reconcile`, { tipoOrigen: 'factura_ingreso', origenId: f }), 200],
  ];
  it.each(RUTAS)(
    'por %s queda la fila en AuditLog con empresa, usuario, movimiento y cobro, y el cobro con su usuario',
    async (_nombre, conciliar, precio) => {
      const f = await venta(precio);
      const m = await movimiento(f.total);

      const r = await conciliar(m, f.id);
      expect(r.status).toBe(201);
      const cobroId = String(r.body.data.cobroId);

      // El cobro existe, con su asiento… y con quién lo registró.
      const cobro = await prisma.invoicePayment.findUniqueOrThrow({ where: { id: cobroId } });
      expect(cobro.journalEntryId).toBeTruthy();
      expect(cobro.createdBy).toBe(idUsuario);

      // Y la auditoría lo cuenta: quién, de qué empresa, qué movimiento y qué cobro.
      const filas = await rastro(m);
      expect(filas).toHaveLength(1);
      expect(filas[0]).toMatchObject({ companyId: E, userId: idUsuario, action: 'CONCILIAR_CON_FACTURA', resourceType: 'BankMovement', resourceId: m });
      expect(filas[0].meta).toMatchObject({ cobroId, facturaId: f.id, tipo: 'INGRESO', importe: f.total, fecha: '2026-12-05' });
    },
    60_000,
  );

  it('si la conciliación no se hace (el movimiento ya estaba conciliado), no añade otra fila', async () => {
    const f = await venta(300);
    const otra = await venta(300);
    const m = await movimiento(f.total);
    expect((await post(`/treasury/movements/${m}/reconcile`, { tipoOrigen: 'factura_ingreso', origenId: f.id })).status).toBe(201);
    const antes = (await rastro(m)).length;
    expect((await post(`/bancos/movimientos/${m}/conciliar-factura`, { facturaId: otra.id })).status).toBe(409);
    expect((await rastro(m)).length).toBe(antes);
  }, 60_000);
});
