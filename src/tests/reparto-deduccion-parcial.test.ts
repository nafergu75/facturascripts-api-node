/**
 * Bloque 7, D5: UNA función para el reparto de la deducción parcial del IVA en el
 * 303, el 390 y el libro de facturas recibidas (repartoDeduccionParcial).
 *
 * Criterio (docs/CRITERIO_BASE_PARCIAL.md, pendiente de confirmación escrita de la
 * asesoría): con los límites de los arts. 95 y 96 LIVA, base proporcional deducible
 * en las casillas de deducción y base no deducible en la [232] del 390. En la
 * prorrata, base entera y solo se reduce la cuota (la app no la aplica).
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { construirModelo390 } from '../aeat/oficial/modelo390';
import { repartoDeduccionParcial, parteDeducibleCentimos } from '../domain/iva-deducible.model';
import type { FacturaFiscal } from '../domain/impuestos.model';
import { entrada390Desde } from '../services/borradoresAeat.service';
import { agregar303, agregar390 } from '../services/impuestosCalculo.service';
import { periodoFiscal } from '../services/nominas/fiscal';

const ID = { nif: 'b98765431', razonSocial: 'Ifbiosoluciones, S.L.', actividad: 'Comercio al por mayor', presenta347: true };
type Linea = FacturaFiscal['lineas'][number] & { porcentajeDeducible?: number };
const compra = (id: string, lineas: Linea[], extra: Partial<FacturaFiscal> = {}): FacturaFiscal => ({
  idFactura: id,
  tipo: 'compra',
  cifnif: 'B12345678',
  nombreTercero: 'Proveedor, S.L.',
  fecha: '2027-02-10',
  operacion: 'interior',
  lineas,
  ...extra,
});
const casillas303 = (fs: FacturaFiscal[]) => agregar303(fs, periodoFiscal(2027, '1T')).casillasOficiales ?? {};
const k = (c: Record<string, unknown>, n: string) => (c[n] as number | undefined) ?? 0;

describe('repartoDeduccionParcial (céntimos, con signo)', () => {
  it.each([
    // nombre, base, cuota, %, modo, [baseDed, cuotaDed, baseNoDed, cuotaNoDed]
    ['turismo 30.000 + 6.300 al 50 %', 3000000, 630000, 50, 'afectacion', [1500000, 315000, 1500000, 315000]],
    ['renting 1.000 + 210 al 50 %', 100000, 21000, 50, 'afectacion', [50000, 10500, 50000, 10500]],
    ['prorrata al 50 %: base entera, solo se reduce la cuota', 3000000, 630000, 50, 'prorrata', [3000000, 315000, 0, 315000]],
    ['prorrata al 0 %: base entera y nada de cuota', 100000, 21000, 0, 'prorrata', [100000, 0, 0, 21000]],
    ['100 %: todo deducible', 100000, 21000, 100, 'afectacion', [100000, 21000, 0, 0]],
    ['0 %: nada deducible', 10000, 2100, 0, 'afectacion', [0, 0, 10000, 2100]],
    ['redondeo: el céntimo impar va a lo deducible', 1005, 211, 50, 'afectacion', [503, 106, 502, 105]],
    ['abono: simétrico', -1005, -211, 50, 'afectacion', [-503, -106, -502, -105]],
    ['importe mínimo al 1 %', 100, 21, 1, 'afectacion', [1, 0, 99, 21]],
    ['más de 100 se queda en 100', 100000, 21000, 150, 'afectacion', [100000, 21000, 0, 0]],
    ['negativo se queda en 0', 100000, 21000, -5, 'afectacion', [0, 0, 100000, 21000]],
  ] as const)('%s', (_n, base, cuota, pct, modo, [bd, cd, bn, cn]) => {
    const r = repartoDeduccionParcial(base, cuota, pct, modo);
    expect([r.baseDeducibleCentimos, r.cuotaDeducibleCentimos, r.baseNoDeducibleCentimos, r.cuotaNoDeducibleCentimos]).toEqual([bd, cd, bn, cn]);
  });

  it('por defecto es afectación, y nunca se pierde un céntimo (deducible + no deducible = total)', () => {
    expect(repartoDeduccionParcial(3000000, 630000, 50)).toEqual(repartoDeduccionParcial(3000000, 630000, 50, 'afectacion'));
    for (const modo of ['afectacion', 'prorrata'] as const) {
      for (const pct of [0, 1, 33, 50, 67, 99, 100]) {
        for (const [b, c] of [[1, 1], [333, 70], [1005, 211], [-999, -210], [123457, 25926]]) {
          const r = repartoDeduccionParcial(b, c, pct, modo);
          expect(r.baseDeducibleCentimos + r.baseNoDeducibleCentimos).toBe(b);
          expect(r.cuotaDeducibleCentimos + r.cuotaNoDeducibleCentimos).toBe(c);
          // La cuota deducible es la misma en los dos criterios: la de la 472.
          expect(r.cuotaDeducibleCentimos).toBe(parteDeducibleCentimos(c, pct));
        }
      }
    }
  });
});

describe('303 y 390 con la misma función (D5)', () => {
  it('turismo (bien de inversión) 30.000 + 6.300 al 50 %: [613]/[614] = 15.000/3.150 y [232] = 15.000', () => {
    const f = compra('TUR', [{ tipoIva: 21, base: 30000, cuota: 6300, porcentajeDeducible: 50, inversion: true }]);
    const r = repartoDeduccionParcial(3000000, 630000, 50);
    const c = casillas303([f]);
    expect([k(c, '30'), k(c, '31')]).toEqual([r.baseDeducibleCentimos / 100, r.cuotaDeducibleCentimos / 100]);
    const d = construirModelo390(entrada390Desde([f], 2027, ID).entrada);
    expect([d.casillas['613'], d.casillas['614'], d.casillas['232']]).toEqual([15000, 3150, 15000]);
    expect(d.casillas['232']).toBe(r.baseNoDeducibleCentimos / 100);
    expect([k(d.casillas, '605'), k(d.casillas, '606')]).toEqual([0, 0]);
  });

  it('renting del turismo (gasto corriente) al 50 %: [605]/[606] con la base proporcional y el resto en [232]', () => {
    const f = compra('REN', [{ tipoIva: 21, base: 1000, cuota: 210, porcentajeDeducible: 50 }], { tipoGasto: 'SERVICIO' } as Partial<FacturaFiscal>);
    const c = casillas303([f]);
    expect([k(c, '28'), k(c, '29'), k(c, '30'), k(c, '31')]).toEqual([500, 105, 0, 0]);
    const d = construirModelo390(entrada390Desde([f], 2027, ID).entrada);
    expect([d.casillas['605'], d.casillas['606'], d.casillas['232']]).toEqual([500, 105, 500]);
    expect([k(d.casillas, '613'), k(d.casillas, '614')]).toEqual([0, 0]);
    // Pantalla del 303 y resumen del 390: lo mismo.
    expect(agregar303([f], periodoFiscal(2027, '1T')).ivaDeducible).toEqual([{ tipo: 21, base: 500, cuota: 105 }]);
    expect(agregar390([f], 2027).resumenDeducible).toEqual([{ tipo: 21, base: 500, cuota: 105 }]);
  });

  it('doce cuotas de renting y el turismo en el mismo año: cada uno en su casilla y la [232] suma las dos bases no deducibles', () => {
    const cuotas = Array.from({ length: 12 }, (_, i) =>
      compra(`REN${i}`, [{ tipoIva: 21, base: 333.33, cuota: 70, porcentajeDeducible: 50 }], { fecha: `2027-${String(i + 1).padStart(2, '0')}-10` }),
    );
    const turismo = compra('TUR', [{ tipoIva: 21, base: 30000, cuota: 6300, porcentajeDeducible: 50, inversion: true }]);
    const d = construirModelo390(entrada390Desde([...cuotas, turismo], 2027, ID).entrada);
    const r = repartoDeduccionParcial(33333, 7000, 50);
    expect(d.casillas['605']).toBeCloseTo((12 * r.baseDeducibleCentimos) / 100, 2);
    expect(d.casillas['606']).toBeCloseTo((12 * r.cuotaDeducibleCentimos) / 100, 2);
    expect([d.casillas['613'], d.casillas['614']]).toEqual([15000, 3150]);
    expect(d.casillas['232']).toBeCloseTo(15000 + (12 * r.baseNoDeducibleCentimos) / 100, 2);
  });
});

describe('una sola función: nadie reparte por su cuenta (D5)', () => {
  const leer = (f: string) => readFileSync(join(__dirname, '..', f), 'utf8');
  it.each(['services/impuestosCalculo.service.ts', 'services/borradoresAeat.service.ts', 'services/tax-documents.service.ts'])(
    '%s usa repartoDeduccionParcial y no las primitivas',
    (fichero) => {
      const codigo = leer(fichero);
      expect(codigo).toMatch(/repartoDeduccionParcial\(/);
      // Fuera de comentarios, ni parteDeducibleCentimos ni parteNoDeducibleCentimos.
      const sinComentarios = codigo.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
      expect(sinComentarios).not.toMatch(/parte(No)?DeducibleCentimos/);
    },
  );

  it('ningún cálculo de la app pide el modo prorrata', () => {
    for (const f of ['services/impuestosCalculo.service.ts', 'services/borradoresAeat.service.ts', 'services/tax-documents.service.ts', 'services/expense-invoices.service.ts']) {
      expect(leer(f)).not.toMatch(/'prorrata'\s*\)/);
    }
  });

  it('el criterio está escrito y dice que falta la confirmación de la asesoría', () => {
    const doc = readFileSync(join(__dirname, '..', '..', 'docs', 'CRITERIO_BASE_PARCIAL.md'), 'utf8');
    expect(doc).toContain('pendiente de confirmación escrita de la asesoría');
    expect(doc).toContain('repartoDeduccionParcial');
    expect(doc).toContain('[232]');
  });
});
