/**
 * CFG-17 / CAL-10: cada cambio de prisma/schema.prisma lleva su SQL versionado
 * en prisma/arreglos y su marca en MARCAS de scripts/aplicar-esquema-prod.sh.
 *
 * La comprobacion vive en scripts/comprobar-sql-esquema.js (la ejecuta tambien
 * el CI, paso «SQL de esquema versionado»). Aqui se prueba la logica con datos
 * sinteticos y, al final, contra el repositorio real.
 */
import { join } from 'path';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const comprobador = require('../../scripts/comprobar-sql-esquema.js') as {
  leerMarcas: (textoSh: string) => Array<{ marca: string; sql: string | null; linea: number }>;
  comprobar: (entrada: {
    textoSh: string;
    esquema: string;
    ficherosSql: Array<{ nombre: string; contenido: string }>;
  }) => string[];
  comprobarRepositorio: (raiz: string) => string[];
};

const raiz = join(__dirname, '..', '..');

/** Un aplicar-esquema-prod.sh minimo con el bloque MARCAS. */
function sh(lineas: string[]): string {
  return ['#!/usr/bin/env bash', 'MARCAS=(', ...lineas, ')', 'for marca in "${MARCAS[@]}"; do :; done'].join('\n');
}

const SQL_ADITIVO = [
  '-- FOO (22-12-2026): columna nueva. NO aplicado en produccion.',
  'ALTER TABLE `Foo` ADD COLUMN IF NOT EXISTS `bar` INTEGER NULL;',
].join('\n');

const ESQUEMA = 'model Viejo {}\nmodel Foo { tipoIvaIsp Int?\n bar Int? /// Barra de Foo\n}';

