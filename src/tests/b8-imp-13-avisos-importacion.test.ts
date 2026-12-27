/**
 * B8-IMP-13 (solo los dos avisos): un nombre o unos apellidos que pasan de 120 caracteres
 * se cortaban sin decirlo, y de un Excel con varias hojas con datos solo se leía la primera,
 * también sin decirlo. Ahora los dos casos llevan aviso. No cambia qué se guarda. Sin base de datos.
 */
import { describe, it, expect } from '@jest/globals';
import * as XLSX from 'xlsx';
import { leerExtracto, leerFilasArchivo } from '../services/extractoBancario.service';
import { leerNominas, leerNominasDeFilas } from '../services/nominas/lector';
import { leerDiario } from '../services/puestaEnMarcha/lectorContable';
import { generarPlantillaNominas } from '../services/nominas.service';

const CAB_NOMINAS = ['Trabajador', 'Apellidos', 'NIF', 'Mes', 'Total devengado', 'SS trabajador', 'IRPF', 'Líquido a percibir', 'SS empresa'];
const nomina = (nombre: string, apellidos: string, nif: string) => [nombre, apellidos, nif, '06/2026', '1.800,00', '114,30', '270,00', '1.415,70', '540,00'];

function excel(hojas: Array<[string, unknown[][]]>): Buffer {
  const libro = XLSX.utils.book_new();
  for (const [nombre, filas] of hojas) XLSX.utils.book_append_sheet(libro, XLSX.utils.aoa_to_sheet(filas), nombre);
  return XLSX.write(libro, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
}

describe('nóminas: nombre o apellidos de más de 120 caracteres (B8-IMP-13)', () => {
  it('se cortan a 120 como antes, pero la fila lo avisa', () => {
    const l = leerNominasDeFilas([CAB_NOMINAS, nomina('N'.repeat(400), 'García', '00000001R'), nomina('Lucía', 'A'.repeat(121), '00000002W'), nomina('Begoña', 'B'.repeat(120), '00000003A')]);
    expect(l.filas.map((f) => [f.nombre.length, f.apellidos.length])).toEqual([
      [120, 6],
      [5, 120],
      [6, 120],
    ]);
    expect(l.filas[0].avisos).toContain('El nombre pasa de 120 caracteres: se ha cortado.');
    expect(l.filas[1].avisos).toContain('Los apellidos pasan de 120 caracteres: se han cortado.');
    expect(l.filas[2].avisos.join(' ')).not.toMatch(/120 caracteres/);
    for (const f of l.filas) expect(f.errores).toEqual([]);
  });
});

describe('Excel con más de una hoja con datos (B8-IMP-13)', () => {
  const DIARIO = [
    ['Asiento', 'Fecha', 'Cuenta', 'Concepto', 'Debe', 'Haber'],
    [1, '05/12/2026', '628', 'Luz', 80.5, ''],
    [1, '05/12/2026', '572', 'Luz', '', 80.5],
  ];
  const AVISO = 'El libro tiene más hojas con datos (Febrero): solo se ha leído la primera (Enero).';

  it('leerFilasArchivo devuelve las filas de la primera hoja y el aviso', () => {
    const r = leerFilasArchivo(excel([['Enero', DIARIO], ['Febrero', DIARIO], ['Notas', []]]), 'diario.xlsx');
    expect(r.filas).toHaveLength(3);
    expect(r.avisos).toEqual([AVISO]);
  });

  it('una sola hoja, o las demás vacías, o un CSV: sin aviso', () => {
    expect(leerFilasArchivo(excel([['Enero', DIARIO]]), 'diario.xlsx').avisos).toEqual([]);
    expect(leerFilasArchivo(excel([['Enero', DIARIO], ['Hoja2', []], ['Hoja3', [['', '']]]]), 'diario.xlsx').avisos).toEqual([]);
    expect(leerFilasArchivo(Buffer.from('Fecha;Concepto;Importe\n05/12/2026;Luz;-80,50\n'), 'x.csv').avisos).toEqual([]);
  });

  it('el aviso llega a la lectura del diario, de las nóminas y del extracto', () => {
    expect(leerDiario(excel([['Enero', DIARIO], ['Febrero', DIARIO]]), 'diario.xlsx').avisos).toContain(AVISO);
    const nominas = [CAB_NOMINAS, nomina('Lucía', 'García', '00000001R')];
    expect(leerNominas(excel([['Enero', nominas], ['Febrero', nominas]]), 'nominas.xlsx').avisos).toContain(AVISO);
    const extracto = [
      ['Fecha', 'Concepto', 'Importe', 'Saldo'],
      ['05/12/2026', 'Luz', -80.5, 919.5],
    ];
    expect(leerExtracto(excel([['Enero', extracto], ['Febrero', extracto]]), 'extracto.xlsx').avisos).toContain(AVISO);
  });

  // B8-IMP-13-R1: la plantilla de nóminas que da la aplicación trae una hoja «Instrucciones»
  // con texto. Quien la rellenaba y la importaba veía siempre el aviso de más hojas.
  it('la hoja «Instrucciones» de la plantilla de nóminas no dispara el aviso', () => {
    const libro = XLSX.read(generarPlantillaNominas(), { type: 'buffer' });
    expect(libro.SheetNames).toEqual(['Nóminas', 'Instrucciones']);
    const titulos = XLSX.utils.sheet_to_json<unknown[]>(libro.Sheets['Nóminas'], { header: 1 })[0] as string[];
    const instrucciones = XLSX.utils.sheet_to_json<unknown[]>(libro.Sheets['Instrucciones'], { header: 1 });
    expect(instrucciones.length).toBeGreaterThan(5);
    const fila = titulos.map((t) => (t === 'NIF' ? '00000001R' : t === 'Total devengado' ? '1.800,00' : t === 'Líquido a percibir' ? '1.800,00' : ''));
    const rellena = excel([['Nóminas', [titulos, fila]], ['Instrucciones', instrucciones]]);
    expect(leerFilasArchivo(rellena, 'plantilla-nominas.xlsx').avisos).toEqual([]);
    expect(leerNominas(rellena, 'plantilla-nominas.xlsx').avisos.join(' ')).not.toMatch(/más hojas con datos/);
    // Con otro nombre de hoja escrito de otra forma, tampoco.
    expect(leerFilasArchivo(excel([['Nóminas', [titulos, fila]], [' INSTRUCCIONES ', instrucciones]]), 'p.xlsx').avisos).toEqual([]);
  });

  it('con «Instrucciones» y otra hoja con datos, el aviso nombra solo la otra', () => {
    const r = leerFilasArchivo(excel([['Enero', DIARIO], ['Instrucciones', [['Una fila por apunte.']]], ['Febrero', DIARIO]]), 'diario.xlsx');
    expect(r.avisos).toEqual([AVISO]);
  });
});
