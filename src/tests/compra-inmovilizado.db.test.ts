/**
 * FIS-07: compra de inmovilizado desde Compras (líneas a las cuentas 20 a 23).
 *  - el asiento va a la cuenta del activo (213, 217...), que se crea en el plan
 *    si falta (también la del borrador del lector, que se aprueba después);
 *  - el 303 lleva a bienes de inversión ([30]/[31]) solo lo de las cuentas 21 a
 *    23 con 3.005,06 € o más por unidad, y el 390 lo separa ([50]/[51]);
 *  - un abono ERROR_IVA hereda la marca de la original (C2);
 *  - solo en facturas de tipo «Compras»; el panel no lo cuenta como gasto.
 *
 * Necesita MySQL.
 */
import { describe, it, expect, beforeAll } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import { prisma } from '../config/database';
import { controlCif } from '../utils/nif';
import { proveedoresService } from '../services/proveedores.service';
import { AVISO_COMPRA_INMOVILIZADO, registrarGasto } from '../services/expense-invoices.service';
import { asegurarPlanContableEmpresa } from '../services/chart-of-accounts.service';
import { calcularModelo303 } from '../services/impuestosCalculo.service';
import { borrador390 } from '../services/borradoresAeat.service';
import { periodoFiscal } from '../services/nominas/fiscal';
import { AccountingEngineController } from '../controllers/accounting-engine.controller';
import movementsRoutes from '../routes/movements.routes';
import { errorMiddleware } from '../middleware/error.middleware';
import { aCentimos } from '../utils/money';

const SUFIJO = Date.now();
let n = 0;
const motor = new AccountingEngineController();

function cif(): string {
  const siete = String(1000000 + ((SUFIJO + n++ * 7919) % 8999999)).slice(0, 7);
  return `B${siete}${controlCif(siete).cifra}`;
}

async function empresa(nombre: string): Promise<string> {
  const E = `inmov-${nombre}-${SUFIJO}`;
  await prisma.company.create({ data: { id: E, name: `Inmovilizado ${nombre} SL`, fsBaseUrl: 'http://localhost', fsApiKeyEnc: 'k' } });
  await prisma.legalConfig.create({ data: { companyId: E, denominacion: `Inmovilizado ${nombre}, S.L.`, nif: cif() } });
  await asegurarPlanContableEmpresa(E);
  return E;
}

const lin = (descripcion: string, cantidad: number, precio: number, cuenta: string, extra: Record<string, unknown> = {}) => ({
  descripcion,
  cantidad,
  precioUnitario: precio,
  tipoIva: 21,
  cuenta,
  ...extra,
});
const cuerpo = (supplierId: string, numero: string, fecha: string, lineas: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}) => ({
  proveedor: { id: supplierId },
  numeroFacturaProveedor: numero,
  fechaEmision: fecha,
  tipoGasto: 'COMPRA',
  lineas,
  ...extra,
});
const porCuenta = (lineas: Array<{ accountCode: string; debe: number; haber: number }>) => Object.fromEntries(lineas.map((l) => [l.accountCode, [l.debe, l.haber]]));
const asiento = (id: string) => prisma.journalEntry.findUniqueOrThrow({ where: { id }, include: { lineas: true } });

