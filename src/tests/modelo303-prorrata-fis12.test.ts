/**
 * FIS-12: con ventas exentas sin derecho a deducción (E1/E6) el 303 deduce el
 * IVA soportado al 100 % (la app no aplica la prorrata). Si la prorrata que
 * resulta de esas ventas baja del 100 %, el 303 no da fichero y dice lo mismo
 * que el 390 en ese caso. Si la prorrata redondea al 100 %, sale como siempre.
 */
import { agregar303 } from '../services/impuestosCalculo.service';
import { ficheroBorrador303, montarBorrador303, type ContextoEmpresa303 } from '../services/modelo303.service';
import { AVISO_PRORRATA_NO_APLICADA } from '../aeat/oficial/modelo390';
import type { FacturaFiscal, PeriodoFiscal } from '../domain/impuestos.model';

const T2: PeriodoFiscal = { ejercicio: 2026, periodo: '2T', tipo: 'trimestral', fechaInicio: '2026-04-01', fechaFin: '2026-06-30' };
const EMPRESA: ContextoEmpresa303 = { nif: 'B12345674', razonSocial: 'Ejemplo, S.L.', redeme: false, sii: false, criterioCaja: false, iban: 'ES9121000418450200051332' };
const TEXTO_390 =
  'Hay operaciones exentas sin derecho a deducción, así que habría que aplicar la prorrata. La app no la aplica (ni en los 303 ni en el 390): el IVA deducible de la página 3 va al 100 % y no casaría con la prorrata de la página 7. Revisa con tu asesor si esas operaciones cuentan para la prorrata y, si es así, presenta el 390 desde el formulario de la sede.';

const factura = (id: string, tipo: 'venta' | 'compra', base: number, tipoIva: number, extra: Partial<FacturaFiscal> = {}): FacturaFiscal => ({
  idFactura: id,
  tipo,
  cifnif: tipo === 'venta' ? 'B11111119' : 'B22222228',
  nombreTercero: tipo === 'venta' ? 'Cliente' : 'Proveedor',
  fecha: '2026-05-10',
  operacion: 'interior',
  lineas: [{ tipoIva, base, cuota: Math.round(base * tipoIva) / 100 }],
  ...extra,
});
const exenta = (id: string, causa: 'E1' | 'E6', base: number) =>
  factura(id, 'venta', base, 0, { tipoOperacion: 'EXENTA', causaExencion: causa });

const borrador = (facturas: FacturaFiscal[]) => montarBorrador303(agregar303(facturas, T2), EMPRESA);

describe('FIS-12: 303 con exentas sin derecho a deducción y prorrata', () => {
  it('el texto compartido es el mismo, literal, que el del 390', () => {
    expect(AVISO_PRORRATA_NO_APLICADA).toBe(TEXTO_390);
  });

  it.each(['E1', 'E6'] as const)('con %s y prorrata < 100 % no hay fichero y sale el texto del 390', (causa) => {
    // 6.000 con derecho + 4.000 exentas = prorrata del 60 %.
    const b = borrador([factura('V1', 'venta', 6000, 21), exenta('V2', causa, 4000), factura('C1', 'compra', 2000, 21)]);
    expect(b.errores).toContain(TEXTO_390);
    expect(() => ficheroBorrador303(b, { versionPrograma: '0100', nifEmpresaDesarrollo: '' })).toThrow(TEXTO_390);
  });

  it('si la prorrata redondea al 100 % (exentas mínimas) el fichero sale como hasta ahora', () => {
    // 100.000 con derecho + 100 exentas: 99,9 % -> 100 % (redondeo al entero superior, como el 390 [118]).
    const b = borrador([factura('V1', 'venta', 100000, 21), exenta('V2', 'E1', 100), factura('C1', 'compra', 2000, 21)]);
    expect(b.errores).toEqual([]);
    expect(b.errores).not.toContain(TEXTO_390);
    expect(ficheroBorrador303(b, { versionPrograma: '0100', nifEmpresaDesarrollo: '' }).length).toBeGreaterThan(0);
  });

  it('sin exentas sin derecho a deducción (prorrata 100 %) el fichero sale como hasta ahora', () => {
    const b = borrador([factura('V1', 'venta', 6000, 21), factura('C1', 'compra', 2000, 21)]);
    expect(b.errores).toEqual([]);
    expect(ficheroBorrador303(b, { versionPrograma: '0100', nifEmpresaDesarrollo: '' }).length).toBeGreaterThan(0);
  });
});
