#!/usr/bin/env node
/**
 * CFG-17 / CAL-10: comprueba que el SQL de esquema esta versionado.
 *
 * Uso: node scripts/comprobar-sql-esquema.js   (sale con 1 si algo falla)
 * Lo ejecuta el CI (.github/workflows/tests.yml) y lo prueba
 * src/tests/sql-esquema-versionado.test.ts. Procedimiento en prisma/arreglos/README.md.
 *
 * Reglas (solo lee ficheros del repo: no necesita base de datos ni historial de git):
 *  1. Cada marca de MARCAS (scripts/aplicar-esquema-prod.sh) esta en prisma/schema.prisma.
 *  2. Desde la marca 'tipoIvaIsp' (bloque 2, 20-12-2026; las anteriores no
 *     guardaron su SQL), cada marca va precedida de un bloque de comentarios
 *     que nombra su SQL (prisma/arreglos/AAAA-MM-DD-<descripcion>.sql) y ese
 *     fichero existe. Un bloque de comentarios sin fichero deja las marcas
 *     siguientes sin SQL: no se hereda el del grupo anterior.
 *  3. Cada .sql de prisma/arreglos de 2026-12 en adelante con ALTER TABLE o
 *     CREATE (esquema, no arreglo de datos) lo nombra al menos un grupo de MARCAS.
 *  4. En esos .sql, fuera de comentarios: ADD COLUMN, CREATE TABLE y CREATE
 *     INDEX llevan IF NOT EXISTS (scripts/aplicar-arreglos-datos.sh ejecuta
 *     TODOS los .sql en cada despliegue) y no hay DROP, MODIFY, CHANGE COLUMN
 *     ni RENAME (solo cambios aditivos; la reversion va comentada).
 *  5. Todos los .sql de prisma/arreglos se llaman AAAA-MM-DD-<descripcion>.sql.
 *
 * Por que esto y no «si cambia schema.prisma en un commit, tiene que haber un
 * .sql nuevo»: esa regla depende del historial que traiga el checkout del CI
 * (fetch-depth, push de varios commits, merges) y salta con cambios que no
 * tocan la base (comentarios, formato). Esta es determinista sobre el arbol:
 * un campo nuevo sin marca ya lo para aplicar-esquema-prod.sh (no comprobaria
 * nada) y una marca nueva sin SQL la para esta comprobacion.
 */
'use strict';

const fs = require('fs');
const path = require('path');

/** Primera marca desde la que se exige SQL versionado. */
const MARCA_INICIAL = 'tipoIvaIsp';
/** Los .sql desde este prefijo de fecha siguen las reglas 3 y 4. */
const DESDE_FECHA = '2026-12';
const NOMBRE_SQL = /^\d{4}-\d{2}-\d{2}-[A-Za-z0-9][A-Za-z0-9._-]*\.sql$/;
const REF_SQL = /prisma\/arreglos\/([^\s'"`),;]+\.sql)/;

/**
 * Marcas del array MARCAS en el orden del fichero, con el SQL que nombra el
 * bloque de comentarios que las precede (o null).
 */
function leerMarcas(textoSh) {
  const lineas = textoSh.split(/\r?\n/);
  const inicio = lineas.findIndex((l) => /^\s*MARCAS=\(\s*$/.test(l));
  if (inicio < 0) return null;
  const marcas = [];
  let sql = null;
  let enComentario = false;
  for (let i = inicio + 1; i < lineas.length; i++) {
    const l = lineas[i].trim();
    if (l === ')') return marcas;
    if (l === '') continue;
    if (l.startsWith('#')) {
      if (!enComentario) sql = null; // bloque de comentarios nuevo: grupo nuevo
      enComentario = true;
      const m = REF_SQL.exec(l);
      if (m) sql = m[1];
      continue;
    }
    enComentario = false;
    const m = /^'([^']*)'$/.exec(l);
    if (m) marcas.push({ marca: m[1], sql, linea: i + 1 });
  }
  return null; // sin ')' de cierre
}

/** El SQL sin comentarios (-- hasta fin de linea y /* *\/). */
function sinComentarios(sql) {
  return sql.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, ' ');
}

function esSqlDeEsquema(contenido) {
  return /\b(ALTER\s+TABLE|CREATE\s+(UNIQUE\s+)?(TABLE|INDEX))\b/i.test(sinComentarios(contenido));
}

