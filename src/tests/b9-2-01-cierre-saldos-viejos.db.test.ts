/**
 * B9-2-01: el cierre del ejercicio calculaba regularizacion, cierre y apertura ANTES de su
 * transaccion y los grababa tal cual. Si otro usuario contabilizaba un asiento del año entre
 * ese calculo y el bloqueo de los meses (su comprobacion de fecha pasa: el mes sigue abierto),
 * el cierre se grababa con los saldos viejos: las cuentas del año cerrado no quedaban a cero
 * y la apertura del siguiente no coincidia con el diario.
 *
 * El orden se fuerza sin depender del reloj: el cierre bloquea los meses despues de calcular
 * la vista, asi que la primera llamada a cambiarEstadoPeriodo es justo ese hueco. Ahi, con el
 * mes todavia abierto, otro usuario crea y aprueba un asiento manual por sus rutas reales.
 * Todo ocurre fuera de la transaccion del cierre: vale tambien con connection_limit=1.
 *
 * App REAL (token, sesion, empresa de la ruta y authorize). Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterAll, jest } from '@jest/globals';
import { randomBytes } from 'crypto';
import { prisma } from '../config/database';
import { authService } from '../services/auth.service';
import { asegurarPlanContableEmpresa } from '../services/chart-of-accounts.service';
import * as periodos from '../services/periodos.service';
import { hashPassword } from '../utils/password';
import { controlCif } from '../utils/nif';
import { borrarEmpresas } from './b7-c1-limpieza';
import { como, saldosPorCuenta, type Cliente } from './b7-e1-ayuda';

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

let E = '';
let R = '';
const c = {} as Record<'admin' | 'contable', Cliente>;
const usuarios: string[] = [];

type L = [cuenta: string, debe: number, haber: number];
let n = 0;
async function asiento(fecha: string, origen: string, lineas: L[]) {
  n += 1;
  return prisma.journalEntry.create({
    data: {
      companyId: E,
      fecha: new Date(`${fecha}T00:00:00Z`),
      numeroAsiento: `B9201-${SUFIJO}-${n}`,
      descripcion: `${origen} ${fecha}`,
      origen,
      estado: 'POSTED',
      lineas: { create: lineas.map(([accountCode, debe, haber]) => ({ accountCode, accountName: accountCode, debe, haber, companyId: E })) },
    },
  });
}
const en2026 = { fecha: { gte: new Date('2026-01-01T00:00:00Z'), lt: new Date('2027-01-01T00:00:00Z') } };
const desde2027 = { fecha: { gte: new Date('2027-01-01T00:00:00Z') } };
const euros = (m: Map<string, number>) => Object.fromEntries([...m].filter(([, v]) => v !== 0).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, v / 100]));
const delCierre = () => prisma.journalEntry.count({ where: { companyId: E, estado: 'POSTED', origen: { in: ['REGULARIZACION', 'CIERRE', 'APERTURA'] } } });
// D10: con la confirmación de los avisos (año sin terminar, IVA, Impuesto sobre Sociedades); sin ella el cierre da 400.
const cerrar = async () => {
  const avisosConfirmados = (await c.admin.get(`${R}/periodos/cierre?ejercicio=2026`)).body.data.avisosAConfirmar;
  return c.admin.post(`${R}/periodos/cierre?ejercicio=2026`, { confirmoAvisos: true, avisosConfirmados });
};

describeBd('B9-2-01: un asiento que entra mientras se cierra el ejercicio', () => {
  beforeAll(async () => {
    const siete = String(randomBytes(4).readUInt32BE(0) % 10_000_000).padStart(7, '0');
    E = (await prisma.company.create({ data: { name: `B9201 Cierre ${SUFIJO}`, fsBaseUrl: '', fsApiKeyEnc: '', isActive: true }, select: { id: true } })).id;
    R = `/companies/${E}`;
    await prisma.companyCierreConfig.create({ data: { companyId: E, exigirCuadreBancos: false, toleranciaCuadre: 0.01 } });
    await prisma.legalConfig.create({ data: { companyId: E, tipoSociedad: 'SL', pais: 'ES', denominacion: `B9201 Cierre ${SUFIJO} SL`, nif: `B${siete}${controlCif(siete).cifra}` } });
    await asegurarPlanContableEmpresa(E);
    await prisma.fiscalYear.create({ data: { companyId: E, label: '2026', fechaInicio: '2026-01-01', fechaFin: '2026-12-31', estado: 'OPEN' } });
    // Resultado de 2026 antes de la carrera: 1.000 de ventas - 400 de compras = 600.
    await asiento('2026-01-02', 'AJUSTE_MANUAL', [['572', 10000, 0], ['100', 0, 10000]]);
    await asiento('2026-03-10', 'FACTURA_INGRESO', [['430', 1000, 0], ['700', 0, 1000]]);
    await asiento('2026-04-15', 'FACTURA_GASTO', [['600', 400, 0], ['400', 0, 400]]);
    const hash = await hashPassword(CONTRASENA);
    for (const perfil of ['admin', 'contable'] as const) {
      const email = `b9201-${perfil}-${SUFIJO}@test.local`;
      const u = await prisma.user.create({ data: { email, passwordHash: hash, memberships: { create: { companyId: E, role: perfil } } }, select: { id: true } });
      usuarios.push(u.id);
      c[perfil] = como((await authService.login({ email, password: CONTRASENA })).token);
    }
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    if (!E) return;
    await prisma.auditLog.deleteMany({ where: { OR: [{ userId: { in: usuarios } }, { companyId: E }] } });
    await borrarEmpresas([E]);
    await prisma.user.deleteMany({ where: { id: { in: usuarios } } });
  });

  it('o no cierra (409) o cierra con ese asiento dentro: nunca deja saldos del año sin cerrar', async () => {
    const original = periodos.cambiarEstadoPeriodo;
    let colado: { crear: number; aprobar: number } | null = null;
    const espia = jest.spyOn(periodos, 'cambiarEstadoPeriodo').mockImplementation(async (...args) => {
      if (!colado) {
        colado = { crear: 0, aprobar: 0 };
        // Otro usuario, con el mes todavia abierto: 250 de gasto pagado por banco.
        const alta = await c.contable.post(`${R}/accounting/journal-entries`, {
          fecha: '2026-06-15',
          descripcion: 'Gasto que entra mientras se cierra',
          lineas: [
            { cuenta: '600', debe: 250, haber: 0 },
            { cuenta: '572', debe: 0, haber: 250 },
          ],
        });
        colado.crear = alta.status;
        colado.aprobar = (await c.contable.post(`${R}/accounting/journal-entries/${alta.body.journalEntryId}/approve`, {})).status;
      }
      return original(...args);
    });

    const r = await cerrar();
    espia.mockRestore();

    // El asiento del otro usuario entro de verdad y por su camino normal.
    expect(colado).toEqual({ crear: 201, aprobar: 200 });
    expect(euros(await saldosPorCuenta(E, { ...en2026, origen: 'AJUSTE_MANUAL' }))).toMatchObject({ '600': 250 });

    if (r.status === 409) {
      // No se ha cerrado nada: se puede volver a intentar y entonces si recoge el asiento.
      expect(await delCierre()).toBe(0);
      expect((await prisma.fiscalYear.findFirst({ where: { companyId: E, label: '2026' } }))?.estado).toBe('OPEN');
      const otra = await cerrar();
      expect(otra.status).toBe(200);
      expect(otra.body.data.resultadoEjercicio).toBe(350);
    } else {
      expect(r.status).toBe(200);
      expect(r.body.data.resultadoEjercicio).toBe(350);
    }
    // Lo que importa: el año cerrado queda a cero y la apertura es el balance real (banco 9.750, resultado 350).
    expect(euros(await saldosPorCuenta(E, en2026))).toEqual({});
    expect(euros(await saldosPorCuenta(E, desde2027))).toEqual({ '100': -10000, '129': -350, '400': -400, '430': 1000, '572': 9750 });
  });
});
