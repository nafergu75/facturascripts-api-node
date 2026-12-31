/**
 * F5-09: el vaciado «todo a cero» se para si hay facturas emitidas (FINAL)
 * desde el inicio de la llevanza en la app (1-1-2027) en empresas reales: hay
 * que conservarlas (4 anos, art. 66 LGT y Reglamento de facturacion). Las de
 * empresas de pruebas de VERI*FACTU, los borradores y las de 2026 no paran.
 *
 * Contra la base, dentro de una transaccion que se deshace: no deja nada.
 */
import { describe, it, expect, afterAll, jest } from '@jest/globals';
import type { PrismaClient } from '@prisma/client';
import { prisma } from '../config/database';
import { comprobarFacturasReales, contarFacturasConservables } from '../services/vaciadoProduccion/vaciado';
import { INICIO_LLEVANZA_APP } from '../domain/calendarioFiscal';

const TABLAS = [{ nombre: 'IncomeInvoice' }, { nombre: 'Company' }];

afterAll(async () => {
  await prisma.$disconnect();
});

describe('F5-09: parada por facturas dentro del plazo de conservación', () => {
  it('con facturas reales cuenta y para con un mensaje claro; sin ellas no para', async () => {
    const consultas: Array<{ sql: string; params: unknown[] }> = [];
    const base = (n: number) =>
      ({
        $queryRawUnsafe: jest.fn(async (sql: string, ...params: unknown[]) => {
          consultas.push({ sql, params });
          return [{ n: BigInt(n) }];
        }),
      }) as unknown as Pick<PrismaClient, '$queryRawUnsafe'>;

    const paradas = await comprobarFacturasReales(base(3), TABLAS);
    expect(paradas).toHaveLength(1);
    expect(paradas[0]).toContain('3 facturas emitidas desde el 1-1-2027');
    expect(paradas[0]).toContain('4 años');
    expect(consultas[0].sql).toContain("'FINAL'");
    expect(consultas[0].sql).toContain('pruebasVerifactuDe');
    expect(consultas[0].params).toEqual([INICIO_LLEVANZA_APP]);

    expect(await comprobarFacturasReales(base(1), TABLAS)).toEqual([expect.stringContaining('Hay 1 factura emitida')]);
    expect(await comprobarFacturasReales(base(0), TABLAS)).toEqual([]);
    // Sin la tabla de facturas (otro esquema) no consulta nada.
    const sinTabla = base(5);
    expect(await comprobarFacturasReales(sinTabla, [{ nombre: 'Company' }])).toEqual([]);
    expect(sinTabla.$queryRawUnsafe).not.toHaveBeenCalled();
  });

  it('dice de qué empresa y qué factura son, para saber si es una de prueba', async () => {
    const filas = [
      { empresa: 'PRUEBAS FICTICIAS, S.L.', numero: 'A-1', fecha: '2027-01-02' },
      { empresa: 'PRUEBAS FICTICIAS, S.L.', numero: null, fecha: '2027-01-03' },
    ];
    const db = { $queryRawUnsafe: async (sql: string) => (/COUNT\(\*\)/.test(sql) ? [{ n: 7n }] : filas) } as unknown as Pick<PrismaClient, '$queryRawUnsafe'>;
    const [parada] = await comprobarFacturasReales(db, TABLAS);
    expect(parada).toContain('PRUEBAS FICTICIAS, S.L.: A-1 (2027-01-02), sin número (2027-01-03)');
    expect(parada).toContain('y 5 más');
  });

  it('en la base: solo cuentan las FINAL desde 2027 de empresas reales', async () => {
    const ROLLBACK = new Error('rollback');
    let deltas: number[] = [];
    await prisma
      .$transaction(async (tx) => {
        const db = tx as unknown as Pick<PrismaClient, '$queryRawUnsafe'>;
        const inicio = await contarFacturasConservables(db, TABLAS);
        const sufijo = `${Date.now()}${Math.floor(Math.random() * 1e6)}`;
        const real = await tx.company.create({ data: { name: `F5-09 real ${sufijo}`, fsBaseUrl: 'http://x/api/3', fsApiKeyEnc: 'x' } });
        const pruebas = await tx.company.create({
          data: { name: `F5-09 pruebas ${sufijo}`, fsBaseUrl: 'http://x/api/3', fsApiKeyEnc: 'x', pruebasVerifactuDe: real.id },
        });
        let nCliente = 0;
        const factura = async (companyId: string, fechaEmision: string, estadoDocumento: string) => {
          const c = await tx.customer.create({ data: { companyId, nombreFiscal: 'Cliente F5-09', nifCif: `B0000000${++nCliente}` } });
          await tx.incomeInvoice.create({
            data: { companyId, customerId: c.id, serie: 'A', fechaEmision, fechaVencimiento: fechaEmision, estadoDocumento },
          });
          return (await contarFacturasConservables(db, TABLAS)) - inicio;
        };
        deltas = [
          await factura(pruebas.id, '2027-02-01', 'FINAL'), // empresa de pruebas: no
          await factura(real.id, '2026-12-31', 'FINAL'), // antes de la llevanza: no
          await factura(real.id, '2027-02-01', 'BORRADOR'), // borrador: no
          await factura(real.id, '2027-01-01', 'FINAL'), // si
        ];
        throw ROLLBACK;
      })
      .catch((e: unknown) => {
        if (e !== ROLLBACK) throw e;
      });
    expect(deltas).toEqual([0, 0, 0, 1]);
  });
});
