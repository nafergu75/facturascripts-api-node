/**
 * B9-2-06. Contabilizar una factura de gasto desde el Motor contable leía la factura
 * fuera de la transacción y dentro la marcaba ACCOUNTED sin bloquearla ni volver a
 * mirar su estado: si la anulación de esa factura confirmaba entre medias, la factura
 * anulada (con su número de proveedor ya liberado) volvía a ACCOUNTED con un asiento
 * definitivo y su libro de IVA.
 *
 * El orden se fuerza sin depender del reloj: la anulación entera se cuela cuando la
 * contabilización busca la cuenta del acreedor (lo último que lee antes de abrir su
 * transacción). Vale igual con una sola conexión.
 *
 * Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterEach, jest } from '@jest/globals';
import { randomBytes } from 'crypto';
import express from 'express';
import request from 'supertest';
import { prisma } from '../config/database';
import { errorMiddleware } from '../middleware/error.middleware';
import { accountingEngineRoutes } from '../routes/accounting-engine.routes';
import * as gastos from '../services/expense-invoices.service';
import { controlCif } from '../utils/nif';
import { crearGastoSinAsiento } from './ayuda-gasto-sin-asiento';

const E = `b9-2-06-${Date.now()}${randomBytes(3).toString('hex')}`;
let proveedorId = '';

const usuario = {
  userId: 'u-b9-2-06',
  email: 'contable@test.local',
  roles: ['contable'],
  companies: [E],
  rolesPorEmpresa: { [E]: ['contable'] },
  sesionVerificada: true,
} as never;

/** El motor contable montado como en routes/index.ts (/companies/:companyId/accounting). */
function appMotor() {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => {
    req.user = usuario;
    next();
  });
  a.use('/companies/:companyId/accounting', accountingEngineRoutes);
  a.use(errorMiddleware);
  return a;
}
const contabilizar = (id: string) => request(appMotor()).post(`/companies/${E}/accounting/contabilizar/${id}?tipo=GASTO`).send({});

/** Factura anterior al alta con asiento: PENDING y sin asiento. */
const anterior = () =>
  crearGastoSinAsiento({
    companyId: E,
    provider: { id: proveedorId },
    serie: 'G',
    fechaEmision: '2026-03-10',
    fechaVencimiento: '2099-12-31',
    tipoGasto: 'SUMINISTROS',
    lineas: [{ descripcion: 'Luz', cantidad: 1, precioUnitario: 1000, tipoIva: 21 }],
  });
const asientosVivos = (invoiceId: string) =>
  prisma.journalEntry.count({ where: { companyId: E, invoiceId, estado: { in: ['DRAFT', 'PENDING_REVIEW', 'POSTED'] } } });
const estado = async (id: string) => (await prisma.expenseInvoice.findUniqueOrThrow({ where: { id } })).estado;

describe('B9-2-06: contabilizar un gasto desde el motor mientras se anula', () => {
  beforeAll(async () => {
    await prisma.company.create({ data: { id: E, name: 'B9-2-06 SL', fsBaseUrl: 'http://localhost:8080', fsApiKeyEnc: 'k' } });
    await prisma.legalConfig.create({ data: { companyId: E, denominacion: 'B9-2-06 SL', nif: 'B10000000' } });
    const siete = String(3000000 + (Date.now() % 6999999)).slice(0, 7);
    proveedorId = (await prisma.supplier.create({ data: { companyId: E, nombreFiscal: 'Suministros Levante SL', nifCif: `B${siete}${controlCif(siete).cifra}` } })).id;
  }, 60_000);

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('sin carrera, la factura pendiente se contabiliza como siempre', async () => {
    const f = await anterior();
    expect(await estado(f.id)).toBe('PENDING');
    const r = await contabilizar(f.id);
    expect(r.status).toBe(200);
    expect(r.body.estado).toBe('POSTED');
    expect(await estado(f.id)).toBe('ACCOUNTED');
    expect(await asientosVivos(f.id)).toBe(1);
  });

  it('si la anulación confirma entre la lectura y la transacción, la factura sigue anulada y sin asiento', async () => {
    const f = await anterior();
    const libroAntes = await prisma.vATBook.count({ where: { companyId: E } });
    const real = gastos.cuentaAcreedorDePagos;
    let colada = false;
    jest.spyOn(gastos, 'cuentaAcreedorDePagos').mockImplementation(async (...args: Parameters<typeof real>) => {
      if (!colada) {
        colada = true;
        // La anulación, entera, entre la lectura de la factura y la transacción que la contabiliza.
        await gastos.anularGasto(E, f.id, { motivo: 'Factura repetida' }, { userId: 'u-b9-2-06' });
      }
      return real(...args);
    });

    const r = await contabilizar(f.id);

    expect(colada).toBe(true);
    expect(await estado(f.id)).toBe('ANULADA');
    expect(await asientosVivos(f.id)).toBe(0);
    expect(await prisma.vATBook.count({ where: { companyId: E } })).toBe(libroAntes);
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(r.status).toBeLessThan(500);
  });
  // B9-2-06-R1: la misma ventana con una corrección de la factura en vez de la anulación.
  it('si la corrigen entre la lectura y la transacción, no se contabiliza con los importes viejos', async () => {
    const f = await anterior();
    const real = gastos.cuentaAcreedorDePagos;
    let colada = false;
    jest.spyOn(gastos, 'cuentaAcreedorDePagos').mockImplementation(async (...args: Parameters<typeof real>) => {
      if (!colada) {
        colada = true;
        await gastos.editarGasto(E, f.id, {
          provider: { id: proveedorId },
          serie: 'G',
          fechaEmision: '2026-03-10',
          fechaVencimiento: '2099-12-31',
          numeroFacturaProveedor: 'LUZ-2026-03',
          tipoGasto: 'SUMINISTROS',
          lineas: [{ descripcion: 'Luz', cantidad: 1, precioUnitario: 2000, tipoIva: 21 }],
        });
      }
      return real(...args);
    });

    const r = await contabilizar(f.id);

    expect(colada).toBe(true);
    expect(Number((await prisma.expenseInvoice.findUniqueOrThrow({ where: { id: f.id } })).totalFactura)).toBe(2420);
    // O no hay asiento (409, se vuelve a cargar) o el que hay es por los importes nuevos: nunca por 1.210.
    const asientos = await prisma.journalEntry.findMany({ where: { companyId: E, invoiceId: f.id, estado: 'POSTED' }, include: { lineas: true } });
    const totales = asientos.map((a) => Math.round(a.lineas.reduce((s, l) => s + Number(l.debe), 0) * 100));
    expect(totales.filter((x) => x !== 242000)).toEqual([]);
    expect(r.status).toBe(asientos.length ? 200 : 409);
  });
});
