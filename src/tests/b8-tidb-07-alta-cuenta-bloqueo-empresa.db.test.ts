/**
 * B8-TIDB-07: BankAccount no tiene indice unico de IBAN. El alta de una cuenta bancaria
 * mira el IBAN repetido con `SELECT ... FROM BankAccount WHERE companyId FOR UPDATE`, que
 * en MariaDB bloquea tambien el hueco pero en TiDB solo las filas que ya existen: con la
 * PRIMERA cuenta de una empresa no hay nada que bloquear y dos altas a la vez del mismo
 * IBAN pasarian las dos.
 *
 * Defensa sin tocar el esquema: lo primero que hace la transaccion (el alta y el cambio
 * de subcuenta) es bloquear la fila de la empresa, que siempre existe. Aqui se fija ese
 * bloqueo (la carrera de TiDB no se reproduce en MariaDB) y que no rompe nada a la vez.
 *
 * Necesita MySQL.
 */
import { describe, it, expect, beforeAll } from '@jest/globals';
import { prisma } from '../config/database';
import * as treasuryService from '../services/treasury.service';

const SUFIJO = Date.now();
const IBAN_A = 'ES9121000418450200051332';
const IBAN_B = 'ES7620770024003102575766';
const UNA_CONEXION = new URL(process.env.DATABASE_URL ?? 'mysql://x/y').searchParams.get('connection_limit') === '1';
let n = 0;

async function empresa(): Promise<string> {
  const id = `b8-tidb-07-${SUFIJO}-${++n}`;
  await prisma.company.create({ data: { id, name: `TiDB 07 ${n}`, fsBaseUrl: 'http://localhost:8080', fsApiKeyEnc: 'k' } });
  await prisma.legalConfig.create({ data: { companyId: id, denominacion: `TiDB 07 ${n} SL`, nif: 'B10000008' } });
  return id;
}

/** ¿Hay alguna transaccion esperando el bloqueo de la fila de la empresa? (hasta ~6 s) */
async function esperaLaEmpresa(): Promise<boolean> {
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 150));
    const [fila] = await prisma.$queryRaw<Array<{ c: bigint | number }>>`
      SELECT COUNT(*) AS c FROM information_schema.innodb_trx
      WHERE trx_state = 'LOCK WAIT' AND trx_query LIKE '%FROM Company WHERE id%FOR UPDATE%'`;
    if (Number(fila.c) >= 1) return true;
  }
  return false;
}

/**
 * Lanza `operacion` mientras otra transaccion tiene bloqueada la fila de la empresa y dice
 * si se ha quedado esperando justo ese bloqueo. Despues lo suelta y devuelve el resultado.
 */
