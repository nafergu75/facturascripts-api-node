/**
 * B9-2-02-R2. Las cuatro pruebas b9-2-02-*-periodo-recien-cerrado cuelan el bloqueo del mes o
 * el cierre ENTEROS y confirmados antes de que la operación abra su transacción: prueban que
 * dentro se vuelve a mirar la fecha, pero no que se BLOQUEE la fila. Con una lectura normal en
 * vez del FOR UPDATE seguirían en verde.
 *
 * Aquí hay dos conexiones de verdad. Otra «persona» (un segundo cliente, con su propia
 * conexión) abre una transacción, bloquea la fila del mes o la del ejercicio y NO confirma. Se
 * lanza el cobro: tiene que quedarse esperando esa fila. Entonces la otra persona bloquea el
 * mes (o cierra el ejercicio) y confirma: el cobro tiene que ver ese cambio y acabar en 400
 * sin grabar nada. Sin el FOR UPDATE el cobro no espera, lee el mes todavía abierto y se graba
 * en un mes que queda bloqueado.
 *
 * Con connection_limit=1 (como en producción) el cliente compartido solo tiene una conexión y
 * la ocupa la transacción del cobro mientras espera: por eso el candado va en un cliente aparte
 * y mientras dura no se consulta nada con el compartido (lo que hay que mirar se mira con la
 * transacción del candado). Así la prueba vale igual con una conexión que con varias.
 *
 * El año es siempre el pasado. Necesita MySQL.
 */
import { describe, it, expect, afterAll } from '@jest/globals';
import { randomBytes } from 'crypto';
import { crearClienteBD, prisma } from '../config/database';
import { AccountingEngineController } from '../controllers/accounting-engine.controller';
import { asegurarPlanContableEmpresa } from '../services/chart-of-accounts.service';
import { registrarCobroFactura } from '../services/cobrosPagos.service';
import { borrarEmpresas } from './b7-c1-limpieza';

const SUFIJO = `${Date.now()}${randomBytes(3).toString('hex')}`;
const Y = new Date().getUTCFullYear() - 1;
const motor = new AccountingEngineController();
const empresas: string[] = [];
/** La otra persona: un cliente con su propia conexión. */
const otro = crearClienteBD();
type TxOtro = Parameters<Parameters<typeof otro.$transaction>[0]>[0];

/** Empresa nueva con una venta de 1.210 de marzo del año pasado, contabilizada, y un banco. */
async function empresaConVenta() {
  const E = `b9-2-02-r2-${empresas.length}-${SUFIJO}`;
  empresas.push(E);
  await prisma.company.create({ data: { id: E, name: 'B9-2-02-R2 SL', fsBaseUrl: 'http://localhost:8080', fsApiKeyEnc: 'k' } });
  await prisma.legalConfig.create({ data: { companyId: E, tipoSociedad: 'SL', pais: 'ES', denominacion: 'B9-2-02-R2 SL', nif: 'B10000008' } });
  await asegurarPlanContableEmpresa(E);
  const customerId = (await prisma.customer.create({ data: { companyId: E, nombreFiscal: 'Cliente de Mentira SL', nifCif: 'B20000006' } })).id;
  const bancoId = (await prisma.bankAccount.create({ data: { companyId: E, iban: 'ES0000000000000000000001', bancoNombre: 'Banco de Mentira', subcuentaCodigo: '5720001' } })).id;
  const f = await prisma.incomeInvoice.create({
    data: {
      companyId: E,
      customerId,
      serie: 'ING',
      numero: 1,
      numeroCompleto: `ING-1-${SUFIJO}`,
      fechaEmision: `${Y}-03-01`,
      fechaVencimiento: '2099-12-31',
      baseTotal: 1000,
      ivaTotal: 210,
      retencionTotal: 0,
      totalFactura: 1210,
    },
  });
  // Contabilizarla deja creada la fila del mes de marzo, que es la que se va a bloquear.
  expect((await motor.contabilizarFacturaIngreso(E, f.id)).estado).toBe('POSTED');
  return { E, cobrar: () => registrarCobroFactura(E, 'INGRESO', f.id, { fecha: `${Y}-03-10`, cuentaBancariaId: bancoId }) };
}

/**
 * Espera a que la operación lanzada esté parada en un bloqueo de esa tabla (o a que haya
 * terminado, que es lo que pasa si no bloquea). Se mira con la transacción del candado. Sin
 * permiso para ver las transacciones de la base, se espera el tiempo entero.
 */
