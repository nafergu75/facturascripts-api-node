// ARI-06: los contextos del XBRL (instante del balance y periodo de la PyG) salen
// de las fechas del ejercicio (fechaInicio/fechaFin), no del año natural fijo.
//
// El XML de un ejercicio natural 2026 tiene que seguir saliendo IDENTICO byte a
// byte: los ficheros de fixtures/xbrl se generaron con el codigo de antes del
// cambio y no se deben regenerar.
import { readFileSync } from 'fs';
import { join } from 'path';
import { saldosDelEjercicio } from '../services/contabilidadDatos.service';
import { generarXbrl } from '../services/xbrl.service';
import { ASIENTOS_XBRL } from './xbrl-fechas-ejercicio.datos';

const saldos = saldosDelEjercicio(ASIENTOS_XBRL, 2026);
const saldosAnterior = saldosDelEjercicio(ASIENTOS_XBRL, 2025);
const referencia = (modelo: 'PYME' | 'ABREVIADO') =>
  readFileSync(join(__dirname, 'fixtures', 'xbrl', `natural-2026-${modelo.toLowerCase()}.xbrl`), 'utf8');

/** Periodo de un contexto: el texto entre <xbrli:period> y </xbrli:period>. */
function periodo(xml: string, id: string): string {
  const m = new RegExp(`<xbrli:context id="${id}">[\\s\\S]*?<xbrli:period>([\\s\\S]*?)</xbrli:period>`).exec(xml);
  if (!m) throw new Error(`sin contexto ${id}`);
  return m[1].replace(/\s+/g, ' ').trim();
}

describe('XBRL: fechas del ejercicio (ARI-06)', () => {
  it.each(['PYME', 'ABREVIADO'] as const)('ejercicio natural 2026 (%s): identico byte a byte al de referencia', (modelo) => {
    const { xml } = generarXbrl({
      modelo,
      ejercicio: 2026,
      nif: 'B12345678',
      fechaInicio: '2026-01-01',
      fechaFin: '2026-12-31',
      saldos,
      saldosAnterior,
    });
    expect(Buffer.from(xml, 'utf8').equals(Buffer.from(referencia(modelo), 'utf8'))).toBe(true);
  });

  it('sin fechas (llamadas antiguas) sigue saliendo el de año natural', () => {
    const { xml } = generarXbrl({ modelo: 'PYME', ejercicio: 2026, nif: 'B12345678', saldos, saldosAnterior });
    expect(xml).toBe(referencia('PYME'));
  });

  it('ejercicio partido 01-07-2026 a 30-06-2027: contextos con sus fechas y las del ejercicio anterior', () => {
    const { xml } = generarXbrl({
      modelo: 'ABREVIADO',
      ejercicio: 2027,
      nif: 'B12345678',
      fechaInicio: '2026-07-01',
      fechaFin: '2027-06-30',
      saldos,
      saldosAnterior,
    });
    expect(periodo(xml, 'Y2027_Balance')).toBe('<xbrli:instant>2027-06-30</xbrli:instant>');
    expect(periodo(xml, 'Y2026_Balance')).toBe('<xbrli:instant>2026-06-30</xbrli:instant>');
    expect(periodo(xml, 'Y2027_PYG')).toBe('<xbrli:startDate>2026-07-01</xbrli:startDate> <xbrli:endDate>2027-06-30</xbrli:endDate>');
    expect(periodo(xml, 'Y2026_PYG')).toBe('<xbrli:startDate>2025-07-01</xbrli:startDate> <xbrli:endDate>2026-06-30</xbrli:endDate>');
    expect(xml).not.toContain('-12-31<');
    expect(xml).not.toContain('-01-01<');
  });

  it('fechas no validas: se ignoran y se usa el año natural', () => {
    const { xml } = generarXbrl({ modelo: 'PYME', ejercicio: 2026, nif: 'B12345678', fechaInicio: '', fechaFin: '30/06/2026', saldos, saldosAnterior });
    expect(xml).toBe(referencia('PYME'));
  });
});