describe('compra de inmovilizado en Compras (FIS-07)', () => {
  let E: string;
  let prov: string;

  beforeAll(async () => {
    E = await empresa('compra');
    prov = (await proveedoresService.create(E, { nombreFiscal: 'Maquinaria Turia SL', nifCif: cif(), cp: '46001' })).id;
  });

  it('a) torno a la 213 y material a la 600: asiento a la cuenta del activo, creada en el plan, y aviso de Inmovilizado', async () => {
    expect(await prisma.chartOfAccounts.findFirst({ where: { companyId: E, codigo: '213' } })).toBeNull();
    const r = await registrarGasto(E, cuerpo(prov, 'M-1', '2026-11-10', [lin('Torno CNC', 1, 5000, '213'), lin('Material', 1, 1000, '600')]), { contabilizar: 'POSTED' });
    const a = await asiento(r.asientoId);
    const c = porCuenta(a.lineas);
    expect(c).toMatchObject({ '213': [5000, 0], '600': [1000, 0], '472': [1260, 0] });
    const acreedor = a.lineas.find((l) => l.accountCode.startsWith('400'))!;
    expect([acreedor.debe, acreedor.haber]).toEqual([0, 7260]);
    expect(a.lineas.find((l) => l.accountCode === '213')!.accountName).toBe('Maquinaria');
    expect(aCentimos(a.lineas.reduce((s, l) => s + l.debe - l.haber, 0))).toBe(0);
    expect(await prisma.chartOfAccounts.findFirst({ where: { companyId: E, codigo: '213' } })).toMatchObject({ parentCodigo: '21' });
    expect(r.factura.avisos).toEqual(expect.arrayContaining([AVISO_COMPRA_INMOVILIZADO]));
  });

  it('b) y c): portátiles de 1.500 € la unidad (217) y una licencia (206) no son bienes de inversión', async () => {
    const b = await registrarGasto(E, cuerpo(prov, 'M-2', '2026-11-12', [lin('Portátiles', 2, 1500, '217')]), { contabilizar: 'POSTED' });
    expect(porCuenta((await asiento(b.asientoId)).lineas)).toMatchObject({ '217': [3000, 0] });
    const c = await registrarGasto(E, cuerpo(prov, 'M-3', '2026-11-14', [lin('Licencia ERP', 1, 10000, '206')]), { contabilizar: 'POSTED' });
    expect(porCuenta((await asiento(c.asientoId)).lineas)).toMatchObject({ '206': [10000, 0] });
  });

  it('303 del 4T: corrientes en [28]/[29] y el torno en bienes de inversión [30]/[31]', async () => {
    const c = (await calcularModelo303(E, periodoFiscal(2026, '4T'))).casillasOficiales ?? {};
    expect([c['28'], c['29']]).toEqual([14000, 2940]);
    expect([c['30'], c['31']]).toEqual([5000, 1050]);
  });

  it('390 de 2026: [48]/[49] y [50]/[51], y [64] igual a la suma de [45] de los 303', async () => {
    const d = await borrador390(E, 2026);
    expect([d.casillas['48'], d.casillas['49']]).toEqual([14000, 2940]);
    expect([d.casillas['50'], d.casillas['51']]).toEqual([5000, 1050]);
    let s45 = 0;
    for (const t of ['1T', '2T', '3T', '4T']) s45 += aCentimos((await calcularModelo303(E, periodoFiscal(2026, t))).casillasOficiales?.['45'] ?? 0);
    expect(aCentimos(Number(d.casillas['64']))).toBe(s45);
    expect(d.errores).toEqual([]);
  });

  it('d) la misma compra como «Suministros»: 400 en la cuenta de la línea', async () => {
    await expect(
      registrarGasto(E, cuerpo(prov, 'M-4', '2026-11-10', [lin('Torno CNC', 1, 5000, '213')], { tipoGasto: 'SUMINISTROS' }), { contabilizar: 'POSTED' }),
    ).rejects.toMatchObject({ statusCode: 400, details: { campo: 'lineas.0.cuenta' } });
  });

  it('f) el panel no cuenta el inmovilizado como gasto', async () => {
    const a = express();
    a.use(express.json());
    a.use((req, _res, next) => {
      req.user = { userId: 'u-inmov', email: 'u@test.local', roles: ['x'], companies: [E], rolesPorEmpresa: { [E]: ['x'] }, permisosPorEmpresa: { [E]: ['contabilidad:read'] } } as never;
      req.companyId = E;
      next();
    });
    a.use('/movements', movementsRoutes);
    a.use(errorMiddleware);
    const r = await request(a).get('/movements/stats/summary?anio=2026');
    expect(r.body.data).toMatchObject({ gastoFacturas: 1000, inmovilizado: 18000 });
  });

  // Despues de los modelos: al aprobarse, la factura cuenta en el 4T.
  it('e) borrador del lector con una cuenta oficial que aún no está en el plan (218): se aprueba sin «cuenta no encontrada»', async () => {
    expect(await prisma.chartOfAccounts.findFirst({ where: { companyId: E, codigo: '218' } })).toBeNull();
    const r = await registrarGasto(E, cuerpo(prov, 'M-5', '2026-11-20', [lin('Furgoneta', 1, 24000, '218')]), { contabilizar: 'DRAFT' });
    await expect(motor.aprobarAsiento(E, r.asientoId, 'u-inmov')).resolves.toMatchObject({ estado: 'POSTED' });
    expect(await prisma.chartOfAccounts.findFirst({ where: { companyId: E, codigo: '218' } })).toMatchObject({ parentCodigo: '21' });
  });
});

describe('abono ERROR_IVA de un bien de inversión (FIS-07, C2)', () => {
  it('hereda la marca de la original: resta en [31], no en [29]', async () => {
    const E = await empresa('abono');
    const prov = (await proveedoresService.create(E, { nombreFiscal: 'Tornos Turia SL', nifCif: cif(), cp: '46001' })).id;
    const o = await registrarGasto(E, cuerpo(prov, 'T-1', '2026-11-10', [lin('Torno', 1, 5000, '213')]), { contabilizar: 'POSTED' });
    // 500 € de la base iban al 10 % y el proveedor los facturó al 21 %: la cuota baja 55 y la base no cambia.
    await registrarGasto(
      E,
      cuerpo(prov, 'T-1R', '2026-11-20', [lin('Torno', 1, -500, '213'), lin('Torno', 1, 500, '213', { tipoIva: 10 })], {
        rectificativa: { tipo: 'I', causa: 'ERROR_IVA', originales: [{ id: o.factura.id }] },
      }),
      { contabilizar: 'POSTED' },
    );
    const c = (await calcularModelo303(E, periodoFiscal(2026, '4T'))).casillasOficiales ?? {};
    expect([c['30'], c['31']]).toEqual([5000, 995]);
    expect([c['28'] ?? 0, c['29'] ?? 0]).toEqual([0, 0]);
  });
});
