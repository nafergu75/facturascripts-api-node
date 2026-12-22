/**
 * MC-11: la app contabiliza en la moneda de la contabilidad (el euro en una
 * empresa española) y no calcula diferencias de cambio. Al registrar una
 * factura de gasto o dar de alta una cuenta bancaria en otra moneda, se
 * registra igual pero la respuesta lleva un aviso (no se bloquea):
 *  - factura de gasto: campo `moneda` opcional (no se guarda); alta y corrección;
 *  - cuenta bancaria: campo `moneda` opcional; la cuenta sigue en la moneda de
 *    la contabilidad (como hasta ahora) y la respuesta lleva `avisos`;
 *  - una moneda mal escrita es un 400 con campo 'moneda'.
 *
 * Necesita MySQL.
 */
import { describe, it, expect, beforeAll } from '@jest/globals';
import type { Request, Response } from 'express';
import { prisma } from '../config/database';
import { controlCif } from '../utils/nif';
import { proveedoresService } from '../services/proveedores.service';
import { registrarGasto, editarGasto } from '../services/expense-invoices.service';
import { asegurarPlanContableEmpresa } from '../services/chart-of-accounts.service';
import { treasuryService } from '../services/treasury.service';
import { bancosController } from '../controllers/bancos.controller';
import { avisoMonedaGasto, avisoMonedaCuentaBancaria } from '../domain/divisas';

const SUFIJO = Date.now();
let n = 0;

function cif(): string {
  const siete = String(1000000 + ((SUFIJO + n++ * 7919) % 8999999)).slice(0, 7);
  return `B${siete}${controlCif(siete).cifra}`;
}

/** IBAN español sintetico con sus digitos de control. */
function ibanEs(cuenta: string): string {
  const bban = `21000418${cuenta.padStart(12, '0')}`;
  const num = `${bban}142800`; // E=14, S=28, 00
  let resto = 0;
  for (const c of num) resto = (resto * 10 + Number(c)) % 97;
  return `ES${String(98 - resto).padStart(2, '0')}${bban}`;
}

async function empresa(nombre: string): Promise<string> {
  const E = `mc11-${nombre}-${SUFIJO}`;
  await prisma.company.create({ data: { id: E, name: `Divisa ${nombre} SL`, fsBaseUrl: 'http://localhost', fsApiKeyEnc: 'k' } });
  await prisma.legalConfig.create({ data: { companyId: E, denominacion: `Divisa ${nombre}, S.L.`, nif: cif() } });
  await asegurarPlanContableEmpresa(E);
  return E;
}

const cuerpo = (supplierId: string, numero: string, extra: Record<string, unknown> = {}) => ({
  proveedor: { id: supplierId },
  numeroFacturaProveedor: numero,
  fechaEmision: '2026-11-10',
  tipoGasto: 'SERVICIO_PROFESIONAL',
  lineas: [{ descripcion: 'Licencia anual', cantidad: 1, precioUnitario: 100, tipoIva: 21 }],
  ...extra,
});

const AVISO_USD = avisoMonedaGasto('USD', 'EUR')[0];

