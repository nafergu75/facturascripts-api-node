/**
 * B9-2-02-R3, en el asiento del Impuesto sobre Sociedades. Apuntarlo comprobaba el 31 de
 * diciembre FUERA de su transacción y grababa el asiento en firme sin volver a mirarlo. Si entre
 * medias otro usuario bloqueaba diciembre o cerraba el ejercicio, el asiento quedaba confirmado
 * en un periodo que ya no admite apuntes: el año cerrado dejaba de estar a cero. Anularlo
 * decidía fuera si el ejercicio y diciembre seguían abiertos y dentro lo dejaba en REVERSED.
 *
 * El orden se fuerza sin depender del reloj: el bloqueo del mes o el cierre, enteros, se cuelan
 * en una función que la operación llama entre su comprobación y su transacción (al anular,
 * justo antes de que la abra). En ese momento
 * la operación no retiene ninguna conexión, así que vale igual con una sola.
 *
 * El ejercicio es siempre el año pasado. Necesita MySQL.
 */
import { describe, it, expect, afterAll, afterEach, jest } from '@jest/globals';
import { randomBytes } from 'crypto';
import { prisma } from '../config/database';
import { asegurarPlanContableEmpresa } from '../services/chart-of-accounts.service';
import { ejecutarCierreEjercicio } from '../services/cierreEjercicio.service';
import { TIPO_IMPUESTO_SOCIEDADES } from '../services/liquidaciones/comun';
import { anularImpuestoSociedades, contabilizarImpuestoSociedades } from '../services/liquidaciones/impuestoSociedades';
import { cambiarBloqueoMes } from '../services/periodos.service';
import * as planCuentas from '../services/puestaEnMarcha/planCuentas';
import { borrarEmpresas } from './b7-c1-limpieza';
import { saldosPorCuenta } from './b7-e1-ayuda';

const SUFIJO = `${Date.now()}${randomBytes(3).toString('hex')}`;
/** El año pasado: siempre se puede cerrar y la prueba no depende del día en que se lance. */
const Y = new Date().getUTCFullYear() - 1;
const U = 'u-b9-2-02-r3-is';
const empresas: string[] = [];

/** Empresa nueva (una SL) con capital y una venta de 1.000 en el año pasado: hay beneficio y, por tanto, impuesto. */
async function empresa() {
  const E = `b9-2-02-r3-is-${empresas.length}-${SUFIJO}`;
  empresas.push(E);
  await prisma.company.create({ data: { id: E, name: 'B9-2-02-R3 Sociedades SL', fsBaseUrl: 'http://localhost:8080', fsApiKeyEnc: 'k' } });
  await prisma.companyCierreConfig.create({ data: { companyId: E, exigirCuadreBancos: false, toleranciaCuadre: 0.01 } });
  await prisma.legalConfig.create({ data: { companyId: E, tipoSociedad: 'SL', pais: 'ES', denominacion: 'B9-2-02-R3 Sociedades SL', nif: 'B10000008' } });
  await asegurarPlanContableEmpresa(E);
  const apuntes: Array<[string, Array<[string, number, number]>]> = [
    ['01-02', [['572', 10000, 0], ['100', 0, 10000]]],
    ['02-10', [['572', 1000, 0], ['700', 0, 1000]]],
  ];
  for (const [i, [dia, lineas]] of apuntes.entries()) {
    await prisma.journalEntry.create({
      data: {
        companyId: E,
        fecha: new Date(`${Y}-${dia}T00:00:00Z`),
        numeroAsiento: `B9202R3S-${SUFIJO}-${empresas.length}-${i}`,
        descripcion: `Apunte de prueba ${dia}`,
        origen: 'AJUSTE_MANUAL',
        estado: 'POSTED',
        lineas: { create: lineas.map(([accountCode, debe, haber]) => ({ accountCode, accountName: accountCode, debe, haber, companyId: E })) },
      },
    });
  }
  return E;
}

/** El asiento del impuesto (a 31 de diciembre), con la cifra de negocios del año anterior que pide el 200. */
const apuntar = (E: string) => contabilizarImpuestoSociedades(E, Y, { opciones: { cifraNegociosAnterior: 100000 }, userId: U });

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

/** Cuela `intruso`, entero, justo antes de que la siguiente operación abra su transacción. */
function colarAntesDeLaTransaccion(intruso: () => Promise<unknown>) {
  const real = prisma.$transaction.bind(prisma) as (...a: unknown[]) => Promise<unknown>;
  const estado = { colado: false, resultado: undefined as unknown };
  jest.spyOn(prisma, '$transaction').mockImplementation((async (...args: unknown[]) => {
    if (!estado.colado) {
      estado.colado = true;
      estado.resultado = await intruso();
    }
    return real(...args);
  }) as never);
  return estado;
}

