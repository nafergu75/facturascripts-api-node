import { generarPdfA, partirTexto } from '../utils/pdf-a';

const paginasDe = (pdf: Buffer): number => (pdf.toString('latin1').match(/\/Type\s*\/Page(?![s])/g) || []).length;

describe('generarPdfA (PDF/A archivable)', () => {
  it('produce un PDF válido con las marcas estructurales de PDF/A', async () => {
    const pdf = await generarPdfA('Libro Diario 2026', ['Asiento 1 ...', 'Asiento 2 ...']);
    const s = pdf.toString('latin1');

    expect(pdf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    expect(s.endsWith('%%EOF') || s.trimEnd().endsWith('%%EOF')).toBe(true);

    // OutputIntent con subtipo PDF/A y perfil ICC
    expect(s).toContain('/OutputIntents');
    expect(s).toContain('/GTS_PDFA1');
    expect(s).toContain('/DestOutputProfile');

    // Metadato XMP con identificador pdfaid (stream en texto plano)
    expect(s).toContain('/Metadata');
    expect(s).toContain('http://www.aiim.org/pdfa/ns/id/');
    expect(s).toContain('<pdfaid:conformance>B</pdfaid:conformance>');

    // Fuente embebida (TrueType -> FontFile2); NO fuentes estándar-14
    expect(s).toContain('/FontFile2');

    // Identificador de fichero en el trailer
    expect(s).toContain('/ID');
  });

  it('por defecto declara PDF/A-2 y admite forzar 1b', async () => {
    const def = (await generarPdfA('T', ['x'])).toString('latin1');
    expect(def).toContain('<pdfaid:part>2</pdfaid:part>');

    const uno = (await generarPdfA('T', ['x'], { conformance: '1B' })).toString('latin1');
    expect(uno).toContain('<pdfaid:part>1</pdfaid:part>');
  });

  it('pagina el contenido (más de 54 líneas => varias páginas)', async () => {
    const muchas = Array.from({ length: 120 }, (_, i) => `Linea ${i + 1}`);
    const pdf = await generarPdfA('Largo', muchas);
    const s = pdf.toString('latin1');
    const paginas = (s.match(/\/Type\s*\/Page(?![s])/g) || []).length;
    expect(paginas).toBeGreaterThanOrEqual(3);
  });

  // ARI-03 P1: hoy una linea larga sin columnas se sale por la derecha; ahora se parte.
  it('parte las lineas largas sin columnas (no se salen de la pagina)', async () => {
    const larga = 'Concepto '.repeat(45);
    expect(paginasDe(await generarPdfA('Largo', Array.from({ length: 54 }, () => larga)))).toBeGreaterThanOrEqual(3);
    // Control: 54 lineas cortas siguen cabiendo en una pagina.
    expect(paginasDe(await generarPdfA('Corto', Array.from({ length: 54 }, () => 'Concepto corto')))).toBe(1);
  });

  // ARI-03 P2
  it('partirTexto: ninguna linea supera el ancho', () => {
    const medir = (s: string) => s.length * 5;
    expect(partirTexto('aaaa bbbb cccc', 50, medir)).toEqual(['aaaa bbbb', 'cccc']);
    expect(partirTexto('x'.repeat(25), 50, medir)).toEqual(['xxxxxxxxxx', 'xxxxxxxxxx', 'xxxxx']);
    expect(partirTexto('', 50, medir)).toEqual(['']);
    expect(partirTexto('corto', 50, medir)).toEqual(['corto']);
    expect(partirTexto('aaaa ' + 'y'.repeat(23) + ' bb', 50, medir)).toEqual(['aaaa', 'yyyyyyyyyy', 'yyyyyyyyyy', 'yyy bb']);
    for (const l of partirTexto('palabra '.repeat(40), 50, medir)) expect(medir(l)).toBeLessThanOrEqual(50);
  });

  // ARI-03 P3 (guarda de regresion: ya pasaba antes) las filas con columnas siguen recortandose.
  it('las filas con columnas siguen recortandose (una sola linea)', async () => {
    const larga = 'Concepto '.repeat(45);
    const filas = Array.from({ length: 54 }, () => ({ texto: larga, columnas: ['1,00'] }));
    expect(paginasDe(await generarPdfA('Tabla', filas))).toBe(1);
  });

  // ARI-03 P4 (C6, guarda: ya da 1 pagina hoy): una raya sin espacios (PDF informativo de los modelos) se recorta, no se parte.
  it('una linea sin espacios se recorta con "…" en vez de partirse', async () => {
    const rayas = Array.from({ length: 54 }, () => ''.padEnd(200, '-'));
    expect(paginasDe(await generarPdfA('Rayas', rayas))).toBe(1);
  });
});