describe('MC-11: aviso de moneda distinta de la de la contabilidad', () => {
  let E: string;
  let prov: string;

  beforeAll(async () => {
    E = await empresa('gasto');
    prov = (await proveedoresService.create(E, { nombreFiscal: 'Software Turia SL', nifCif: cif(), cp: '46001' })).id;
  });

  it('el texto explica que se contabiliza en euros y que las diferencias de cambio van a mano', () => {
    expect(AVISO_USD).toMatch(/USD/);
    expect(AVISO_USD).toMatch(/EUR/);
    expect(AVISO_USD).toMatch(/diferencias de cambio/);
    expect(avisoMonedaGasto('EUR', 'EUR')).toEqual([]);
    expect(avisoMonedaGasto(undefined, 'EUR')).toEqual([]);
    expect(avisoMonedaCuentaBancaria('eur', 'EUR')).toEqual([]);
    expect(avisoMonedaCuentaBancaria('gbp', 'EUR')[0]).toMatch(/GBP/);
  });

  it('factura de gasto en USD: se registra igual (importes tal cual) y la respuesta lleva el aviso', async () => {
    const r = await registrarGasto(E, cuerpo(prov, 'USD-1', { moneda: 'usd' }), { contabilizar: 'POSTED' });
    expect(r.factura.avisos).toEqual(expect.arrayContaining([AVISO_USD]));
    expect(Number(r.factura.baseTotal)).toBe(100);
    const f = await prisma.expenseInvoice.findUniqueOrThrow({ where: { id: r.factura.id } });
    expect(f.estado).toBe('ACCOUNTED');
  });

  it('en euros o sin moneda: sin aviso de moneda', async () => {
    const a = await registrarGasto(E, cuerpo(prov, 'EUR-1', { moneda: 'EUR' }), { contabilizar: 'POSTED' });
    const b = await registrarGasto(E, cuerpo(prov, 'EUR-2'), { contabilizar: 'POSTED' });
    expect(a.factura.avisos ?? []).not.toEqual(expect.arrayContaining([expect.stringMatching(/diferencias de cambio/)]));
    expect(b.factura.avisos ?? []).not.toEqual(expect.arrayContaining([expect.stringMatching(/diferencias de cambio/)]));
  });

  it('una moneda mal escrita es un 400 con campo moneda (no se registra)', async () => {
    await expect(registrarGasto(E, cuerpo(prov, 'MAL-1', { moneda: 'dolares' }), { contabilizar: 'POSTED' })).rejects.toMatchObject({
      statusCode: 400,
      details: expect.objectContaining({ campo: 'moneda' }),
    });
  });

  it('al corregir una factura indicando otra moneda, tambien avisa', async () => {
    const r = await registrarGasto(E, cuerpo(prov, 'COR-1'), { contabilizar: 'POSTED' });
    const d = await editarGasto(E, r.factura.id, cuerpo(prov, 'COR-1', { moneda: 'GBP' }), {});
    expect(d.avisos).toEqual(expect.arrayContaining([avisoMonedaGasto('GBP', 'EUR')[0]]));
  });

  it('cuenta bancaria en GBP: se da de alta en EUR (como hasta ahora) y la respuesta lleva el aviso', async () => {
    const c = await treasuryService.crearCuentaBancaria(E, { iban: ibanEs('1'), subcuentaCodigo: '57200101', moneda: 'GBP' });
    expect(c.moneda).toBe('EUR');
    expect(c.avisos).toEqual(avisoMonedaCuentaBancaria('GBP', 'EUR'));
    const sinAviso = await treasuryService.crearCuentaBancaria(E, { iban: ibanEs('2'), subcuentaCodigo: '57200102', moneda: 'EUR' });
    expect(sinAviso.avisos).toBeUndefined();
    await expect(treasuryService.crearCuentaBancaria(E, { iban: ibanEs('3'), subcuentaCodigo: '57200103', moneda: 'libras' })).rejects.toMatchObject({
      statusCode: 400,
      details: { campo: 'moneda' },
    });
  });

  it('POST /bancos/cuentas tambien pasa la moneda y devuelve el aviso', async () => {
    const enviado: { status?: number; body?: { data?: { avisos?: string[] } } } = {};
    const req = { companyId: E, body: { iban: ibanEs('4'), subcuentaCodigo: '57200104', moneda: 'USD' } } as unknown as Request;
    await new Promise<void>((resolve, reject) => {
      const res = {
        status(s: number) {
          enviado.status = s;
          return this;
        },
        json(b: unknown) {
          enviado.body = b as typeof enviado.body;
          resolve();
          return this;
        },
      } as unknown as Response;
      bancosController.crearCuenta(req, res, (e?: unknown) => reject(e ?? new Error('next() sin respuesta')));
    });
    expect(enviado.status).toBe(201);
    expect(enviado.body?.data?.avisos).toEqual(avisoMonedaCuentaBancaria('USD', 'EUR'));
  });
});
