/**
 * B9-2-02 y B9-2-01-R1, en los asientos manuales. Aprobar un borrador comprobaba la fecha FUERA
 * de la transacción que lo pasa a definitivo; anular uno contabilizado decidía fuera si el mes
 * seguía abierto y dentro lo dejaba en REVERSED. Si entre medias otro usuario bloqueaba el mes
 * o cerraba el ejercicio, el asiento se aprobaba en un mes ya bloqueado, o se anulaba uno de un
 * año recién cerrado (que dejaba de estar a cero).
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
import { AccountingEngineController } from '../controllers/accounting-engine.controller';
import { anularAsientoManual, crearAsientoManual } from '../services/asientosManuales.service';
import { asegurarPlanContableEmpresa } from '../services/chart-of-accounts.service';
import { ejecutarCierreEjercicio } from '../services/cierreEjercicio.service';
import { cambiarBloqueoMes } from '../services/periodos.service';
import { borrarEmpresas } from './b7-c1-limpieza';
import { saldosPorCuenta } from './b7-e1-ayuda';

const SUFIJO = `${Date.now()}${randomBytes(3).toString('hex')}`;
/** El año pasado: siempre se puede cerrar y la prueba no depende del día en que se lance. */
const Y = new Date().getUTCFullYear() - 1;
const U = 'u-b9-2-02-manual';
const motor = new AccountingEngineController();
const empresas: string[] = [];

/** Empresa nueva con 10.000 de capital en el banco y 500 de ventas en enero del año pasado. */
async function empresa() {
  const E = `b9-2-02-manual-${empresas.length}-${SUFIJO}`;
  empresas.push(E);
  await prisma.company.create({ data: { id: E, name: 'B9-2-02 Manuales SL', fsBaseUrl: 'http://localhost:8080', fsApiKeyEnc: 'k' } });
  await prisma.companyCierreConfig.create({ data: { companyId: E, exigirCuadreBancos: false, toleranciaCuadre: 0.01 } });
  await prisma.legalConfig.create({ data: { companyId: E, tipoSociedad: 'SL', pais: 'ES', denominacion: 'B9-2-02 Manuales SL', nif: 'B10000008' } });
  await asegurarPlanContableEmpresa(E);
  const apuntes: Array<[string, string, Array<[string, number, number]>]> = [
    ['01-02', 'AJUSTE_MANUAL', [['572', 10000, 0], ['100', 0, 10000]]],
    ['01-20', 'FACTURA_INGRESO', [['572', 500, 0], ['700', 0, 500]]],
  ];
  for (const [i, [dia, origen, lineas]] of apuntes.entries()) {
    await prisma.journalEntry.create({
      data: {
        companyId: E,
        fecha: new Date(`${Y}-${dia}T00:00:00Z`),
        numeroAsiento: `B9202M-${SUFIJO}-${i}`,
        descripcion: `${origen} ${dia}`,
        origen,
        estado: 'POSTED',
        lineas: { create: lineas.map(([accountCode, debe, haber]) => ({ accountCode, accountName: accountCode, debe, haber, companyId: E })) },
      },
    });
  }
  return E;
}

/** Borrador manual de marzo del año pasado: 300 de gasto pagado por banco. */
const borrador = (E: string) =>
  crearAsientoManual(
    E,
    {
      fecha: `${Y}-03-15`,
      descripcion: 'Gasto apuntado a mano',
      lineas: [
        { cuenta: '629', debe: 300, haber: 0 },
        { cuenta: '572', debe: 0, haber: 300 },
      ],
    },
    U,
  );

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
const estadoDe = async (id: string) => (await prisma.journalEntry.findUniqueOrThrow({ where: { id } })).estado;
const error = (p: Promise<unknown>) => p.then(() => null, (e: { statusCode?: number }) => e);

describe('B9-2-02: aprobar o anular un asiento manual mientras se bloquea el mes o se cierra el ejercicio', () => {
  afterAll(async () => {
    await prisma.auditLog.deleteMany({ where: { companyId: { in: empresas } } });
    await borrarEmpresas(empresas);
  }, 60_000);

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('sin carrera, se aprueba y se anula como siempre', async () => {
    const E = await empresa();
    const a = await borrador(E);
    expect((await motor.aprobarAsiento(E, a.journalEntryId, U)).estado).toBe('POSTED');
    const r = await anularAsientoManual(E, a.journalEntryId, { motivo: 'Apuntado por error' }, U);
    expect(r.contraasiento).toBeNull();
    expect(await estadoDe(a.journalEntryId)).toBe('REVERSED');
  });

  it('aprobar: si bloquean el mes entre la comprobación y la transacción, el borrador no pasa a definitivo', async () => {
    const E = await empresa();
    const a = await borrador(E);
    const colada = colarAntesDeLaTransaccion(() => cambiarBloqueoMes(E, Y, 3, 'bloqueado'));

    const e = await error(motor.aprobarAsiento(E, a.journalEntryId, U));

    expect(colada.colado).toBe(true);
    expect(await estadoDe(a.journalEntryId)).not.toBe('POSTED');
    expect(e?.statusCode).toBe(400);
  });

  it('anular: si bloquean el mes entre la comprobación y la transacción, el asiento del mes bloqueado no cambia', async () => {
    const E = await empresa();
    const a = await borrador(E);
    await motor.aprobarAsiento(E, a.journalEntryId, U);
    const colada = colarAntesDeLaTransaccion(() => cambiarBloqueoMes(E, Y, 3, 'bloqueado'));

    const e = await error(anularAsientoManual(E, a.journalEntryId, { motivo: 'Apuntado por error' }, U));

    expect(colada.colado).toBe(true);
    expect(await estadoDe(a.journalEntryId)).toBe('POSTED');
    expect(e?.statusCode).toBe(400);
  });

  it('anular: si cierran el ejercicio entre la comprobación y la transacción, el año cerrado sigue a cero', async () => {
    const E = await empresa();
    const a = await borrador(E);
    await motor.aprobarAsiento(E, a.journalEntryId, U);
    const colada = colarAntesDeLaTransaccion(() => ejecutarCierreEjercicio(E, Y));

    const e = await error(anularAsientoManual(E, a.journalEntryId, { motivo: 'Apuntado por error' }, U));

    expect(colada.resultado).toBeTruthy();
    expect((await prisma.fiscalYear.findFirst({ where: { companyId: E, label: String(Y) } }))?.estado).toBe('CLOSED');
    expect(await estadoDe(a.journalEntryId)).toBe('POSTED');
    expect(conSaldo(await saldosPorCuenta(E, enY))).toEqual({});
    expect(e?.statusCode).toBe(400);
  });
});
