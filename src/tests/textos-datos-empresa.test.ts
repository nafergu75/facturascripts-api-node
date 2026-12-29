/**
 * Los avisos dicen dónde se rellena cada dato de la empresa, con el nombre que tiene hoy en el menú:
 * NIF, denominación y forma jurídica, en «Más > Datos de la empresa»; el CNAE, que solo se pide en la
 * memoria, en «Registro Mercantil > Datos para la memoria».
 */
import { readdirSync, readFileSync } from 'fs';
import { join, relative } from 'path';
import { errorNifDeclarante } from '../aeat/common/normalizacion';

const SRC = join(__dirname, '..');

function* fuentes(carpeta: string): Generator<string> {
  for (const f of readdirSync(carpeta, { withFileTypes: true })) {
    const ruta = join(carpeta, f.name);
    if (f.isDirectory()) {
      if (f.name !== 'tests') yield* fuentes(ruta);
    } else if (f.name.endsWith('.ts')) yield ruta;
  }
}

describe('Dónde se rellenan los datos de la empresa', () => {
  it('sin NIF, o con uno mal, manda a Más > Datos de la empresa', () => {
    expect(errorNifDeclarante('')).toContain('Más > Datos de la empresa');
    expect(errorNifDeclarante('B12345678')).toContain('Más > Datos de la empresa');
  });

  it('ningún texto manda a Registro Mercantil > Datos, salvo el del CNAE, que se pide allí', () => {
    const malos: string[] = [];
    for (const ruta of fuentes(SRC)) {
      readFileSync(ruta, 'utf8')
        .split('\n')
        .forEach((linea, i) => {
          if (!linea.includes('Registro Mercantil > Datos')) return;
          if (linea.includes('CNAE') && linea.includes('Registro Mercantil > Datos para la memoria')) return;
          malos.push(`${relative(SRC, ruta)}:${i + 1}`);
        });
    }
    expect(malos).toEqual([]);
  });
});

describe('Los textos nombran menús que existen', () => {
  // Nombres que ya no están en el menú, y el de hoy.
  const VIEJOS: Array<[RegExp, string]> = [
    [/Configuración legal/, 'Más > Datos de la empresa'],
    [/Nóminas > Modelo|fichero estan en Nominas/, 'Fiscalidad > Modelo 190'],
    [/Tesorería > Bancos/, 'Tesorería > Cuentas bancarias'],
    [/Impuestos > Ajustes fiscales/, 'Más > Configuración > Impuestos'],
    [/\bFiscal > Modelo/, 'Fiscalidad > Modelo…'],
    [/CSV( o|,) Norma 43/, 'Excel o CSV'],
  ];
  it.each(VIEJOS)('%s ya no se usa', (viejo) => {
    const malos: string[] = [];
    for (const ruta of fuentes(SRC)) {
      readFileSync(ruta, 'utf8')
        .split('\n')
        .forEach((linea, i) => viejo.test(linea) && malos.push(`${relative(SRC, ruta)}:${i + 1}`));
    }
    expect(malos).toEqual([]);
  });
});
