/**
 * FIS-10 en ventas: una factura nueva con devengo de 2025 en adelante no
 * admite el IVA del 5 % (solo se aplicó hasta 2024). Las de 2024 y las
 * rectificativas de facturas de 2024 sí.
 *
 * Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { prisma } from '../config/database';
import { incomeInvoicesService } from '../services/income-invoices.service';
import { MENSAJE_IVA_5 } from '../domain/tipos-iva-vigentes';
import type { HttpError } from '../utils/http-errors';

const E = `iva5-ventas-${Date.now()}`;
let cliente = '';

const linea = (precio = 100) => ({ descripcion: 'Aceite de girasol', cantidad: 1, precioUnitario: precio, tipoIva: 5 });

async function error(p: Promise<unknown>): Promise<HttpError> {
  try {
    await p;
  } catch (e) {
    return e as HttpError;
  }
  throw new Error('No ha fallado');
}

beforeAll(async () => {
  await prisma.company.create({ data: { id: E, name: 'Iva Cinco SL', fsBaseUrl: 'http://localhost:8080', fsApiKeyEnc: 'k' } });
  await prisma.legalConfig.create({ data: { companyId: E, denominacion: 'Iva Cinco SL', nif: 'B12345674' } });
  cliente = (await prisma.customer.create({ data: { companyId: E, nombreFiscal: 'Cliente, S.L.', nifCif: 'B87654323', pais: 'ES', cp: '46001' } })).id;
});

afterAll(async () => {
  await prisma.incomeInvoice.deleteMany({ where: { companyId: E } });
  await prisma.customer.deleteMany({ where: { companyId: E } });
  await prisma.legalConfig.deleteMany({ where: { companyId: E } });
  await prisma.company.deleteMany({ where: { id: E } });
  await prisma.$disconnect();
});

describe('IVA del 5 % en ventas (FIS-10)', () => {
  it('factura de 2026 al 5 %: 400', async () => {
    const e = await error(incomeInvoicesService.crearIngreso({ companyId: E, customer: { id: cliente }, fechaEmision: '2026-03-02', lineas: [linea()], borrador: true }));
    expect(e.statusCode).toBe(400);
    expect(e.message).toContain(MENSAJE_IVA_5);
  });

  it('emitida en 2024 al 5 %: se admite', async () => {
    const f = await incomeInvoicesService.crearIngreso({ companyId: E, customer: { id: cliente }, fechaEmision: '2024-10-02', lineas: [linea()], borrador: true });
    expect(f.lineas).toHaveLength(1);
    expect(Number(f.lineas?.[0]?.tipoIva)).toBe(5);
  });

  it('emitida en 2025 con fecha de la operación de 2024 al 5 %: se admite', async () => {
    const f = await incomeInvoicesService.crearIngreso({ companyId: E, customer: { id: cliente }, fechaEmision: '2025-01-15', fechaOperacion: '2024-12-20', lineas: [linea()], borrador: true });
    expect(f.lineas).toHaveLength(1);
    expect(Number(f.lineas?.[0]?.tipoIva)).toBe(5);
  });

  it('emitida en 2025 con fecha de la operación de 2025 al 5 %: 400', async () => {
    const e = await error(incomeInvoicesService.crearIngreso({ companyId: E, customer: { id: cliente }, fechaEmision: '2025-01-15', fechaOperacion: '2025-01-10', lineas: [linea()], borrador: true }));
    expect(e.statusCode).toBe(400);
    expect(e.message).toContain(MENSAJE_IVA_5);
  });

  it('rectificativa de 2026 de una factura de 2024 al 5 %: se admite', async () => {
    const f = await incomeInvoicesService.crearIngreso({
      companyId: E,
      customer: { id: cliente },
      fechaEmision: '2026-03-02',
      tipoFactura: 'R1',
      rectificaFuera: { numero: 'A-2024-010', fecha: '2024-06-20' },
      motivoRectificacion: 'Devolución',
      lineas: [linea(-100)],
      borrador: true,
    });
    expect(f.esRectificativa).toBe(true);
  });
});
