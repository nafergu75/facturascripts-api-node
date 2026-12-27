/**
 * B9-2-02-R3, en la conciliación de un movimiento del banco contra una cuenta contable.
 * Conciliar comprobaba la fecha del movimiento FUERA de su transacción y grababa el asiento en
 * firme sin volver a mirarla. Si entre medias otro usuario bloqueaba ese mes o cerraba el
 * ejercicio, el asiento quedaba confirmado en un periodo que ya no admite apuntes: el año
 * cerrado dejaba de estar a cero. Deshacer la conciliación decidía fuera si el mes seguía
 * abierto y dentro dejaba el asiento en REVERSED: lo mismo al revés.
 *
 * El orden se fuerza sin depender del reloj: el bloqueo del mes o el cierre, enteros, se cuelan
 * en una función que la operación llama entre su comprobación y su transacción (al deshacer,
 * justo antes de que la abra). En ese momento
 * la operación no retiene ninguna conexión, así que vale igual con una sola.
 *
 * El movimiento es siempre de marzo del año pasado. Necesita MySQL.
 */
import { describe, it, expect, afterAll, afterEach, jest } from '@jest/globals';
import { randomBytes } from 'crypto';
import { prisma } from '../config/database';
import * as bancos from '../services/bancos.service';
import { asegurarPlanContableEmpresa } from '../services/chart-of-accounts.service';
import { ejecutarCierreEjercicio } from '../services/cierreEjercicio.service';
import { conciliarMovimientoConCuenta, desconciliarMovimientoConCuenta } from '../services/conciliacionConfirmar.service';
import { cambiarBloqueoMes } from '../services/periodos.service';
import { borrarEmpresas } from './b7-c1-limpieza';
import { saldosPorCuenta } from './b7-e1-ayuda';

const SUFIJO = `${Date.now()}${randomBytes(3).toString('hex')}`;
/** El año pasado: siempre se puede cerrar y la prueba no depende del día en que se lance. */
const Y = new Date().getUTCFullYear() - 1;
const U = 'u-b9-2-02-r3-con';
const empresas: string[] = [];

/** Empresa nueva con capital en el banco (enero del año pasado) y un cargo de 90 € de marzo sin conciliar. */
async function empresaConMovimiento() {
  const E = `b9-2-02-r3-con-${empresas.length}-${SUFIJO}`;
  empresas.push(E);
  await prisma.company.create({ data: { id: E, name: 'B9-2-02-R3 Bancos SL', fsBaseUrl: 'http://localhost:8080', fsApiKeyEnc: 'k' } });
  await prisma.companyCierreConfig.create({ data: { companyId: E, exigirCuadreBancos: false, toleranciaCuadre: 0.01 } });
  await prisma.legalConfig.create({ data: { companyId: E, tipoSociedad: 'SL', pais: 'ES', denominacion: 'B9-2-02-R3 Bancos SL', nif: 'B10000008' } });
  await asegurarPlanContableEmpresa(E);
  const bancoId = (await prisma.bankAccount.create({ data: { companyId: E, iban: 'ES0000000000000000000001', bancoNombre: 'Banco de Mentira', subcuentaCodigo: '5720001' } })).id;
  await prisma.journalEntry.create({
    data: {
      companyId: E,
      fecha: new Date(`${Y}-01-02T00:00:00Z`),
      numeroAsiento: `B9202R3C-${SUFIJO}-${empresas.length}`,
      descripcion: 'Capital de prueba',
      origen: 'AJUSTE_MANUAL',
      estado: 'POSTED',
      lineas: {
        create: [
          { accountCode: '5720001', accountName: 'Banco de Mentira', debe: 10000, haber: 0, companyId: E },
          { accountCode: '100', accountName: 'Capital social', debe: 0, haber: 10000, companyId: E },
        ],
      },
    },
  });
  const movId = (await prisma.bankMovement.create({ data: { companyId: E, cuentaBancariaId: bancoId, fecha: `${Y}-03-10`, importe: -90, concepto: 'Comisión de prueba', origen: 'csv' } })).id;
  return { E, movId };
}

