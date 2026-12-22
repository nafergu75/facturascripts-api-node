/**
 * CFG-21: la fuente Roboto que se incrusta en los PDF/A lleva su licencia al
 * lado, y la documentación de entrega lista los proveedores que reciben datos
 * (enlazada desde el README).
 */
import fs from 'fs';
import path from 'path';

const RAIZ = path.join(__dirname, '..', '..');
const leer = (rel: string): string => fs.readFileSync(path.join(RAIZ, rel), 'utf8');

describe('CFG-21 licencias y proveedores', () => {
  it('Roboto-Regular.ttf tiene su licencia (Apache 2.0, la que declara la propia fuente) junto al fichero', () => {
    const dir = path.join(RAIZ, 'src', 'assets', 'pdfa');
    expect(fs.existsSync(path.join(dir, 'Roboto-Regular.ttf'))).toBe(true);
    const licencia = leer('src/assets/pdfa/Roboto-LICENSE.txt');
    expect(licencia).toContain('Copyright 2015 Google Inc.');
    expect(licencia).toContain('Apache License');
    expect(licencia).toContain('Version 2.0, January 2004');
    expect(licencia).toContain('END OF TERMS AND CONDITIONS');
  });

  it('existe PROVEEDORES_DATOS.md con los proveedores que reciben datos', () => {
    const doc = leer('PROVEEDORES_DATOS.md');
    for (const p of ['Vercel', 'TiDB Cloud', 'Anthropic', 'Azure', 'AEAT', 'Banco Central Europeo', 'Frankfurter']) {
      expect(doc).toContain(p);
    }
    // La bandeja de iLovePDF se retiró en SOB-04: no se lista como proveedor activo.
    expect(doc).not.toMatch(/^\|\s*iLovePDF/m);
  });

  it('la fila de Anthropic dice en qué casos recibe el documento completo (no solo el texto tapado)', () => {
    const fila = leer('PROVEEDORES_DATOS.md').split(/\r?\n/).find((l) => /^\|\s*Anthropic/.test(l)) ?? '';
    expect(fila).not.toBe('');
    // Los extractores y el lector de ingresos mandan siempre el PDF o la imagen a Claude.
    for (const caso of ['/extraer-ia', '/extract', 'lector de ingresos', '/lecturas']) {
      expect(fila).toContain(caso);
    }
    expect(fila).toMatch(/PDF o la imagen completos?/);
    // En /lecturas también sin Azure, si Azure falla o a los 45 s.
    expect(fila).toMatch(/no hay Azure/);
    expect(fila).toMatch(/Azure falla/);
    expect(fila).toMatch(/45 s/);
    // Solo el complemento manda el texto con los datos tapados.
    expect(fila).toMatch(/complemento/);
    // La frase antigua prometía menos de lo que el código envía.
    expect(fila).not.toMatch(/con Azure, solo el texto/);
  });

  it('el README enlaza PROVEEDORES_DATOS.md', () => {
    expect(leer('README.md')).toMatch(/\]\((?:\.\/)?PROVEEDORES_DATOS\.md\)/);
  });
});
