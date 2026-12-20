/**
 * FIS-05: una compra de 2026 a una ficha con el pais de la UE en ISO-2 ('DE')
 * ahora es intracomunitaria. Los 303 (y el 349) ya presentados de esos
 * periodos no la llevan: el 303 calculado y el 390 del ejercicio lo avisan, y
 * el 390 sigue cuadrando con los resultados de los 303 presentados.
 */
import { construirModelo390 } from '../aeat/oficial/modelo390';
import { entrada390Desde } from '../services/borradoresAeat.service';
import { agregar303, AVISO_303_RECUPERADAS_ISO2, AVISO_390_RECUPERADAS_ISO2 } from '../services/impuestosCalculo.service';
import { periodoFiscal } from '../services/nominas/fiscal';
import type { FacturaFiscal } from '../domain/impuestos.model';

const ID = { nif: 'b98765431', razonSocial: 'Ifbiosoluciones, S.L.', actividad: 'Comercio al por mayor', presenta347: true };

const venta: FacturaFiscal = {
  idFactura: 'V1',
  tipo: 'venta',
  cifnif: 'B12345674',
  nombreTercero: 'Cliente',
  fecha: '2026-02-15',
  operacion: 'interior',
  tipoOperacion: 'NACIONAL',
  lineas: [{ tipoIva: 21, base: 10000, cuota: 2100 }],
};
// La compra a la ficha 'DE' tal como la da hoy obtenerFacturasFiscales (clasificarCompra de 2026).
const compraDe: FacturaFiscal = {
  idFactura: 'DE-1',
  tipo: 'compra',
  cifnif: 'DE123456789',
  nombreTercero: 'Müller GmbH',
  fecha: '2026-02-20',
  operacion: 'intracomunitaria',
  recuperadaIso2: true,
  tipoGasto: 'COMPRA',
  lineas: [{ tipoIva: 0, base: 2000, cuota: 0 }],
};

describe('FIS-05: avisos de las compras a fichas de la UE en ISO-2 antes de 2027', () => {
  it('el 303 calculado del trimestre lo avisa; sin esa compra, no', () => {
    const con = agregar303([venta, compraDe], periodoFiscal(2026, '1T'));
    expect(con.advertencias).toContain(AVISO_303_RECUPERADAS_ISO2);
    expect([con.casillasOficiales?.['10'], con.casillasOficiales?.['11'], con.casillasOficiales?.['37']]).toEqual([2000, 420, 420]);
    const sin = agregar303([venta, { ...compraDe, recuperadaIso2: undefined }], periodoFiscal(2026, '1T'));
    expect(sin.advertencias).not.toContain(AVISO_303_RECUPERADAS_ISO2);
    // Otro trimestre sin esa compra: sin aviso.
    expect(agregar303([venta, compraDe], periodoFiscal(2026, '2T')).advertencias ?? []).not.toContain(AVISO_303_RECUPERADAS_ISO2);
  });

  it('el 390 con el 303 del 1T presentado sin la compra: aviso y el resultado [86] sigue cuadrando', () => {
    // El 1T se presento con 2.100 (sin la autoliquidacion, que es neutra si es deducible).
    const resultados303 = { periodos: ['1T', '2T', '3T', '4T'], resultados: [2100, 0, 0, 0], avisos: [] };
    const { entrada, advertencias } = entrada390Desde([venta, compraDe], 2026, ID, { resultados303 });
    expect(advertencias).toContain(AVISO_390_RECUPERADAS_ISO2);
    const d = construirModelo390(entrada);
    expect(d.errores).toEqual([]);
    expect(d.advertencias.some((a) => /no cuadra con los 303/.test(a))).toBe(false);
    expect(d.casillas['86']).toBe(2100);
  });

  it('el 390 sin compras recuperadas no lleva el aviso', () => {
    const { advertencias } = entrada390Desde([venta, { ...compraDe, recuperadaIso2: undefined }], 2026, ID);
    expect(advertencias).not.toContain(AVISO_390_RECUPERADAS_ISO2);
  });
});