/** Cuela `intruso`, entero, cuando conciliar ya ha comprobado la fecha y lee las cuentas del banco, antes de su transacción. */
function colarTrasLaComprobacion(intruso: () => Promise<unknown>) {
  const real = bancos.listarCuentasBancarias;
  const estado = { colado: false, resultado: undefined as unknown };
  jest.spyOn(bancos, 'listarCuentasBancarias').mockImplementation(async (...args) => {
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
const asientosDe = (E: string, movId: string, estados: string[]) => prisma.journalEntry.count({ where: { companyId: E, invoiceId: movId, estado: { in: estados } } });
const mov = (id: string) => prisma.bankMovement.findUniqueOrThrow({ where: { id } });
const error = (p: Promise<unknown>) => p.then(() => null, (e: { statusCode?: number }) => e);
const conciliar = (E: string, movId: string) => conciliarMovimientoConCuenta(E, movId, '629', undefined, U);
const deshacer = (E: string, movId: string, fecha?: string) => desconciliarMovimientoConCuenta(E, movId, U, { fecha, motivo: 'Conciliado por error' });

describe('B9-2-02-R3: conciliar un movimiento contra una cuenta, o deshacerlo, mientras se bloquea el mes o se cierra el ejercicio', () => {
  afterAll(async () => {
    await prisma.auditLog.deleteMany({ where: { companyId: { in: empresas } } });
    await borrarEmpresas(empresas);
  }, 60_000);

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('sin carrera, se concilia como siempre', async () => {
    const { E, movId } = await empresaConMovimiento();
    const r = await conciliarMovimientoConCuenta(E, movId, '629', undefined, U);
    expect(r.movimientoConciliado).toBe(true);
    expect(await asientosDe(E, movId, ['POSTED'])).toBe(1);
    expect(await mov(movId)).toMatchObject({ conciliado: true, referencia: 'subcuenta:629' });
  });

  it('conciliar: si bloquean el mes entre la comprobación y la transacción, no entra en el mes bloqueado', async () => {
    const { E, movId } = await empresaConMovimiento();
    const colada = colarTrasLaComprobacion(() => cambiarBloqueoMes(E, Y, 3, 'bloqueado'));

    const e = await error(conciliarMovimientoConCuenta(E, movId, '629', undefined, U));

    expect(colada.colado).toBe(true);
    expect(await asientosDe(E, movId, ['POSTED'])).toBe(0);
    expect((await mov(movId)).conciliado).toBe(false);
    expect(e?.statusCode).toBe(400);
  });

  it('conciliar: si cierran el ejercicio entre la comprobación y la transacción, el año cerrado sigue a cero', async () => {
    const { E, movId } = await empresaConMovimiento();
    const colada = colarTrasLaComprobacion(() => ejecutarCierreEjercicio(E, Y));

    const e = await error(conciliarMovimientoConCuenta(E, movId, '629', undefined, U));

    expect(colada.resultado).toBeTruthy();
    expect((await prisma.fiscalYear.findFirst({ where: { companyId: E, label: String(Y) } }))?.estado).toBe('CLOSED');
    expect(await asientosDe(E, movId, ['POSTED'])).toBe(0);
    expect((await mov(movId)).conciliado).toBe(false);
    expect(conSaldo(await saldosPorCuenta(E, enY))).toEqual({});
    expect(e?.statusCode).toBe(400);
  });

  it('sin carrera, se deshace como siempre', async () => {
    const { E, movId } = await empresaConMovimiento();
    await conciliar(E, movId);
    const r = await deshacer(E, movId);
    expect(r.contraasiento).toBeNull();
    expect(await asientosDe(E, movId, ['POSTED'])).toBe(0);
    expect(await asientosDe(E, movId, ['REVERSED'])).toBe(1);
    expect((await mov(movId)).conciliado).toBe(false);
  });

  it('deshacer: si bloquean el mes entre la comprobación y la transacción, el asiento del mes bloqueado no cambia; al repetir sale el contraasiento', async () => {
    const { E, movId } = await empresaConMovimiento();
    await conciliar(E, movId);
    const colada = colarAntesDeLaTransaccion(() => cambiarBloqueoMes(E, Y, 3, 'bloqueado'));

    const e = await error(deshacer(E, movId));

    expect(colada.colado).toBe(true);
    expect(await asientosDe(E, movId, ['POSTED'])).toBe(1);
    expect(await asientosDe(E, movId, ['REVERSED'])).toBe(0);
    expect((await mov(movId)).conciliado).toBe(true);
    expect(e?.statusCode).toBe(400);

    // Repetido, ya con el mes bloqueado a la vista: contraasiento en abril y el original sigue en firme.
    const r = await deshacer(E, movId, `${Y}-04-02`);
    expect(r.asientoRevertido).toBeNull();
    expect(r.contraasiento).not.toBeNull();
    expect(await asientosDe(E, movId, ['REVERSED'])).toBe(0);
    expect((await mov(movId)).conciliado).toBe(false);
  });

  it('deshacer: si cierran el ejercicio entre la comprobación y la transacción, el año cerrado sigue a cero', async () => {
    const { E, movId } = await empresaConMovimiento();
    await conciliar(E, movId);
    const colada = colarAntesDeLaTransaccion(() => ejecutarCierreEjercicio(E, Y));

    const e = await error(deshacer(E, movId));

    expect(colada.resultado).toBeTruthy();
    expect(await asientosDe(E, movId, ['REVERSED'])).toBe(0);
    expect((await mov(movId)).conciliado).toBe(true);
    expect(conSaldo(await saldosPorCuenta(E, enY))).toEqual({});
    expect(e?.statusCode).toBe(400);
  });
});
