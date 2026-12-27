/**
 * B9-2-02-R1. Para poder bloquear la fecha dentro de la transacción, contabilizar, cobrar,
 * aprobar o liquidar creaban la fila del EJERCICIO (FiscalYear, desde el 1 de enero) si no
 * existía. Eso cambiaba cosas que nadie había pedido:
 *
 *  - el «inicio en la app» deducido (utils/anios primerDiaConDatos toma el menor
 *    FiscalYear.fechaInicio) pasaba al 1 de enero, y el calendario daba por vencidos los
 *    modelos de antes del primer dato (regla fijada en inicio-deducido.db.test.ts);
 *  - con un ejercicio antiguo de otro nombre que ya cubre el año (ejercicio-en-curso.db.test.ts:
 *    «si otro ejercicio ya cubre ese año, no se toca») aparecía un segundo ejercicio encima.
 *
 * Lo que tiene que quedar: esos caminos solo crean la fila del MES (inocua: un mes sin fila ya
 * cuenta como abierto), que es la que serializa con el bloqueo del mes y con el cierre.
 *
 * El año es siempre el pasado. Necesita MySQL.
 */
import { describe, it, expect, afterAll } from '@jest/globals';
import { randomBytes } from 'crypto';
import { prisma } from '../config/database';
import { AccountingEngineController } from '../controllers/accounting-engine.controller';
import { asegurarPlanContableEmpresa } from '../services/chart-of-accounts.service';
import { registrarCobroFactura } from '../services/cobrosPagos.service';
import { bloquearYComprobarFechaAbierta } from '../services/periodos.service';
import { primerDiaConDatos } from '../utils/anios';
import { borrarEmpresas } from './b7-c1-limpieza';

const SUFIJO = `${Date.now()}${randomBytes(3).toString('hex')}`;
const Y = new Date().getUTCFullYear() - 1;
const PRIMER_DATO = `${Y}-05-10`;
const motor = new AccountingEngineController();
const empresas: string[] = [];

/** Empresa nueva, sin ejercicios, con una venta de 1.210 del 10 de mayo del año pasado sin contabilizar y un banco. */
async function empresaConVenta() {
  const E = `b9-2-02-r1-${empresas.length}-${SUFIJO}`;
  empresas.push(E);
  await prisma.company.create({ data: { id: E, name: 'B9-2-02-R1 SL', fsBaseUrl: 'http://localhost:8080', fsApiKeyEnc: 'k' } });
  await prisma.legalConfig.create({ data: { companyId: E, tipoSociedad: 'SL', pais: 'ES', denominacion: 'B9-2-02-R1 SL', nif: 'B10000008' } });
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
      fechaEmision: PRIMER_DATO,
      fechaVencimiento: '2099-12-31',
      baseTotal: 1000,
      ivaTotal: 210,
      retencionTotal: 0,
      totalFactura: 1210,
    },
  });
  return { E, facturaId: f.id, bancoId };
}

const ejercicios = async (E: string) => (await prisma.fiscalYear.findMany({ where: { companyId: E }, orderBy: { label: 'asc' } })).map((f) => f.label);
const filaDelMes = (E: string, mes: number) => prisma.periodo.findUnique({ where: { companyId_ejercicio_mes: { companyId: E, ejercicio: Y, mes } } });

describe('B9-2-02-R1: contabilizar o cobrar en un año sin ejercicio no crea el ejercicio', () => {
  afterAll(async () => {
    await prisma.auditLog.deleteMany({ where: { companyId: { in: empresas } } });
    await borrarEmpresas(empresas);
  }, 60_000);

  it('contabilizar una venta de mayo del año pasado no crea el ejercicio: el inicio deducido sigue en mayo', async () => {
    const { E, facturaId } = await empresaConVenta();

    expect((await motor.contabilizarFacturaIngreso(E, facturaId)).estado).toBe('POSTED');

    expect(await ejercicios(E)).toEqual([]);
    expect(await primerDiaConDatos(E)).toBe(PRIMER_DATO);
    // La fila del mes sí queda: es la que se bloquea dentro de la transacción.
    expect((await filaDelMes(E, 5))?.estado).toBe('abierto');
  });

  it('registrar un cobro con fecha del año pasado tampoco lo crea', async () => {
    const { E, facturaId, bancoId } = await empresaConVenta();
    await motor.contabilizarFacturaIngreso(E, facturaId);
    // Se parte de una empresa sin ejercicios, la haya dejado como la haya dejado el paso anterior.
    await prisma.fiscalYear.deleteMany({ where: { companyId: E } });

    const r = await registrarCobroFactura(E, 'INGRESO', facturaId, { fecha: `${Y}-06-15`, cuentaBancariaId: bancoId });

    expect(r.resumen).toMatchObject({ importeCobrado: 1210, estado: 'PAID' });
    expect(await ejercicios(E)).toEqual([]);
    expect(await primerDiaConDatos(E)).toBe(PRIMER_DATO);
    expect((await filaDelMes(E, 6))?.estado).toBe('abierto');
  });

  it('con un ejercicio antiguo de otro nombre que ya cubre el año, no aparece un segundo ejercicio encima', async () => {
    const { E, facturaId, bancoId } = await empresaConVenta();
    await prisma.fiscalYear.create({ data: { companyId: E, label: `Ejercicio ${Y}`, fechaInicio: `${Y}-01-01`, fechaFin: `${Y}-12-31` } });

    await motor.contabilizarFacturaIngreso(E, facturaId);
    await registrarCobroFactura(E, 'INGRESO', facturaId, { fecha: `${Y}-06-15`, cuentaBancariaId: bancoId });

    expect(await ejercicios(E)).toEqual([`Ejercicio ${Y}`]);
  });

  it('la comprobación dentro de la transacción, sin filas previas, crea y bloquea solo la del mes', async () => {
    const { E } = await empresaConVenta();

    await prisma.$transaction((tx) => bloquearYComprobarFechaAbierta(tx, E, `${Y}-09-20`));

    expect(await ejercicios(E)).toEqual([]);
    expect((await filaDelMes(E, 9))?.estado).toBe('abierto');
  });
});
