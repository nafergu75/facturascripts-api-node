/**
 * B8-DUP-02-R1. POST /gastos-extractor/extraer-ia de una factura cuyo numero ya
 * esta grabado para ese proveedor y cuyo total no se ha podido leer.
 *
 * GastoExtraido.total no admite null: sin total leido vale 0. Ese 0 no es un
 * importe: el aviso de la duplicada no puede decir «el importe es distinto
 * (0,00 € aqui…)», tiene que callar el importe, como hace el lector nuevo.
 *
 * Sobre BD real (solo la local desechable), con el extractor simulado.
 */
import { describe, it, expect, afterAll, jest } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import { prisma } from '../config/database';
import { normalizarNumeroProveedor } from '../domain/factura-gasto.model';
import { errorMiddleware } from '../middleware/error.middleware';
import gastosRoutes from '../routes/gastos-extractor.routes';
import { controlCif } from '../utils/nif';
import { borrarEmpresas } from './b7-c1-limpieza';
import type { GastoExtraido } from '../services/gastos-extractor.service';

const mockExtraer = jest.fn<(a: unknown) => Promise<GastoExtraido>>();
jest.mock('../services/gastos-extractor.service', () => {
  const real = jest.requireActual('../services/gastos-extractor.service') as Record<string, unknown>;
  return { ...real, gastosExtractorService: { extraer: (a: unknown) => mockExtraer(a) } };
});

const E = `b8-dup-02-r1-${Date.now()}`;
const NIF = `B7654321${controlCif('7654321').cifra}`;

function app() {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => {
    req.user = { userId: 'u-dup', email: 'dup@test.local', roles: ['contable'], companies: [E], rolesPorEmpresa: { [E]: ['contable'] } } as never;
    req.companyId = E;
    next();
  });
  a.use('/gastos-extractor', gastosRoutes);
  a.use(errorMiddleware);
  return a;
}

const leido = (extra: Partial<GastoExtraido> = {}): GastoExtraido => ({
  numeroFactura: 'F1',
  proveedor: 'P SL',
  nifProveedor: NIF,
  fecha: '2026-03-04',
  conceptoGasto: 'material de oficina',
  base: 200,
  iva: 42,
  total: 242,
  tipoIva: 21,
  tipoRetencion: null,
  retencion: 0,
  moneda: 'EUR',
  cuentaContableBase: '629',
  cuentaContableNombre: 'Otros servicios',
  tipoGastoSugerido: 'SUMINISTROS',
  confianza: 0.4,
  errores: [],
  tipoDocumento: 'factura',
  ...extra,
});

const extraer = () => request(app()).post('/gastos-extractor/extraer-ia').attach('archivo', Buffer.from('%PDF'), 'f.pdf');

afterAll(async () => {
  await borrarEmpresas([E]);
}, 120_000);

describe('B8-DUP-02-R1 · /extraer-ia con el total sin leer', () => {
  it('la duplicada no compara el importe: 0 es «no leído», no un importe distinto', async () => {
    await prisma.company.create({ data: { id: E, name: 'Dup SL', fsBaseUrl: 'http://localhost:8080', fsApiKeyEnc: 'k' } });
    const sup = await prisma.supplier.create({ data: { companyId: E, nombreFiscal: 'P SL', nifCif: NIF } });
    const f = await prisma.expenseInvoice.create({
      data: {
        companyId: E,
        supplierId: sup.id,
        serie: 'G',
        numero: 1,
        numeroCompleto: 'G-1',
        fechaEmision: '2026-03-04',
        fechaVencimiento: '2026-03-04',
        estado: 'PENDING',
        baseTotal: 242,
        totalFactura: 242,
        numeroFacturaProveedor: 'F1',
        numeroProveedorActivo: normalizarNumeroProveedor('F1'),
      },
    });

    // Sin total leído: el extractor deja base, IVA y total en 0.
    mockExtraer.mockResolvedValueOnce(leido({ base: 0, iva: 0, total: 0 }));
    const r = await extraer();

    expect(r.status).toBe(201);
    expect(r.body.data.duplicada).toMatchObject({ facturaId: f.id, numeroCompleto: 'G-1', total: 242, coincide: { numero: true, proveedor: true, importe: null } });
    expect(r.body.data.duplicada.mensaje).not.toMatch(/importe/);
    expect(r.body.data.duplicada.mensaje).not.toContain('0,00');
    expect(r.body.data.posibleRepetida).toBeNull();

    // Con el total leído y distinto, sigue diciéndolo.
    mockExtraer.mockResolvedValueOnce(leido({ total: 121, base: 100, iva: 21 }));
    const distinto = await extraer();
    expect(distinto.body.data.duplicada.coincide.importe).toBe(false);
    expect(distinto.body.data.duplicada.mensaje).toContain('el importe es distinto (121,00 € aquí, 242,00 € en la grabada)');
  });
});