async function conLaEmpresaBloqueada<T>(companyId: string, operacion: () => Promise<T>): Promise<{ espero: boolean; resultado: T }> {
  let soltar: () => void = () => undefined;
  let avisar: () => void = () => undefined;
  const suelto = new Promise<void>((r) => (soltar = r));
  const bloqueado = new Promise<void>((r) => (avisar = r));
  const candado = prisma.$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT id FROM Company WHERE id = ${companyId} FOR UPDATE`;
      avisar();
      await suelto;
    },
    { timeout: 30_000, maxWait: 15_000 },
  );
  await Promise.race([bloqueado, candado]);
  // La operacion se lanza fuera de la transaccion del test (es otra «persona»).
  const enVuelo = operacion();
  enVuelo.catch(() => undefined);
  const espero = await esperaLaEmpresa();
  soltar();
  await candado;
  return { espero, resultado: await enVuelo };
}

describe('B8-TIDB-07: el alta de una cuenta bancaria bloquea antes la fila de la empresa', () => {
  let conCuenta: string;
  beforeAll(async () => {
    conCuenta = await empresa();
  });

  // Con una sola conexion (como en produccion) el candado del test se quedaria con la unica
  // conexion y el alta no podria ni empezar: ahi solo valen las pruebas de «a la vez» de abajo.
  (UNA_CONEXION ? it.skip : it)('la primera cuenta de una empresa: el alta espera el bloqueo de la empresa antes de mirar el IBAN', async () => {
    const E = await empresa();
    const { espero, resultado } = await conLaEmpresaBloqueada(E, () => treasuryService.crearCuentaBancaria(E, { iban: IBAN_A, bancoNombre: 'A' }));
    expect(espero).toBe(true);
    expect(resultado).toMatchObject({ iban: IBAN_A });
    expect(await prisma.bankAccount.count({ where: { companyId: E } })).toBe(1);
  });

  (UNA_CONEXION ? it.skip : it)('cambiar la subcuenta de una cuenta sigue el mismo orden: primero la empresa', async () => {
    const cuenta = await treasuryService.crearCuentaBancaria(conCuenta, { iban: IBAN_A, bancoNombre: 'A' });
    const nueva = `${cuenta.subcuentaCodigo.slice(0, -1)}7`;
    const { espero, resultado } = await conLaEmpresaBloqueada(conCuenta, () => treasuryService.cambiarSubcuentaCuentaBancaria(conCuenta, cuenta.id, { subcuentaCodigo: nueva }));
    expect(espero).toBe(true);
    expect(resultado).toMatchObject({ subcuentaCodigo: nueva });
  });

  it('dos altas a la vez del mismo IBAN en una empresa SIN ninguna cuenta: una sola cuenta', async () => {
    const E = await empresa();
    const r = await Promise.allSettled([
      treasuryService.crearCuentaBancaria(E, { iban: IBAN_B, bancoNombre: 'B' }),
      treasuryService.crearCuentaBancaria(E, { iban: IBAN_B, bancoNombre: 'B' }),
    ]);
    expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    expect(String((r.find((x) => x.status === 'rejected') as PromiseRejectedResult).reason?.message)).toMatch(/Ya tienes dada de alta una cuenta con el IBAN/);
    expect(await prisma.bankAccount.count({ where: { companyId: E } })).toBe(1);
  });

  it('dos altas a la vez de IBAN distintos en una empresa sin cuentas: entran las dos, cada una con su 572', async () => {
    const E = await empresa();
    const r = await Promise.allSettled([
      treasuryService.crearCuentaBancaria(E, { iban: IBAN_A, bancoNombre: 'A' }),
      treasuryService.crearCuentaBancaria(E, { iban: IBAN_B, bancoNombre: 'B' }),
    ]);
    expect(r.map((x) => x.status)).toEqual(['fulfilled', 'fulfilled']);
    const cuentas = await prisma.bankAccount.findMany({ where: { companyId: E } });
    expect(cuentas).toHaveLength(2);
    expect(new Set(cuentas.map((c) => c.subcuentaCodigo)).size).toBe(2);
  });

  it('un alta y un cambio de subcuenta a la vez no se interbloquean', async () => {
    const E = await empresa();
    const cuenta = await treasuryService.crearCuentaBancaria(E, { iban: IBAN_A, bancoNombre: 'A' });
    const nueva = `${cuenta.subcuentaCodigo.slice(0, -1)}7`;
    const [alta, cambio] = await Promise.allSettled([
      treasuryService.crearCuentaBancaria(E, { iban: IBAN_B, bancoNombre: 'B' }),
      treasuryService.cambiarSubcuentaCuentaBancaria(E, cuenta.id, { subcuentaCodigo: nueva }),
    ]);
    expect(cambio.status).toBe('fulfilled');
    // Si el cambio entra antes, la 572 de antes queda libre en el plan y el alta pide elegirla
    // (409 de negocio); si entra despues, el alta pasa. Lo que no vale es un fallo de la base.
    if (alta.status === 'rejected') expect(alta.reason).toMatchObject({ statusCode: 409, details: { codigo: 'SUBCUENTA_BANCO_POR_ELEGIR' } });
    const cuentas = await prisma.bankAccount.findMany({ where: { companyId: E } });
    expect(cuentas).toHaveLength(alta.status === 'fulfilled' ? 2 : 1);
    expect(new Set(cuentas.map((c) => c.subcuentaCodigo)).size).toBe(cuentas.length);
    expect(cuentas.find((c) => c.id === cuenta.id)?.subcuentaCodigo).toBe(nueva);
  });
});