const enY = { fecha: { gte: new Date(Date.UTC(Y, 0, 1)), lt: new Date(Date.UTC(Y + 1, 0, 1)) } };
const conSaldo = (m: Map<string, number>) => Object.fromEntries([...m].filter(([, v]) => v !== 0));
const impuestos = (E: string, estados: string[]) =>
  prisma.journalEntry.count({ where: { companyId: E, invoiceType: TIPO_IMPUESTO_SOCIEDADES, estado: { in: estados } } });
const error = (p: Promise<unknown>) => p.then(() => null, (e: { statusCode?: number; details?: { motivo?: string } }) => e);
const anular = (E: string) => anularImpuestoSociedades(E, Y, { userId: U });

describe('B9-2-02-R3: apuntar o anular el Impuesto sobre Sociedades mientras se bloquea diciembre o se cierra el ejercicio', () => {
  afterAll(async () => {
    await prisma.auditLog.deleteMany({ where: { companyId: { in: empresas } } });
    await borrarEmpresas(empresas);
  }, 60_000);

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('sin carrera, se apunta como siempre', async () => {
    const E = await empresa();
    const r = await apuntar(E);
    expect(r.fecha).toBe(`${Y}-12-31`);
    expect(r.cuota).toBeGreaterThan(0);
    expect(await impuestos(E, ['POSTED'])).toBe(1);
  });

  it('apuntar: si bloquean diciembre entre la comprobación y la transacción, no entra en el mes bloqueado', async () => {
    const E = await empresa();
    const colada = colarTrasLaComprobacion(() => cambiarBloqueoMes(E, Y, 12, 'bloqueado'));

    const e = await error(apuntar(E));

    expect(colada.colado).toBe(true);
    expect(await impuestos(E, ['POSTED'])).toBe(0);
    expect(e?.statusCode).toBe(400);
  });

  it('apuntar: si cierran el ejercicio entre la comprobación y la transacción, el año cerrado sigue a cero', async () => {
    const E = await empresa();
    const colada = colarTrasLaComprobacion(() => ejecutarCierreEjercicio(E, Y));

    const e = await error(apuntar(E));

    expect(colada.resultado).toBeTruthy();
    expect((await prisma.fiscalYear.findFirst({ where: { companyId: E, label: String(Y) } }))?.estado).toBe('CLOSED');
    expect(await impuestos(E, ['POSTED'])).toBe(0);
    expect(conSaldo(await saldosPorCuenta(E, enY))).toEqual({});
    expect(e?.statusCode).toBe(400);
  });

  it('sin carrera, se anula como siempre', async () => {
    const E = await empresa();
    await apuntar(E);
    const r = await anular(E);
    expect(r.contraasiento).toBeNull();
    expect(await impuestos(E, ['POSTED'])).toBe(0);
    expect(await impuestos(E, ['REVERSED'])).toBe(1);
  });

  it('anular: si bloquean diciembre entre la comprobación y la transacción, el asiento del mes bloqueado no cambia', async () => {
    const E = await empresa();
    await apuntar(E);
    const colada = colarAntesDeLaTransaccion(() => cambiarBloqueoMes(E, Y, 12, 'bloqueado'));

    const e = await error(anular(E));

    expect(colada.colado).toBe(true);
    expect(await impuestos(E, ['POSTED'])).toBe(1);
    expect(await impuestos(E, ['REVERSED'])).toBe(0);
    // El mismo 409 que da cuando diciembre ya estaba bloqueado al empezar.
    expect(e?.statusCode).toBe(409);
    expect(e?.details?.motivo).toBe('periodo_bloqueado');
    expect(await prisma.auditLog.count({ where: { companyId: E, action: 'ANULAR_ASIENTO_IMPUESTO_SOCIEDADES' } })).toBe(0);
  });

  it('anular: si cierran el ejercicio entre la comprobación y la transacción, el año cerrado sigue a cero', async () => {
    const E = await empresa();
    await apuntar(E);
    const colada = colarAntesDeLaTransaccion(() => ejecutarCierreEjercicio(E, Y));

    const e = await error(anular(E));

    expect(colada.resultado).toBeTruthy();
    expect(await impuestos(E, ['REVERSED'])).toBe(0);
    expect(conSaldo(await saldosPorCuenta(E, enY))).toEqual({});
    expect(e?.statusCode).toBe(409);
    expect(e?.details?.motivo).toBe('ejercicio_cerrado');
  });
});