async function esperarParada(tx: TxOtro, tabla: 'Periodo' | 'FiscalYear', terminada: () => boolean): Promise<void> {
  const patron = `%FROM ${tabla} WHERE%FOR UPDATE%`;
  for (let i = 0; i < 40 && !terminada(); i++) {
    await new Promise((r) => setTimeout(r, 150));
    try {
      const [fila] = await tx.$queryRaw<Array<{ c: bigint | number }>>`
        SELECT COUNT(*) AS c FROM information_schema.innodb_trx WHERE trx_state = 'LOCK WAIT' AND trx_query LIKE ${patron}`;
      if (Number(fila.c) >= 1) return;
    } catch {
      // Sin permiso: se espera el tiempo entero.
    }
  }
}

/**
 * La otra persona bloquea una fila (`bloquear`) y no confirma; se lanza `operacion`; cuando
 * está parada (o ha terminado), la otra persona hace `cambiar` y confirma. Devuelve si la
 * operación seguía pendiente justo antes del cambio y cómo acabó.
 */
async function mientrasOtroTieneLaFila(
  tabla: 'Periodo' | 'FiscalYear',
  bloquear: (tx: TxOtro) => Promise<unknown[]>,
  cambiar: (tx: TxOtro) => Promise<unknown>,
  operacion: () => Promise<unknown>,
) {
  let avisar: () => void = () => undefined;
  let marcarLanzada: () => void = () => undefined;
  const bloqueada = new Promise<void>((r) => (avisar = r));
  const lanzada = new Promise<void>((r) => (marcarLanzada = r));
  let terminada = false;
  let seguiaPendiente = false;
  const candado = otro.$transaction(
    async (tx) => {
      expect(await bloquear(tx)).toHaveLength(1);
      avisar();
      await lanzada;
      await esperarParada(tx, tabla, () => terminada);
      seguiaPendiente = !terminada;
      await cambiar(tx);
    },
    { timeout: 30_000, maxWait: 15_000 },
  );
  await Promise.race([bloqueada, candado]);
  // La operación se lanza fuera de la transacción del candado: es otra petición.
  const enVuelo = operacion()
    .then(
      () => null,
      (e: { statusCode?: number; message?: string }) => e,
    )
    .finally(() => {
      terminada = true;
    });
  marcarLanzada();
  await candado;
  return { seguiaPendiente, error: await enVuelo };
}

const cobrosActivos = (E: string) => prisma.invoicePayment.count({ where: { companyId: E, estado: 'ACTIVO' } });
const asientosDeCobro = (E: string) => prisma.journalEntry.count({ where: { companyId: E, origen: 'TESORERIA' } });

describe('B9-2-02-R2: el cobro espera a quien tiene bloqueada la fila del mes o del ejercicio (dos conexiones)', () => {
  afterAll(async () => {
    await otro.$disconnect();
    await prisma.auditLog.deleteMany({ where: { companyId: { in: empresas } } });
    await borrarEmpresas(empresas);
  }, 60_000);

  it('con la fila del mes bloqueada por otra transacción, el cobro espera; si esa transacción bloquea el mes, da 400 y no graba nada', async () => {
    const { E, cobrar } = await empresaConVenta();

    const r = await mientrasOtroTieneLaFila(
      'Periodo',
      (tx) => tx.$queryRaw<unknown[]>`SELECT id FROM Periodo WHERE companyId = ${E} AND ejercicio = ${Y} AND mes = 3 FOR UPDATE`,
      (tx) => tx.$executeRaw`UPDATE Periodo SET estado = 'bloqueado' WHERE companyId = ${E} AND ejercicio = ${Y} AND mes = 3`,
      cobrar,
    );

    expect(r.seguiaPendiente).toBe(true);
    expect(r.error?.statusCode).toBe(400);
    expect(r.error?.message).toContain('bloqueado');
    expect(await cobrosActivos(E)).toBe(0);
    expect(await asientosDeCobro(E)).toBe(0);
  }, 60_000);

  it('con la fila del ejercicio bloqueada por otra transacción, el cobro espera; si esa transacción lo cierra, da 400 y no graba nada', async () => {
    const { E, cobrar } = await empresaConVenta();
    await prisma.fiscalYear.create({ data: { companyId: E, label: String(Y), fechaInicio: `${Y}-01-01`, fechaFin: `${Y}-12-31` } });

    const r = await mientrasOtroTieneLaFila(
      'FiscalYear',
      (tx) => tx.$queryRaw<unknown[]>`SELECT id FROM FiscalYear WHERE companyId = ${E} AND label = ${String(Y)} FOR UPDATE`,
      (tx) => tx.$executeRaw`UPDATE FiscalYear SET estado = 'CLOSED' WHERE companyId = ${E} AND label = ${String(Y)}`,
      cobrar,
    );

    expect(r.seguiaPendiente).toBe(true);
    expect(r.error?.statusCode).toBe(400);
    expect(r.error?.message).toContain('cerrado');
    expect(await cobrosActivos(E)).toBe(0);
    expect(await asientosDeCobro(E)).toBe(0);
  }, 60_000);
});
