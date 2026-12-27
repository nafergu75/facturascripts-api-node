/**
 * B9-2-02-R3, en la aplicación del resultado. Apuntarla comprobaba la fecha del acuerdo FUERA
 * de su transacción y grababa el asiento en firme sin volver a mirarla. Si entre medias otro
 * usuario bloqueaba ese mes o cerraba ese ejercicio, el asiento quedaba confirmado en un
 * periodo que ya no admite apuntes: el año cerrado dejaba de estar a cero.
 *
 * El orden se fuerza sin depender del reloj: el bloqueo del mes o el cierre, enteros, se cuelan
 * en una función que la operación llama entre su comprobación y su transacción. En ese momento
 * la operación no retiene ninguna conexión, así que vale igual con una sola.
 *
 * N es siempre hace dos años (el ejercicio cerrado cuyo resultado se aplica) y el acuerdo, de
 * junio del año pasado. Necesita MySQL.
 */
import { describe, it, expect, afterAll, afterEach, jest } from '@jest/globals';
import { randomBytes } from 'crypto';
import { prisma } from '../config/database';
import { asegurarPlanContableEmpresa } from '../services/chart-of-accounts.service';
import { ejecutarCierreEjercicio } from '../services/cierreEjercicio.service';
import { aplicarResultado, previsualizarAplicacionResultado } from '../services/liquidaciones/aplicacionResultado';
import { TIPO_APLICACION_RESULTADO } from '../services/liquidaciones/comun';
import { cambiarBloqueoMes } from '../services/periodos.service';
import * as planCuentas from '../services/puestaEnMarcha/planCuentas';
import { borrarEmpresas } from './b7-c1-limpieza';
import { saldosPorCuenta } from './b7-e1-ayuda';

const SUFIJO = `${Date.now()}${randomBytes(3).toString('hex')}`;
/** El ejercicio cuyo resultado se aplica: hace dos años, ya cerrado. El acuerdo va en N + 1. */
const N = new Date().getUTCFullYear() - 2;
const FECHA = `${N + 1}-06-30`;
const U = 'u-b9-2-02-r3-res';
const empresas: string[] = [];

/** Empresa nueva con capital y una venta en N, y N cerrado: 1.000 de beneficio en la 129 de N + 1. */
async function empresaConNCerrado() {
  const E = `b9-2-02-r3-res-${empresas.length}-${SUFIJO}`;
  empresas.push(E);
  await prisma.company.create({ data: { id: E, name: 'B9-2-02-R3 Resultado SL', fsBaseUrl: 'http://localhost:8080', fsApiKeyEnc: 'k' } });
  await prisma.companyCierreConfig.create({ data: { companyId: E, exigirCuadreBancos: false, toleranciaCuadre: 0.01 } });
  await prisma.legalConfig.create({ data: { companyId: E, tipoSociedad: 'SL', pais: 'ES', denominacion: 'B9-2-02-R3 Resultado SL', nif: 'B10000008' } });
  await asegurarPlanContableEmpresa(E);
  const apuntes: Array<[string, Array<[string, number, number]>]> = [
    ['01-02', [['572', 10000, 0], ['100', 0, 10000]]],
    ['02-10', [['572', 1000, 0], ['700', 0, 1000]]],
  ];
  for (const [i, [dia, lineas]] of apuntes.entries()) {
    await prisma.journalEntry.create({
      data: {
        companyId: E,
        fecha: new Date(`${N}-${dia}T00:00:00Z`),
        numeroAsiento: `B9202R3R-${SUFIJO}-${empresas.length}-${i}`,
        descripcion: `Apunte de prueba ${dia}`,
        origen: 'AJUSTE_MANUAL',
        estado: 'POSTED',
        lineas: { create: lineas.map(([accountCode, debe, haber]) => ({ accountCode, accountName: accountCode, debe, haber, companyId: E })) },
      },
    });
  }
  await ejecutarCierreEjercicio(E, N);
  return E;
}

/** Aplica todo el beneficio a reservas voluntarias, con el aviso de la reserva legal confirmado. */
async function aplicar(E: string) {
  const { resultado } = await previsualizarAplicacionResultado(E, N);
  return aplicarResultado(E, N, { fecha: FECHA, destino: { reservasVoluntarias: resultado }, userId: U, confirmar: true });
}

/** Cuela `intruso`, entero, cuando la operación ya ha comprobado la fecha y prepara el plan, antes de su transacción. */
function colarTrasLaComprobacion(intruso: () => Promise<unknown>) {
  const real = planCuentas.prepararPlanEmpresa;
  const estado = { colado: false, resultado: undefined as unknown };
  jest.spyOn(planCuentas, 'prepararPlanEmpresa').mockImplementation(async (...args) => {
    if (!estado.colado) {
      estado.colado = true;
      estado.resultado = await intruso();
    }
    return real(...args);
  });
  return estado;
}

const enN1 = { fecha: { gte: new Date(Date.UTC(N + 1, 0, 1)), lt: new Date(Date.UTC(N + 2, 0, 1)) } };
const conSaldo = (m: Map<string, number>) => Object.fromEntries([...m].filter(([, v]) => v !== 0));
const aplicaciones = (E: string, estados: string[]) =>
  prisma.journalEntry.count({ where: { companyId: E, invoiceType: TIPO_APLICACION_RESULTADO, estado: { in: estados } } });
const error = (p: Promise<unknown>) => p.then(() => null, (e: { statusCode?: number }) => e);

describe('B9-2-02-R3: aplicar el resultado mientras se bloquea el mes o se cierra el ejercicio', () => {
  afterAll(async () => {
    await prisma.auditLog.deleteMany({ where: { companyId: { in: empresas } } });
    await borrarEmpresas(empresas);
  }, 60_000);

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('sin carrera, se aplica como siempre', async () => {
    const E = await empresaConNCerrado();
    const r = await aplicar(E);
    expect(r.fecha).toBe(FECHA);
    expect(r.resultado).toBe(1000);
    expect(await aplicaciones(E, ['POSTED'])).toBe(1);
  });

  it('aplicar: si bloquean el mes entre la comprobación y la transacción, no entra en el mes bloqueado', async () => {
    const E = await empresaConNCerrado();
    const colada = colarTrasLaComprobacion(() => cambiarBloqueoMes(E, N + 1, 6, 'bloqueado'));

    const e = await error(aplicar(E));

    expect(colada.colado).toBe(true);
    expect(await aplicaciones(E, ['POSTED'])).toBe(0);
    expect(e?.statusCode).toBe(400);
  });

  it('aplicar: si cierran el ejercicio entre la comprobación y la transacción, el año cerrado sigue a cero', async () => {
    const E = await empresaConNCerrado();
    const colada = colarTrasLaComprobacion(() => ejecutarCierreEjercicio(E, N + 1));

    const e = await error(aplicar(E));

    expect(colada.resultado).toBeTruthy();
    expect((await prisma.fiscalYear.findFirst({ where: { companyId: E, label: String(N + 1) } }))?.estado).toBe('CLOSED');
    expect(await aplicaciones(E, ['POSTED'])).toBe(0);
    expect(conSaldo(await saldosPorCuenta(E, enN1))).toEqual({});
    expect(e?.statusCode).toBe(400);
  });
});
