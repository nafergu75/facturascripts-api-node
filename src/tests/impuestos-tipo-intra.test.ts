/**
 * FIS-06: tipo de la adquisicion intracomunitaria. La factura indica el tipo al
 * que la empresa autoliquida (ExpenseInvoice.tipoIvaIntra: 4, 10 o 21); sin el,
 * el 21 % de siempre. Las lineas siguen al 0 % y sin cuota.
 */
import {
  agregar303,
  autoliquidacionPorTipo,
  avisoIntraSinCuota,
  cuotaAutoliquidadaCentimos,
  tipoAutoliquidado,
} from '../services/impuestosCalculo.service';
import { entrada390Desde } from '../services/borradoresAeat.service';
import { comprobarTipoIntra } from '../services/expense-invoices.service';
import { periodoFiscal } from '../services/nominas/fiscal';
import type { FacturaFiscal } from '../domain/impuestos.model';

const ID = { nif: 'b98765431', razonSocial: 'Ifbiosoluciones, S.L.', actividad: 'Comercio al por mayor', presenta347: true };

const compraIntra = (tipoAutoliquidacion?: number): FacturaFiscal => ({
  idFactura: 'IT-1',
  tipo: 'compra',
  cifnif: 'IT12345678901',
  nombreTercero: 'Rossi SpA',
  fecha: '2027-02-10',
  operacion: 'intracomunitaria',
  tipoGasto: 'COMPRA',
  lineas: [{ tipoIva: 0, base: 1000, cuota: 0, ...(tipoAutoliquidacion ? { tipoAutoliquidacion } : {}) }],
});

describe('tipo de la adquisición intracomunitaria (FIS-06)', () => {
  it('tipoAutoliquidado: el de la línea, si no el de la factura, si no el 21 %', () => {
    expect(tipoAutoliquidado({ tipoIva: 0, tipoAutoliquidacion: 10 })).toBe(10);
    expect(tipoAutoliquidado({ tipoIva: 0 })).toBe(21);
    expect(tipoAutoliquidado({ tipoIva: 0, tipoAutoliquidacion: null })).toBe(21);
    expect(tipoAutoliquidado({ tipoIva: 4, tipoAutoliquidacion: 10 })).toBe(4);
  });

  it('cuotaAutoliquidadaCentimos y autoliquidacionPorTipo usan ese tipo (también en negativo)', () => {
    expect(cuotaAutoliquidadaCentimos({ tipoIva: 0, base: 1000, cuota: 0, tipoAutoliquidacion: 10 })).toBe(10000);
    expect(cuotaAutoliquidadaCentimos({ tipoIva: 0, base: -1000, cuota: 0, tipoAutoliquidacion: 4 })).toBe(-4000);
    expect(
      autoliquidacionPorTipo([
        { tipoIva: 0, baseLine: 1000, ivaImporte: 0, tipoAutoliquidacion: 10 },
        { tipoIva: 0, baseLine: 100.05, ivaImporte: 0 },
      ]),
    ).toEqual([
      { tipoIva: 10, base: 1000, cuota: 100 },
      { tipoIva: 21, base: 100.05, cuota: 21.01 },
    ]);
  });

  it('303 de 2027: [10]/[11] y [36]/[37] al 10 %, [46] = 0 y sin el aviso de «sin IVA en la factura»', () => {
    const m = agregar303([compraIntra(10)], periodoFiscal(2027, '1T'));
    expect(m.casillasOficiales).toMatchObject({ '10': 1000, '11': 100, '36': 1000, '37': 100 });
    expect(m.casillasOficiales?.['46'] ?? 0).toBe(0);
    expect((m.advertencias ?? []).some((a) => /sin IVA en la factura/.test(a))).toBe(false);
    // Sin tipo indicado: al 21 % y con el aviso de siempre.
    const sin = agregar303([compraIntra()], periodoFiscal(2027, '1T'));
    expect(sin.casillasOficiales).toMatchObject({ '11': 210, '37': 210 });
    expect((sin.advertencias ?? []).some((a) => /sin IVA en la factura \(base 1\.000,00 €\)/.test(a))).toBe(true);
  });

  it('390 de 2027: la autoliquidada al 10 % con base 1.000 y cuota 100, ninguna al 21 %, sin aviso', () => {
    const { entrada, advertencias } = entrada390Desde([compraIntra(10)], 2027, ID);
    expect(entrada.adquisicionesIntraBienes).toEqual([{ tipo: 10, base: 1000, cuota: 100 }]);
    expect(entrada.deducibleIntraBienes).toEqual([{ tipo: 10, base: 1000, cuota: 100 }]);
    expect(advertencias.some((a) => /sin IVA en la factura/.test(a))).toBe(false);
  });

  it('avisoIntraSinCuota ya no pide algo imposible («ponlo en la factura»)', () => {
    const t = avisoIntraSinCuota(100000);
    expect(t).toContain('indícalo en la factura');
    expect(t).not.toContain('ponlo en la factura');
    expect(t).toMatch(/^Hay compras a proveedores de otros países de la UE sin IVA en la factura \(base 1\.000,00 €\)/);
  });
});

describe('comprobarTipoIntra (FIS-06)', () => {
  const campo = (f: () => void): string | undefined => {
    try {
      f();
    } catch (e) {
      const x = e as { statusCode?: number; details?: { campo?: string } };
      expect(x.statusCode).toBe(400);
      return x.details?.campo;
    }
    return undefined;
  };

  it('solo en compras a proveedores de otros países de la UE, de una empresa española', () => {
    expect(campo(() => comprobarTipoIntra(10, { fechaContable: '2027-02-10', pais: 'IT', nif: 'IT12345678901' }))).toBeUndefined();
    expect(campo(() => comprobarTipoIntra(10, { fechaContable: '2026-11-15', pais: 'DE', nif: 'DE123456789' }))).toBeUndefined();
    expect(campo(() => comprobarTipoIntra(10, { fechaContable: '2027-02-10', pais: 'US', nif: '1' }))).toBe('tipoIvaIntra');
    expect(campo(() => comprobarTipoIntra(10, { fechaContable: '2027-02-10', pais: 'ES', nif: 'B12345678' }))).toBe('tipoIvaIntra');
    expect(campo(() => comprobarTipoIntra(10, { fechaContable: '2027-02-10', pais: 'IT', nif: 'IT12345678901', empresaEspanola: false }))).toBe('tipoIvaIntra');
    expect(campo(() => comprobarTipoIntra(null, { fechaContable: '2027-02-10', pais: 'US', nif: '1' }))).toBeUndefined();
  });
});