/** Devuelve la lista de errores (vacia si todo cumple). */
function comprobar({ textoSh, esquema, ficherosSql }) {
  const errores = [];
  const marcas = leerMarcas(textoSh);
  if (!marcas) return ['scripts/aplicar-esquema-prod.sh: no encuentro el array MARCAS=( ... ).'];

  const nombres = new Set(ficherosSql.map((f) => f.nombre));
  const inicial = marcas.findIndex((m) => m.marca === MARCA_INICIAL);
  if (inicial < 0) {
    errores.push(`MARCAS no tiene la marca '${MARCA_INICIAL}': desde ella se exige SQL versionado.`);
  }

  const referenciados = new Set();
  marcas.forEach((m, i) => {
    if (!esquema.includes(m.marca)) {
      errores.push(`Marca '${m.marca}' (aplicar-esquema-prod.sh:${m.linea}) no esta en prisma/schema.prisma.`);
    }
    if (inicial < 0 || i < inicial) return;
    if (!m.sql) {
      errores.push(
        `Marca '${m.marca}' (aplicar-esquema-prod.sh:${m.linea}) no nombra ningun SQL: ` +
          'pon antes del grupo un comentario con prisma/arreglos/AAAA-MM-DD-<descripcion>.sql.',
      );
      return;
    }
    referenciados.add(m.sql);
    if (!nombres.has(m.sql)) {
      errores.push(`Marca '${m.marca}' nombra prisma/arreglos/${m.sql}, que no existe.`);
    }
  });

  for (const f of ficherosSql) {
    if (!NOMBRE_SQL.test(f.nombre)) {
      errores.push(`prisma/arreglos/${f.nombre}: el nombre tiene que ser AAAA-MM-DD-<descripcion>.sql.`);
      continue;
    }
    if (f.nombre.slice(0, 7) < DESDE_FECHA || !esSqlDeEsquema(f.contenido)) continue;
    if (!referenciados.has(f.nombre)) {
      errores.push(
        `prisma/arreglos/${f.nombre} cambia el esquema y ninguna marca de MARCAS lo nombra ` +
          '(añade sus marcas con un comentario que nombre este fichero).',
      );
    }
    const sql = sinComentarios(f.contenido);
    if (/\bADD\s+COLUMN\s+(?!IF\s+NOT\s+EXISTS\b)/i.test(sql)) {
      errores.push(`prisma/arreglos/${f.nombre}: ADD COLUMN sin IF NOT EXISTS.`);
    }
    if (/\bCREATE\s+TABLE\s+(?!IF\s+NOT\s+EXISTS\b)/i.test(sql)) {
      errores.push(`prisma/arreglos/${f.nombre}: CREATE TABLE sin IF NOT EXISTS.`);
    }
    if (/\bCREATE\s+(UNIQUE\s+)?INDEX\s+(?!IF\s+NOT\s+EXISTS\b)/i.test(sql)) {
      errores.push(`prisma/arreglos/${f.nombre}: CREATE INDEX sin IF NOT EXISTS.`);
    }
    if (/\b(DROP|MODIFY|RENAME)\b|\bCHANGE\s+COLUMN\b/i.test(sql)) {
      errores.push(
        `prisma/arreglos/${f.nombre}: cambio no aditivo (DROP, MODIFY, CHANGE COLUMN o RENAME) fuera de comentarios.`,
      );
    }
  }
  return errores;
}

function comprobarRepositorio(raiz) {
  const dirArreglos = path.join(raiz, 'prisma', 'arreglos');
  const ficherosSql = fs
    .readdirSync(dirArreglos)
    .filter((n) => n.toLowerCase().endsWith('.sql'))
    .sort()
    .map((nombre) => ({ nombre, contenido: fs.readFileSync(path.join(dirArreglos, nombre), 'utf8') }));
  return comprobar({
    textoSh: fs.readFileSync(path.join(raiz, 'scripts', 'aplicar-esquema-prod.sh'), 'utf8'),
    esquema: fs.readFileSync(path.join(raiz, 'prisma', 'schema.prisma'), 'utf8'),
    ficherosSql,
  });
}

module.exports = { leerMarcas, comprobar, comprobarRepositorio, MARCA_INICIAL };

if (require.main === module) {
  const errores = comprobarRepositorio(path.resolve(__dirname, '..'));
  if (errores.length) {
    console.error('SQL de esquema sin versionar (CFG-17, ver prisma/arreglos/README.md):');
    for (const e of errores) console.error(` - ${e}`);
    process.exit(1);
  }
  console.log('SQL de esquema versionado: cada marca nueva tiene su SQL y cada SQL de esquema su marca.');
}
