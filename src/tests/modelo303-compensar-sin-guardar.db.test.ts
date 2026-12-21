/**
 * FIS-11: sin el 303 anterior guardado, las cuotas a compensar [110] eran 0
 * sin más aviso. Ahora, si el 303 anterior (calculado al vuelo) sale a
 * compensar, se devuelve como PROPUESTA con un aviso; nunca se suma solo a
 * [110]: el importe aplicado sigue siendo 0 hasta que la persona lo escriba.
 *
 * Necesita MySQL. Los NIF son inventados (con su carácter de control).
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { prisma } from '../config/database';
import { letraNif } from '../utils/nif';
import { expenseInvoicesService } from '../services/expense-invoices.service';
import { calcularBorrador303, cuotasACompensar303 } from '../services/impuestosModulo.service';
import { periodoFiscal } from '../services/nominas/fiscal';

const E = `compensar-303-${Date.now()}`;
// Empresa no establecida en España, sin ventas españolas en el 3T.
const EXTRANJERA = `${E}-fr`;
const dni = (n: number) => `${n}${letraNif(n)}`;
let proveedor = '';

beforeAll(async () => {
  await prisma.company.create({ data: { id: E, name: `Compensar 303 ${E}`, fsBaseUrl: 'http://localhost:8080', fsApiKeyEnc: 'k' } });
  await prisma.legalConfig.create({ data: { companyId: E, denominacion: 'Compensar Turia, S.L.', nif: 'B46000006', telefono: '961 23 45 67', personaContacto: 'García Pérez Ana' } });
  proveedor = (await prisma.supplier.create({ data: { companyId: E, nombreFiscal: 'Proveedor Compensar', nifCif: dni(30000004), cp: '46001' } })).id;
  // Alta en enero: el 3T no queda antes del inicio en la app (si no, ni se calcularía).
  await prisma.company.create({ data: { id: EXTRANJERA, createdAt: new Date('2026-01-02T10:00:00Z'), name: `Compensar 303 FR ${E}`, fsBaseUrl: 'http://localhost:8080', fsApiKeyEnc: 'k' } });
  await prisma.legalConfig.create({ data: { companyId: EXTRANJERA, denominacion: 'Compensar Lyon SARL', nif: 'FR40303265045', pais: 'FR', telefono: '961 23 45 67', personaContacto: 'Martin Paul' } });
  // 3T 2026: solo una compra de 1.000 + 210 de IVA -> resultado -210 (a compensar), sin guardar.
  await expenseInvoicesService.crearGasto(
    {
      companyId: E,
      proveedor: { id: proveedor },
      numeroFacturaProveedor: 'P-3T',
      fechaEmision: '2026-08-12',
      tipoGasto: 'COMPRA',
      lineas: [{ descripcion: 'Género', cantidad: 1, precioUnitario: 1000, tipoIva: 21 }],
    } as never,
    { contabilizar: 'POSTED' },
  );
});

// Nada de lo creado se queda en la base compartida (las líneas de gastos y
// asientos, y las reglas contables, se borran en cascada).
afterAll(async () => {
  const where = { companyId: { in: [E, EXTRANJERA] } };
  try {
    await prisma.vATBook.deleteMany({ where });
    await prisma.expenseInvoice.deleteMany({ where });
    await prisma.journalEntry.deleteMany({ where });
    await prisma.documentoArchivo.deleteMany({ where });
    await prisma.auditLog.deleteMany({ where });
    await prisma.supplier.deleteMany({ where });
    await prisma.chartOfAccounts.deleteMany({ where });
    await prisma.legalConfig.deleteMany({ where });
    await prisma.company.deleteMany({ where: { id: { in: [E, EXTRANJERA] } } });
  } finally {
    await prisma.$disconnect();
  }
});

describe('303: cuotas a compensar sin el 303 anterior guardado (FIS-11)', () => {
  it('propone lo que sale a compensar en el anterior, con aviso, sin aplicarlo', async () => {
    const r = await cuotasACompensar303(E, { ejercicio: 2026, periodo: '4T' });
    expect(r).toMatchObject({ importe: 0, origen: 'calculado-sin-guardar', periodo: '3T de 2026', propuesta: 210 });
    expect(r.aviso).toMatch(/3T de 2026.*210,00.*no consta guardado ni presentado/);
    // La pantalla del 4T no lo suma a [110].
    const { borrador, aCompensar } = await calcularBorrador303(E, periodoFiscal(2026, '4T'));
    expect(aCompensar.importe).toBe(0);
    expect(borrador.casillas['110'] ?? 0).toBe(0);
  });

  it('si el 303 anterior no se puede calcular, sigue «sin-dato» y no bloquea el periodo actual', async () => {
    // Sin ventas españolas en el 3T, el 303 del 3T de una empresa extranjera da 400
    // «sin modelos»; eso no debe tumbar el 303 del 4T, solo quedarse sin aviso.
    await expect(cuotasACompensar303(EXTRANJERA, { ejercicio: 2026, periodo: '4T' })).resolves.toEqual({ importe: 0, origen: 'sin-dato' });
  });

  it('si el anterior no sale a compensar, sigue «sin-dato»', async () => {
    // 2T de 2026: el 1T no tiene nada.
    expect(await cuotasACompensar303(E, { ejercicio: 2026, periodo: '2T' })).toEqual({ importe: 0, origen: 'sin-dato' });
  });
});
