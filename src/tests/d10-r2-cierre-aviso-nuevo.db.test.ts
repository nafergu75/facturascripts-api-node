/**
 * D10 (G5-R2): la confirmación del cierre vale solo para los avisos que se vieron. Si entre abrir
 * la pantalla y pulsar sale otro (aquí, un asiento con IVA en la 477), no se cierra: 400 con la
 * lista actual, y el rastro no dice que se confirmó un aviso que no se enseñó.
 *
 * Antes la confirmación viajaba como un simple `true`: el servidor cerraba igualmente y anotaba
 * como confirmados todos los avisos del momento, también el que no había salido en pantalla.
 *
 * App REAL y una empresa propia que se borra al acabar. Necesita MySQL. El ejercicio es 2025, ya
 * terminado: el aviso del año sin terminar no sale. Los casos van en orden.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { randomBytes } from 'crypto';
import { prisma } from '../config/database';
import { authService } from '../services/auth.service';
import { hashPassword } from '../utils/password';
import { controlCif } from '../utils/nif';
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
const IMPUESTO = /^No está apuntado el Impuesto sobre Sociedades de 2025/;
const IVA = /^La 472 o la 477 tienen saldo/;

let E = '';
let R = '';
let admin = '';
let c: Cliente;

let n = 0;
async function asiento(fecha: string, lineas: Array<[cuenta: string, debe: number, haber: number]>) {
  n += 1;
  await prisma.journalEntry.create({
    data: {
      companyId: E,
      fecha: new Date(`${fecha}T00:00:00Z`),
      numeroAsiento: `D10R2-${SUFIJO}-${n}`,
      descripcion: `Asiento ${n}`,
      origen: 'AJUSTE_MANUAL',
      estado: 'POSTED',
      lineas: { create: lineas.map(([accountCode, debe, haber]) => ({ accountCode, accountName: accountCode, debe, haber, companyId: E })) },
    },
  });
}
const aConfirmar = async (): Promise<string[]> => (await c.get(`${R}/periodos/cierre?ejercicio=2025`)).body.data.avisosAConfirmar;
const cerrar = (cuerpo: object) => c.post(`${R}/periodos/cierre?ejercicio=2025`, cuerpo);
const delCierre = () => prisma.journalEntry.count({ where: { companyId: E, origen: { in: ['REGULARIZACION', 'CIERRE', 'APERTURA'] } } });
const rastro = (accion: string) => prisma.auditLog.findMany({ where: { companyId: E, action: accion } });

describeBd('D10 (G5-R2): se confirman los avisos que se vieron, no los que haya al cerrar', () => {
  let vistos: string[] = [];

  /** Rechazado con la lista actual y sin dejar nada tocado. */
  async function sinCerrar(cuerpo: object) {
    const actuales = await aConfirmar();
    const r = await cerrar(cuerpo);
    expect(r.status).toBe(400);
    expect(r.body.details).toEqual({ codigo: 'CIERRE_AVISOS_SIN_CONFIRMAR', campo: 'confirmoAvisos', avisos: actuales });
    expect(await delCierre()).toBe(0);
    expect(await prisma.periodo.count({ where: { companyId: E, ejercicio: 2025, estado: { not: 'abierto' } } })).toBe(0);
    expect(await rastro('CIERRE_EJERCICIO')).toHaveLength(0);
  }

  beforeAll(async () => {
    const siete = String(randomBytes(4).readUInt32BE(0) % 10_000_000).padStart(7, '0');
    E = (await prisma.company.create({ data: { name: `D10R2 ${SUFIJO}`, fsBaseUrl: '', fsApiKeyEnc: '', isActive: true }, select: { id: true } })).id;
    R = `/companies/${E}`;
    await prisma.companyCierreConfig.create({ data: { companyId: E, exigirCuadreBancos: false, toleranciaCuadre: 0.01 } });
    await prisma.legalConfig.create({ data: { companyId: E, tipoSociedad: 'SL', pais: 'ES', denominacion: `D10R2 ${SUFIJO} SL`, nif: `B${siete}${controlCif(siete).cifra}` } });
    await prisma.fiscalYear.create({ data: { companyId: E, label: '2025', fechaInicio: '2025-01-01', fechaFin: '2025-12-31', estado: 'OPEN' } });
    const email = `d10r2-${SUFIJO}@test.local`;
    admin = (await prisma.user.create({ data: { email, passwordHash: await hashPassword(CONTRASENA), memberships: { create: { companyId: E, role: 'admin' } } }, select: { id: true } })).id;
    c = como((await authService.login({ email, password: CONTRASENA })).token);

    await asiento('2025-03-10', [['572', 1000, 0], ['700', 0, 1000]]);
    vistos = await aConfirmar();
    // Lo que entra después de haber abierto la pantalla.
    await asiento('2025-04-15', [['572', 21, 0], ['477', 0, 21]]);
  }, 120_000);

  afterAll(async () => {
    if (!E) return;
    await prisma.auditLog.deleteMany({ where: { OR: [{ userId: admin }, { companyId: E }] } });
    await borrarEmpresas([E]);
    await prisma.user.deleteMany({ where: { id: admin } });
  }, 120_000);

  it('partida: en pantalla había un aviso (el impuesto) y ahora hay otro más (el IVA)', async () => {
    expect(vistos).toEqual([expect.stringMatching(IMPUESTO)]);
    expect(await aConfirmar()).toEqual([expect.stringMatching(IMPUESTO), expect.stringMatching(IVA)]);
  }, 60_000);

  it('confirmando solo el que se vio no se cierra: 400 con la lista nueva', async () => {
    await sinCerrar({ confirmoAvisos: true, avisosConfirmados: vistos });
  }, 120_000);

  it.each([
    ['sin decir cuáles', { confirmoAvisos: true }],
    ['con una lista que no es una lista', { confirmoAvisos: true, avisosConfirmados: 'todos' }],
  ])('un «confirmo» %s no vale', async (_caso, cuerpo) => {
    await sinCerrar(cuerpo);
  }, 120_000);

  it('la lista de avisos sin el «confirmo» expreso no vale', async () => {
    await sinCerrar({ avisosConfirmados: await aConfirmar() });
  }, 120_000);

  it('confirmando los dos se cierra, y el rastro lleva solo los que seguían en pie', async () => {
    const actuales = await aConfirmar();
    const r = await cerrar({ confirmoAvisos: true, avisosConfirmados: [...actuales, 'Un aviso ya resuelto'] });
    expect(r.status).toBe(200);
    const filas = await rastro('CIERRE_EJERCICIO');
    expect(filas).toHaveLength(1);
    expect(filas[0].meta).toMatchObject({ confirmoAvisos: true, avisosConfirmados: actuales });
  }, 120_000);
});
