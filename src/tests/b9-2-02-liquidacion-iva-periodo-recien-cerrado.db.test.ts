/**
 * B9-2-02 y B9-2-01-R1, en la liquidación del IVA. Apuntarla comprobaba la fecha FUERA de su
 * transacción y grababa el asiento en firme sin volver a mirarla; anularla decidía fuera si el
 * mes seguía abierto y dentro dejaba el asiento en REVERSED. Si entre medias otro usuario
 * bloqueaba el mes o cerraba el ejercicio, la liquidación (o su anulación) cambiaba los saldos
 * de un periodo que ya no admite apuntes: el año cerrado dejaba de estar a cero.
 *
 * El orden se fuerza sin depender del reloj: el bloqueo del mes o el cierre, enteros, se cuelan
 * justo antes de que la operación abra su transacción. Vale igual con una sola conexión. El
 * ejercicio es siempre el año pasado.
 *
 * Necesita MySQL.
 */
import { describe, it, expect, afterAll, afterEach, jest } from '@jest/globals';
import { randomBytes } from 'crypto';
import { prisma } from '../config/database';
import { asegurarPlanContableEmpresa } from '../services/chart-of-accounts.service';
import { ejecutarCierreEjercicio } from '../services/cierreEjercicio.service';
import { anularLiquidacionIva, liquidarIva } from '../services/liquidaciones/liquidacionIva';
import { cambiarBloqueoMes } from '../services/periodos.service';
import { borrarEmpresas } from './b7-c1-limpieza';
import { saldosPorCuenta } from './b7-e1-ayuda';

const SUFIJO = `${Date.now()}${randomBytes(3).toString('hex')}`;
/** El año pasado: siempre se puede cerrar y la prueba no depende del día en que se lance. */
const Y = new Date().getUTCFullYear() - 1;
const U = 'u-b9-2-02-iva';
const empresas: string[] = [];

/** Empresa nueva con capital, una venta de febrero del año pasado (210 de IVA en la 477) y el 303 del 1T presentado. */
async function empresa() {
  const E = `b9-2-02-iva-${empresas.length}-${SUFIJO}`;
  empresas.push(E);
  await prisma.company.create({ data: { id: E, name: 'B9-2-02 IVA SL', fsBaseUrl: 'http://localhost:8080', fsApiKeyEnc: 'k' } });
  await prisma.companyCierreConfig.create({ data: { companyId: E, exigirCuadreBancos: false, toleranciaCuadre: 0.01 } });
  await prisma.legalConfig.create({ data: { companyId: E, tipoSociedad: 'SL', pais: 'ES', denominacion: 'B9-2-02 IVA SL', nif: 'B10000008' } });
  await asegurarPlanContableEmpresa(E);
  const apuntes: Array<[string, string, Array<[string, number, number]>]> = [
    ['01-02', 'AJUSTE_MANUAL', [['572', 10000, 0], ['100', 0, 10000]]],
    ['02-10', 'AJUSTE_MANUAL', [['572', 1210, 0], ['700', 0, 1000], ['477', 0, 210]]],
  ];
  for (const [i, [dia, origen, lineas]] of apuntes.entries()) {
    await prisma.journalEntry.create({
      data: {
        companyId: E,
        fecha: new Date(`${Y}-${dia}T00:00:00Z`),
        numeroAsiento: `B9202I-${SUFIJO}-${i}`,
        descripcion: `Apunte de prueba ${dia}`,
        origen,
        estado: 'POSTED',
        lineas: { create: lineas.map(([accountCode, debe, haber]) => ({ accountCode, accountName: accountCode, debe, haber, companyId: E })) },
      },
    });
  }
  await prisma.modeloImpuesto.create({ data: { companyId: E, codigo: '303', ejercicio: Y, periodo: '1T', estado: 'presentado' } });
  return E;
}
/** La liquidación del 1T (fecha: 31 de marzo), con lo que da la contabilidad. */
const liquidar = (E: string) => liquidarIva(E, Y, '1T', { userId: U, aceptarDiferencias: true });
const anular = (E: string) => anularLiquidacionIva(E, Y, '1T', { userId: U, motivo: 'Liquidada por error' });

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
const liquidaciones = (E: string, estados: string[]) =>
  prisma.journalEntry.count({ where: { companyId: E, descripcion: { contains: 'IVA' }, estado: { in: estados }, lineas: { some: { accountCode: { startsWith: '4750' } } } } });
const error = (p: Promise<unknown>) => p.then(() => null, (e: { statusCode?: number }) => e);

describe('B9-2-02: liquidar el IVA o anular la liquidación mientras se bloquea el mes o se cierra el ejercicio', () => {
  afterAll(async () => {
    await prisma.auditLog.deleteMany({ where: { companyId: { in: empresas } } });
    await borrarEmpresas(empresas);
  }, 60_000);

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('sin carrera, se liquida y se anula como siempre', async () => {
    const E = await empresa();
    const r = await liquidar(E);
    expect(r.fecha).toBe(`${Y}-03-31`);
    expect(await liquidaciones(E, ['POSTED'])).toBe(1);
    const a = await anular(E);
    expect(a.contraasiento).toBeNull();
    expect(await liquidaciones(E, ['POSTED'])).toBe(0);
  });

  it('liquidar: si bloquean el mes entre la comprobación y la transacción, no entra en el mes bloqueado', async () => {
    const E = await empresa();
    const colada = colarAntesDeLaTransaccion(() => cambiarBloqueoMes(E, Y, 3, 'bloqueado'));

    const e = await error(liquidar(E));

    expect(colada.colado).toBe(true);
    expect(await liquidaciones(E, ['POSTED'])).toBe(0);
    expect(e?.statusCode).toBe(400);
  });

  it('liquidar: si cierran el ejercicio entre la comprobación y la transacción, el año cerrado sigue a cero', async () => {
    const E = await empresa();
    const colada = colarAntesDeLaTransaccion(() => ejecutarCierreEjercicio(E, Y));

    const e = await error(liquidar(E));

    expect(colada.resultado).toBeTruthy();
    expect((await prisma.fiscalYear.findFirst({ where: { companyId: E, label: String(Y) } }))?.estado).toBe('CLOSED');
    expect(await liquidaciones(E, ['POSTED'])).toBe(0);
    expect(conSaldo(await saldosPorCuenta(E, enY))).toEqual({});
    expect(e?.statusCode).toBe(400);
  });

  it('anular: si bloquean el mes entre la comprobación y la transacción, la liquidación del mes bloqueado no cambia', async () => {
    const E = await empresa();
    await liquidar(E);
    const colada = colarAntesDeLaTransaccion(() => cambiarBloqueoMes(E, Y, 3, 'bloqueado'));

    const e = await error(anular(E));

    expect(colada.colado).toBe(true);
    expect(await liquidaciones(E, ['POSTED'])).toBe(1);
    expect(await liquidaciones(E, ['REVERSED'])).toBe(0);
    expect(e?.statusCode).toBe(400);
  });

  it('anular: si cierran el ejercicio entre la comprobación y la transacción, el año cerrado sigue a cero', async () => {
    const E = await empresa();
    await liquidar(E);
    const colada = colarAntesDeLaTransaccion(() => ejecutarCierreEjercicio(E, Y));

    const e = await error(anular(E));

    expect(colada.resultado).toBeTruthy();
    expect(await liquidaciones(E, ['REVERSED'])).toBe(0);
    expect(conSaldo(await saldosPorCuenta(E, enY))).toEqual({});
    expect(e?.statusCode).toBe(400);
  });
});
