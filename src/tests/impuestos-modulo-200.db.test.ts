/**
 * FIS-09: el 200 del módulo de impuestos (recalcular, GET /impuestos/calculate
 * y el PDF) sale del mismo cálculo que el borrador oficial
 * (/impuestos/borradores/200): tipo de gravamen por la cifra de negocios del
 * año anterior, no un 25 % fijo.
 */
const fsClientMock = {
  listWithMeta: jest.fn().mockResolvedValue({ items: [], total: 0 }),
  getOne: jest.fn(),
  create: jest.fn(),
  update: jest.fn(),
  remove: jest.fn(),
};
jest.mock('../services/facturascripts-client', () => ({
  getFsClientForCompany: jest.fn().mockResolvedValue(fsClientMock),
}));

import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { prisma } from '../config/database';
import { calcularCasillasModelo } from '../services/impuestosModulo.service';
import { borrador200 } from '../services/borradoresAeat.service';

const EMPRESA = `imp200-${Date.now()}`;

let numero = 0;
/** Venta contabilizada: 430 al debe, 700 al haber (sin IVA, basta para la cuenta de resultados). */
async function venta(fecha: string, base: number) {
  numero += 1;
  await prisma.journalEntry.create({
    data: {
      companyId: EMPRESA,
      fecha: new Date(`${fecha}T12:00:00Z`),
      numeroAsiento: `AJUSTE-${numero}`,
      descripcion: 'Venta',
      origen: 'AJUSTE_MANUAL',
      estado: 'POSTED',
      lineas: {
        create: [
          { companyId: EMPRESA, accountCode: '430', accountName: 'Clientes', debe: base, haber: 0 },
          { companyId: EMPRESA, accountCode: '700', accountName: 'Ventas', debe: 0, haber: base },
        ],
      },
    },
  });
}

beforeAll(async () => {
  await prisma.company.create({ data: { id: EMPRESA, name: `Empresa ${EMPRESA}`, fsBaseUrl: 'http://localhost:8080', fsApiKeyEnc: 'k' } });
  await prisma.legalConfig.create({
    data: { companyId: EMPRESA, denominacion: 'Pruebas Doscientos, S.L.', nif: 'B46000006', pais: 'ES', telefono: '961 23 45 67', cnae: '4646', personaContacto: 'García Pérez Ana' },
  });
  await venta('2025-05-10', 300000); // cifra de negocios de 2025: menos de 1 M€
  await venta('2026-05-10', 10000); // base de 2026: 10.000 €
});

afterAll(async () => {
  await prisma.journalEntry.deleteMany({ where: { companyId: EMPRESA } });
  await prisma.legalConfig.deleteMany({ where: { companyId: EMPRESA } });
  await prisma.company.deleteMany({ where: { id: EMPRESA } });
  await prisma.$disconnect();
});

describe('200 del módulo de impuestos (FIS-09)', () => {
  it('misma cuota que el borrador oficial: 19 % en 2026 con cifra de negocios < 1 M€, no 25 %', async () => {
    const oficial = await borrador200(EMPRESA, 2026);
    expect(oficial.liquidacion.baseImponible).toBe(10000);
    const { casillas } = await calcularCasillasModelo(EMPRESA, '200', 2026, '0A');
    expect(casillas.base_imponible).toBe(oficial.liquidacion.baseImponible);
    expect(casillas.cuota_integra).toBe(1900);
    expect(casillas.cuota_integra).toBe(oficial.liquidacion.cuotaIntegra);
    expect(casillas.cuota_liquida).toBe(oficial.liquidacion.cuotaLiquida);
    expect(casillas.cuota_a_depositar).toBe(oficial.liquidacion.resultado);
  });
});
