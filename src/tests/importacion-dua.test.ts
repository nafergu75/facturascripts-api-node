/**
 * DUA de importación (VFIS-N1), sin BD: el asiento y el libro de IVA llevan la
 * base del DUA y su cuota, sin gasto ni autoliquidación aunque el acreedor sea
 * de la UE; el 303 y el 390 llevan el DUA a [32]/[33] y a «importaciones».
 */
jest.mock('../config/database', () => ({ prisma: {} }));

import { describe, it, expect } from '@jest/globals';
import { datosContablesGasto } from '../services/expense-invoices.service';
import { agregar303, avisoFueraUeSinCuota } from '../services/impuestosCalculo.service';
import { entrada390Desde } from '../services/borradoresAeat.service';
import { periodoFiscal } from '../services/nominas/fiscal';
import type { FacturaFiscal } from '../domain/impuestos.model';

const dua = () => ({
  id: 'g1',
  importacionDua: true,
  tipoGasto: 'COMPRA',
  baseTotal: 0,
  ivaTotal: 262.5,
  tipoIva: 21,
  retencionTotal: 0,
  tipoRetencion: 0,
  totalFactura: 262.5,
  fechaEmision: '2027-02-10',
  fechaRegistro: null,
  numeroCompleto: 'G-7',
  numeroFacturaProveedor: '27ES00281110012345',
  tipoIvaIsp: null,
  lineas: [{ tipoIva: 21, baseLine: 0, ivaImporte: 262.5, tipoRetencion: 0, retencionImporte: 0, accountCode: null, baseImportacion: 1250 }],
});

describe('asiento y libro de IVA de un DUA (VFIS-N1)', () => {
  it.each([
    ['alemán', { id: 's', nifCif: 'DE123456789', nombreFiscal: 'Spedition GmbH', pais: 'DE' }],
    ['español', { id: 's', nifCif: 'B12345674', nombreFiscal: 'Tránsitos SL', pais: 'ES' }],
  ])('con acreedor %s: base del DUA en el libro, sin gasto ni autoliquidación', (_n, s) => {
    const d = datosContablesGasto(dua() as never, s, { estadoAsiento: 'POSTED' });
    expect(d.desgloseIva).toEqual([{ tipoIva: 21, base: 1250, cuota: 262.5 }]);
    expect(d.baseTotal).toBe(0);
    expect(d.totalFactura).toBe(262.5);
    expect(d.autoliquidacion).toBeUndefined();
    expect(d.gastoPorCuenta ?? []).toEqual([]);
    expect(d.observacionesLibroIva).toBe('Importación (DUA)');
  });
});

const T1 = periodoFiscal(2027, '1T');
const compraDua: FacturaFiscal = {
  idFactura: 'g1',
  tipo: 'compra',
  cifnif: 'B12345674',
  nombreTercero: 'Tránsitos SL',
  fecha: '2027-02-10',
  operacion: 'exportacion',
  importacion: true,
  tipoGasto: 'COMPRA',
  lineas: [{ tipoIva: 21, base: 1250, cuota: 262.5 }],
};

describe('el DUA en los modelos (fija la ruta, VFIS-N1)', () => {
  it('303: [32]/[33] con la base y la cuota del DUA, y sin el aviso de fuera de la UE', () => {
    const m = agregar303([compraDua], T1);
    const c = m.casillasOficiales ?? {};
    expect(c['32']).toBe(1250);
    expect(c['33']).toBe(262.5);
    expect(c['28'] ?? 0).toBe(0);
    expect(c['29'] ?? 0).toBe(0);
    expect((m.advertencias ?? []).some((a) => a.startsWith(avisoFueraUeSinCuota(1).slice(0, 40)))).toBe(false);
  });

  it('390: va a importaciones y no al deducible interior', () => {
    const { entrada } = entrada390Desde([compraDua], 2027, { nif: 'B00000000', razonSocial: 'X' } as never);
    expect(entrada.importaciones).toEqual([{ tipo: 21, base: 1250, cuota: 262.5 }]);
    expect(entrada.deducibleInterior.some((x) => x.tipo === 21 && x.base !== 0)).toBe(false);
  });
});
