/**
 * B9-2-04. PATCH de una línea de asiento (Motor contable), por la ruta real.
 *
 *  (a) El PATCH leía el asiento en borrador, validaba y escribía la línea sin mirar
 *      otra vez el estado: si entre medias se aprobaba el asiento, quedaba un asiento
 *      definitivo con la cuenta cambiada después de aprobado. El orden se fuerza sin
 *      depender del reloj: la aprobación entera se cuela cuando el PATCH consulta la
 *      cuenta nueva en el plan (después de leer el asiento y antes de escribir). Vale
 *      igual con una sola conexión.
 *  (b) En asientos que no son manuales el PATCH admite importes negativos y debe y
 *      haber en la misma línea. Rechazarlo cambiaría una respuesta que hoy es 200 a
 *      400: no se corrige aquí (it.failing), queda a decisión del propietario.
 *
 * Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, jest } from '@jest/globals';
import { randomBytes } from 'crypto';
import request from 'supertest';
import { app } from '../app';
import { prisma } from '../config/database';
import { authService } from '../services/auth.service';
import { asegurarPlanContableEmpresa } from '../services/chart-of-accounts.service';
import { hashPassword } from '../utils/password';

const SUF = `${Date.now()}${randomBytes(3).toString('hex')}`;
const E = `b9-2-04-${SUF}`;
const CONTRASENA = randomBytes(18).toString('base64url');
let tk = '';
let n = 0;

type Respuesta = { status: number; body: any };
const ruta = (r: string) => `/companies/${E}/accounting${r}`;
const patch = (asientoId: string, lineaId: string, body: object): Promise<Respuesta> =>
  request(app).patch(ruta(`/journal-entries/${asientoId}/lines/${lineaId}`)).set('Authorization', `Bearer ${tk}`).send(body).then((x) => ({ status: x.status, body: x.body }));
const aprobar = (asientoId: string): Promise<Respuesta> =>
  request(app).post(ruta(`/journal-entries/${asientoId}/approve`)).set('Authorization', `Bearer ${tk}`).send({}).then((x) => ({ status: x.status, body: x.body }));

/** Borrador que no es manual: 629 al debe y 572 al haber, 100 €. */
async function borrador() {
  const a = await prisma.journalEntry.create({
    data: {
      companyId: E,
      fecha: new Date('2026-06-15T00:00:00Z'),
      numeroAsiento: `B9204-${++n}`,
      descripcion: 'Borrador de prueba',
      origen: 'TESORERIA',
      estado: 'DRAFT',
      lineas: {
        create: [
          { companyId: E, accountCode: '629', accountName: 'Otros servicios', debe: 100, haber: 0 },
          { companyId: E, accountCode: '572', accountName: 'Bancos', debe: 0, haber: 100 },
        ],
      },
    },
    include: { lineas: true },
  });
  return { id: a.id, gasto: a.lineas.find((l) => l.accountCode === '629')!.id, banco: a.lineas.find((l) => l.accountCode === '572')!.id };
}
const linea = (id: string) => prisma.journalEntryLine.findUniqueOrThrow({ where: { id } });
const estado = async (id: string) => (await prisma.journalEntry.findUniqueOrThrow({ where: { id } })).estado;

describe('B9-2-04: PATCH de una línea de asiento', () => {
  beforeAll(async () => {
    await prisma.company.create({ data: { id: E, name: `Empresa ${E}`, fsBaseUrl: 'http://localhost', fsApiKeyEnc: 'k', isActive: true } });
    await prisma.legalConfig.create({ data: { companyId: E, denominacion: `Empresa ${E}`, nif: 'B10000008' } });
    await asegurarPlanContableEmpresa(E);
    for (const codigo of ['629', '628', '572']) {
      expect(await prisma.chartOfAccounts.findFirst({ where: { companyId: E, codigo, activo: true } })).not.toBeNull();
    }
    const email = `admin-${SUF}@test.local`;
    await prisma.user.create({ data: { email, passwordHash: await hashPassword(CONTRASENA), memberships: { create: { companyId: E, role: 'admin' } } } });
    tk = (await authService.login({ email, password: CONTRASENA })).token;
  }, 120_000);

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    const usuarios = (await prisma.user.findMany({ where: { email: { endsWith: `-${SUF}@test.local` } }, select: { id: true } })).map((u) => u.id);
    await prisma.auditLog.deleteMany({ where: { OR: [{ userId: { in: usuarios } }, { companyId: E }] } });
    await prisma.journalEntry.deleteMany({ where: { companyId: E } });
  });

  it('sin carrera, el cambio de cuenta de un borrador sigue respondiendo 200', async () => {
    const a = await borrador();
    const r = await patch(a.id, a.gasto, { accountCode: '628' });
    expect(r.status).toBe(200);
    expect(r.body.lineaActualizada).toMatchObject({ id: a.gasto, accountCode: '628' });
    expect((await linea(a.gasto)).accountCode).toBe('628');
  });

  it('(a) si el asiento se aprueba entre la lectura y la escritura del PATCH, la línea no cambia', async () => {
    const a = await borrador();
    const real = prisma.chartOfAccounts.findFirst.bind(prisma.chartOfAccounts) as (args: unknown) => Promise<unknown>;
    let aprobacion: Respuesta | undefined;
    let colada = false;
    jest.spyOn(prisma.chartOfAccounts, 'findFirst').mockImplementation((async (args: unknown) => {
      if (!colada) {
        colada = true;
        // La aprobación, entera, entre la lectura del asiento y la escritura de la línea.
        aprobacion = await aprobar(a.id);
      }
      return real(args);
    }) as never);

    const r = await patch(a.id, a.gasto, { accountCode: '628' });

    expect(colada).toBe(true);
    expect(aprobacion!.status).toBe(200);
    expect(await estado(a.id)).toBe('POSTED');
    // El asiento ya es definitivo: su línea se queda como se aprobó y el PATCH lo dice.
    expect((await linea(a.gasto)).accountCode).toBe('629');
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(r.status).toBeLessThan(500);
  });

  // FALLO REAL, sin corregir: rechazarlo cambia una respuesta que hoy es 200 a 400.
  it.failing('(b) no admite debe y haber en la misma línea de un asiento que no es manual', async () => {
    const a = await borrador();
    const r = await patch(a.id, a.gasto, { debe: 150, haber: 50 });
    expect(r.status).toBe(400);
    expect(await linea(a.gasto)).toMatchObject({ accountCode: '629' });
    expect(Number((await linea(a.gasto)).haber)).toBe(0);
  });

  it.failing('(b) no admite un importe negativo en una línea de un asiento que no es manual', async () => {
    const a = await borrador();
    const r = await patch(a.id, a.gasto, { debe: 0, haber: -100 });
    expect(r.status).toBe(400);
    expect(Number((await linea(a.gasto)).haber)).toBe(0);
  });
});