describe('CFG-17: SQL de esquema versionado (comprobar-sql-esquema.js)', () => {
  it('lee las marcas y les asigna el SQL que nombra su bloque de comentarios', () => {
    const marcas = comprobador.leerMarcas(
      sh([
        "  'model Viejo'",
        '  # Bloque 2: SQL en prisma/arreglos/2026-12-20-bloque2.sql',
        "  'tipoIvaIsp'",
        '  # Sin fichero: el bloque de comentarios anterior no se hereda.',
        "  'Barra de Foo'",
      ]),
    );
    expect(marcas.map((m) => [m.marca, m.sql])).toEqual([
      ['model Viejo', null],
      ['tipoIvaIsp', '2026-12-20-bloque2.sql'],
      ['Barra de Foo', null],
    ]);
  });

  it('acepta un repositorio coherente (marcas antiguas sin SQL, nuevas con su fichero)', () => {
    const errores = comprobador.comprobar({
      textoSh: sh([
        "  'model Viejo'",
        '  # FOO: prisma/arreglos/2026-12-22-FOO.sql',
        "  'tipoIvaIsp'",
        "  'Barra de Foo'",
      ]),
      esquema: ESQUEMA,
      ficherosSql: [
        { nombre: '2026-10-07-arreglo-de-datos.sql', contenido: 'UPDATE Foo SET bar = 1;' },
        { nombre: '2026-12-22-FOO.sql', contenido: SQL_ADITIVO },
      ],
    });
    expect(errores).toEqual([]);
  });

  it('falla si una marca nueva no tiene SQL en prisma/arreglos', () => {
    const errores = comprobador.comprobar({
      textoSh: sh(["  'model Viejo'", '  # FOO: columna bar, sin SQL', "  'tipoIvaIsp'"]),
      esquema: ESQUEMA,
      ficherosSql: [],
    });
    expect(errores.join('\n')).toMatch(/tipoIvaIsp.*no nombra ningun SQL/);
  });

  it('falla si la marca nombra un SQL que no existe', () => {
    const errores = comprobador.comprobar({
      textoSh: sh(['  # prisma/arreglos/2026-12-22-NO-EXISTE.sql', "  'tipoIvaIsp'"]),
      esquema: ESQUEMA,
      ficherosSql: [],
    });
    expect(errores.join('\n')).toMatch(/2026-12-22-NO-EXISTE\.sql.*no existe/);
  });

  it('falla si una marca no esta en schema.prisma', () => {
    const errores = comprobador.comprobar({
      textoSh: sh(['  # prisma/arreglos/2026-12-22-FOO.sql', "  'tipoIvaIsp'", "  'columnaQueNoEsta'"]),
      esquema: ESQUEMA,
      ficherosSql: [{ nombre: '2026-12-22-FOO.sql', contenido: SQL_ADITIVO }],
    });
    expect(errores.join('\n')).toMatch(/columnaQueNoEsta.*schema\.prisma/);
  });

  it('falla si falta la marca inicial (tipoIvaIsp): no se sabria desde donde exigir SQL', () => {
    const errores = comprobador.comprobar({ textoSh: sh(["  'model Viejo'"]), esquema: ESQUEMA, ficherosSql: [] });
    expect(errores.join('\n')).toMatch(/tipoIvaIsp/);
  });

  it('falla si un SQL de esquema de 2026-12 o posterior no tiene marca', () => {
    const errores = comprobador.comprobar({
      textoSh: sh(['  # prisma/arreglos/2026-12-22-FOO.sql', "  'tipoIvaIsp'"]),
      esquema: ESQUEMA,
      ficherosSql: [
        { nombre: '2026-12-22-FOO.sql', contenido: SQL_ADITIVO },
        { nombre: '2026-12-23-SIN-MARCA.sql', contenido: 'CREATE TABLE IF NOT EXISTS `Otra` (`id` INT);' },
      ],
    });
    expect(errores.join('\n')).toMatch(/2026-12-23-SIN-MARCA\.sql.*ninguna marca/);
  });

  it('no exige marca a un arreglo de datos (sin ALTER ni CREATE) ni a los SQL anteriores a 2026-12', () => {
    const errores = comprobador.comprobar({
      textoSh: sh(['  # prisma/arreglos/2026-12-22-FOO.sql', "  'tipoIvaIsp'"]),
      esquema: ESQUEMA,
      ficherosSql: [
        { nombre: '2026-12-22-FOO.sql', contenido: SQL_ADITIVO },
        { nombre: '2026-12-24-datos.sql', contenido: '-- ALTER TABLE solo en un comentario\nUPDATE Foo SET bar = 2;' },
        { nombre: '2026-10-08-viejo.sql', contenido: 'ALTER TABLE `Foo` ADD COLUMN `x` INT;' },
      ],
    });
    expect(errores).toEqual([]);
  });

  it('exige IF NOT EXISTS (aplicar-arreglos-datos.sh ejecuta todos los .sql en cada despliegue)', () => {
    const errores = comprobador.comprobar({
      textoSh: sh(['  # prisma/arreglos/2026-12-22-FOO.sql', "  'tipoIvaIsp'"]),
      esquema: ESQUEMA,
      ficherosSql: [
        {
          nombre: '2026-12-22-FOO.sql',
          contenido: [
            'ALTER TABLE `Foo` ADD COLUMN IF NOT EXISTS `a` INT,',
            '    ADD COLUMN `b` INT;',
            'CREATE TABLE `T` (`id` INT);',
            'CREATE UNIQUE INDEX `i` ON `Foo`(`a`);',
          ].join('\n'),
        },
      ],
    });
    const texto = errores.join('\n');
    expect(texto).toMatch(/ADD COLUMN sin IF NOT EXISTS/);
    expect(texto).toMatch(/CREATE TABLE sin IF NOT EXISTS/);
    expect(texto).toMatch(/CREATE INDEX sin IF NOT EXISTS/);
  });

  it('rechaza DROP, MODIFY, CHANGE COLUMN o RENAME fuera de comentarios (solo cambios aditivos)', () => {
    const errores = comprobador.comprobar({
      textoSh: sh(['  # prisma/arreglos/2026-12-22-FOO.sql', "  'tipoIvaIsp'"]),
      esquema: ESQUEMA,
      ficherosSql: [
        {
          nombre: '2026-12-22-FOO.sql',
          contenido: [
            '--   DROP INDEX `viejo` ON `Foo`;  (reversion, solo comentada: vale)',
            'ALTER TABLE `Foo` ADD COLUMN IF NOT EXISTS `a` INT;',
            'ALTER TABLE `Foo` MODIFY `bar` DECIMAL(14, 2);',
          ].join('\n'),
        },
      ],
    });
    expect(errores.join('\n')).toMatch(/2026-12-22-FOO\.sql.*no aditivo/);
    expect(errores).toHaveLength(1);
  });

  it('exige el nombre AAAA-MM-DD-<descripcion>.sql', () => {
    const errores = comprobador.comprobar({
      textoSh: sh(['  # prisma/arreglos/2026-12-22-FOO.sql', "  'tipoIvaIsp'"]),
      esquema: ESQUEMA,
      ficherosSql: [
        { nombre: '2026-12-22-FOO.sql', contenido: SQL_ADITIVO },
        { nombre: 'cambio suelto.sql', contenido: 'UPDATE Foo SET bar = 3;' },
      ],
    });
    expect(errores.join('\n')).toMatch(/cambio suelto\.sql.*AAAA-MM-DD/);
  });

  it('el repositorio real cumple: cada marca nueva con su SQL y cada SQL de esquema con su marca', () => {
    expect(comprobador.comprobarRepositorio(raiz)).toEqual([]);
  });
});
