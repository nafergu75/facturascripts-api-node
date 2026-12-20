/**
 * Test "dorado" del 390 de 2026 (FIS-03): el fichero se compara campo a campo
 * con la tabla del diseño de registro OFICIAL vers. 1.00 del ejercicio 2026 y
 * siguientes (src/domain/aeat/dr390-2026.json, copiada de dr390e2026.xlsx).
 * Cambian tres páginas respecto a la v1.02 de 2025: la 01000 (marca nueva de
 * carburantes en la 133, el resto sube una posición), la 06000 (casilla [112]
 * en los bloques 7 y 8) y la 07000 (CNAE de 4). El 390 de 2025 sigue con la
 * v1.02 (aeat-390-dorado.test.ts no cambia).
 */
import dr390e2026 from '../domain/aeat/dr390-2026.json';
import dr390v102 from '../domain/aeat/dr390-v102.json';
import { construirModelo390, type Entrada390 } from '../aeat/oficial/modelo390';
import { validarRegistro, type PaginaOficial } from '../aeat/oficial/diseno';

const PAGINAS_2026 = (dr390e2026 as any).paginas as Record<string, PaginaOficial>;
const PAGINAS_2025 = (dr390v102 as any).paginas as Record<string, PaginaOficial>;
const campo = (linea: string, pos: number, len: number) => linea.slice(pos - 1, pos - 1 + len);
const imp17 = (euros: number) => String(Math.round(Math.abs(euros) * 100)).padStart(17, '0');
const CERO17 = '0'.repeat(17);

const entrada = (ejercicio: number, extra: Partial<Entrada390> = {}): Entrada390 => ({
  ejercicio,
  identificacion: { nif: 'B98765431', razonSocial: 'Ifbiosoluciones, S.L.', actividad: 'Comercio al por mayor', claveActividad: 'A01', epigrafeIae: '6151', presenta347: true },
  devengado: [{ tipo: 21, base: 10000, cuota: 2100 }],
  adquisicionesIntraBienes: [],
  adquisicionesIntraServicios: [],
  deducibleInterior: [{ tipo: 21, base: 4000, cuota: 840 }],
  volumen: { regimenGeneral: 10000, intracomunitarias: 0, exportacionesYExentasConDeduccion: 0, exentasSinDeduccion: 0, noSujetas: 0, isp: 0, total: 10000 },
  resultadosTrimestrales: [1260, 0, 0, 0],
  ...extra,
});

const pagina = (d: ReturnType<typeof construirModelo390>, codigo: string) => d.paginas.find((p) => p.codigo === codigo)!.linea;
const avisosDiseno = (d: ReturnType<typeof construirModelo390>) => d.advertencias.filter((a) => /diseño/i.test(a));

describe('390 dorado 2026: tabla del diseño oficial vers. 1.00', () => {
  it('cada página sin huecos y con su longitud', () => {
    for (const [codigo, p] of Object.entries(PAGINAS_2026)) {
      let pos = 1;
      for (const c of p.campos) {
        expect([codigo, c.pos]).toEqual([codigo, pos]);
        pos += c.len;
      }
      expect([codigo, pos - 1]).toEqual([codigo, p.longitud]);
    }
  });

  it('longitudes: cambian la 01000, la 06000 y la 07000; las demás son las de la v1.02', () => {
    const l = (p: Record<string, PaginaOficial>) => Object.fromEntries(Object.entries(p).map(([k, v]) => [k, v.longitud]));
    expect(l(PAGINAS_2026)).toEqual({ '01000': 1188, '02000': 1806, '02B00': 531, '03000': 1840, '04000': 854, '05000': 1519, '06000': 862, '07000': 781, '08000': 1092 });
    for (const c of ['02000', '02B00', '03000', '04000', '05000', '08000']) expect([c, PAGINAS_2026[c]]).toEqual([c, PAGINAS_2025[c]]);
    expect((dr390e2026 as any).version).toBe('1.00');
    expect((dr390e2026 as any).ejercicio).toBe(2026);
  });
});

describe('390: el diseño se elige por ejercicio', () => {
  const d26 = construirModelo390(entrada(2026));
  const d25 = construirModelo390(entrada(2025));

  it('mismas casillas en los dos ejercicios, y cuadra con los 303', () => {
    for (const d of [d25, d26]) {
      expect(d.errores).toEqual([]);
      expect([d.casillas['47'], d.casillas['64']]).toEqual([2100, 840]);
      expect([d.casillas['65'], d.casillas['84'], d.casillas['86'], d.casillas['92'], d.casillas['94'], d.casillas['95']]).toEqual([1260, 1260, 1260, 1260, 1260, 1260]);
      expect(d.advertencias.join(' ')).not.toMatch(/no cuadra/);
      expect(avisosDiseno(d)).toEqual([]);
    }
    expect(d26.casillas).toEqual(d25.casillas);
  });

  it('2026: diseño 1.00, páginas validadas contra su diseño, página 6 con [112] a cero', () => {
    expect(d26.diseno).toBe('1.00');
    expect(d26.fichero.slice(0, 17)).toBe('<T390020260A0000>');
    for (const pg of d26.paginas) expect([pg.codigo, validarRegistro(PAGINAS_2026[pg.codigo], pg.linea)]).toEqual([pg.codigo, []]);
    const p6 = pagina(d26, '06000');
    expect(p6.length).toBe(862);
    expect(campo(p6, 30, 17)).toBe(imp17(1260)); // [84]
    expect(campo(p6, 81, 17)).toBe(CERO17); // [112]
    expect(campo(p6, 98, 17)).toBe(imp17(1260)); // [86]
    expect(campo(p6, 115, 5)).toBe('10000'); // [87]
    expect(campo(p6, 157, 17)).toBe(imp17(1260)); // segundo [84]
    expect(campo(p6, 225, 17)).toBe(CERO17); // segundo [112]
    expect(campo(p6, 242, 17)).toBe(imp17(1260)); // [94]
    expect(campo(p6, 259, 17)).toBe(imp17(1260)); // [95]
    expect(campo(p6, 395, 17)).toBe(imp17(10000)); // [99]
    expect(campo(p6, 684, 17)).toBe(imp17(10000)); // [108]
    const p1 = pagina(d26, '01000');
    expect(p1.length).toBe(1188);
    expect(campo(p1, 133, 1)).toBe('2'); // carburantes: No
    expect(campo(p1, 134, 1)).toBe('0'); // sustitutiva: No
    expect(campo(p1, 149, 40)).toBe('COMERCIO AL POR MAYOR'.padEnd(40));
    expect(campo(p1, 189, 3)).toBe('A01');
    expect(campo(p1, 192, 4)).toBe('6151');
    expect(campo(p1, 431, 1)).toBe('1'); // presenta el 347
  });

  it('2025 con la misma entrada: sigue la v1.02', () => {
    expect(d25.diseno).toBe('1.02');
    for (const pg of d25.paginas) expect([pg.codigo, validarRegistro(PAGINAS_2025[pg.codigo], pg.linea)]).toEqual([pg.codigo, []]);
    const p6 = pagina(d25, '06000');
    expect(p6.length).toBe(828);
    expect(campo(p6, 81, 17)).toBe(imp17(1260)); // [86]
    expect(campo(p6, 140, 17)).toBe(imp17(1260)); // segundo [84]
    expect(campo(p6, 225, 17)).toBe(imp17(1260)); // [95]
    const p1 = pagina(d25, '01000');
    expect(p1.length).toBe(1187);
    expect(campo(p1, 133, 1)).toBe('0');
    expect(campo(p1, 430, 1)).toBe('1');
  });

  it('sustitutiva: marca y justificante en su sitio en cada ejercicio', () => {
    const s = { sustitutiva: { justificanteAnterior: '3901234567890' } };
    const p26 = pagina(construirModelo390(entrada(2026, s)), '01000');
    expect(campo(p26, 134, 1)).toBe('1');
    expect(campo(p26, 136, 13)).toBe('3901234567890');
    const p25 = pagina(construirModelo390(entrada(2025, s)), '01000');
    expect(campo(p25, 133, 1)).toBe('1');
    expect(campo(p25, 135, 13)).toBe('3901234567890');
  });

  it('exentas sin derecho a deducción: CNAE de 4 en 2026 y de 3 en 2025, [117] = G', () => {
    const conExentas = (ej: number) => {
      const e = entrada(ej);
      return construirModelo390({ ...e, identificacion: { ...e.identificacion, cnae: '6201' }, volumen: { ...e.volumen, exentasSinDeduccion: 1000 } });
    };
    const d = conExentas(2026);
    const p7 = d.paginas.find((p) => p.codigo === '07000')!;
    expect(p7.linea.length).toBe(781);
    expect(validarRegistro(PAGINAS_2026['07000'], p7.linea)).toEqual([]);
    expect(campo(p7.linea, 240, 4)).toBe('6201');
    expect(campo(p7.linea, 278, 1)).toBe('G');
    expect(p7.casillas['117']).toBe('G');
    const p7v = conExentas(2025).paginas.find((p) => p.codigo === '07000')!.linea;
    expect(campo(p7v, 240, 3)).toBe('620');
    expect(campo(p7v, 277, 1)).toBe('G');
  });

  it('2027 sale con el diseño de 2026 y aviso; 2024 con el de 2025 y «el más antiguo»', () => {
    const d27 = construirModelo390(entrada(2027));
    expect(d27.diseno).toBe('1.00');
    expect(d27.errores).toEqual([]);
    expect(avisosDiseno(d27)).toEqual([expect.stringMatching(/diseño de registro de 2026.*No está comprobado.*2027/)]);
    const d24 = construirModelo390(entrada(2024));
    expect(d24.diseno).toBe('1.02');
    expect(avisosDiseno(d24)).toEqual([expect.stringMatching(/el más antiguo/)]);
    for (const d of [d24, d25, d26, d27]) expect(d.advertencias.join(' ')).not.toMatch(/aún no ha publicado/);
  });

  it('marcas de la página 1 de 2026: carburantes en la 133, sustitutiva en la 134 y 347 en la 431', () => {
    const e = entrada(2026);
    const d = construirModelo390({ ...e, identificacion: { ...e.identificacion, redeme: true, criterioCaja: false, presenta347: true } });
    expect(d.marcasPagina1.map((m) => [m.pos, m.valor, m.texto])).toEqual([
      [109, '1', 'Sí'],
      [110, '0', 'No'],
      [130, '2', 'No'],
      [131, '2', 'No'],
      [132, '2', 'No'],
      [133, '2', 'No'],
      [134, '0', 'No'],
      [431, '1', 'Sí'],
    ]);
    const p1 = pagina(d, '01000');
    for (const m of d.marcasPagina1) expect(campo(p1, m.pos, 1)).toBe(m.valor);
  });
});
