# prisma/arreglos

SQL versionado que se aplica a la base de producción (TiDB, base `conta`). Hay dos tipos:

- **SQL de esquema**: lo que cambia `prisma/schema.prisma` (ADD COLUMN, CREATE TABLE, índices). Desde el bloque 2 (20-12-2026) cada cambio del esquema deja aquí su SQL.
- **Arreglos de datos**: UPDATE o INSERT de un solo uso o repetibles, como los de 2026-10.

La base no usa `prisma migrate`. El esquema se aplica comparando con producción (`scripts/aplicar-esquema-prod.sh`). Estos ficheros son el registro de lo que se ha aplicado y de cuándo.

## Procedimiento para cada cambio de `schema.prisma`

1. **Solo cambios aditivos**: ADD COLUMN nullable o con DEFAULT, CREATE TABLE, índices y FK. Nunca se borra ni se renombra una columna o una tabla; los modelos antiguos se quedan en el esquema. `aplicar-esquema-prod.sh` se para si la vista previa trae DROP, MODIFY, CHANGE o RENAME.
2. **El SQL**: se saca con `prisma migrate diff` entre el esquema anterior y el nuevo, sin tocar ninguna base:
   ```bash
   git show <commit-anterior>:prisma/schema.prisma > /tmp/antes.prisma
   npx prisma migrate diff --from-schema-datamodel /tmp/antes.prisma \
     --to-schema-datamodel prisma/schema.prisma --script
   ```
   Se guarda en `prisma/arreglos/AAAA-MM-DD-<descripcion>.sql`: la fecha del cambio y el ID del hallazgo o una descripción corta.
3. **Escrito con `IF NOT EXISTS`** (`ADD COLUMN IF NOT EXISTS`, `CREATE TABLE IF NOT EXISTS`, `CREATE [UNIQUE] INDEX IF NOT EXISTS`; TiDB y MariaDB lo admiten). `scripts/aplicar-arreglos-datos.sh` ejecuta **todos** los `.sql` de esta carpeta en cada despliegue, así que un SQL de esquema ya aplicado tiene que pasar sin error y sin cambiar nada. Los nombres de índice son los de Prisma: no hay que cambiarlos.
4. **Cabecera** con:
   - el bloque o la rama y el commit;
   - si está aplicado en producción o no, y cuándo;
   - el riesgo;
   - cómo revertirlo (comentado);
   - consultas previas de solo lectura.

   La reversión y cualquier DROP van **siempre comentados** (`-- `).
5. **La marca**: en el array `MARCAS` de `scripts/aplicar-esquema-prod.sh`, un comentario que nombra el fichero (`prisma/arreglos/AAAA-MM-DD-<descripcion>.sql`) seguido de las marcas del cambio. Una marca es un texto que solo existe en el esquema nuevo: el nombre del campo o del modelo, o el comentario `///` del índice. Sin la marca, `aplicar-esquema-prod.sh` no sabe que esa copia trae el esquema nuevo.
6. **Orden en producción** (lo hace el propietario, desde la copia que se va a subir a main):
   1. copia de seguridad de TiDB;
   2. `bash scripts/aplicar-esquema-prod.sh`: comprueba las marcas, enseña el SQL y lo aplica si confirmas;
   3. `bash scripts/aplicar-arreglos-datos.sh`;
   4. push del backend y luego del frontend.

   Después, anotar en la cabecera del `.sql` que ya está aplicado y la fecha.

## Comprobación en el CI

`node scripts/comprobar-sql-esquema.js` (paso «SQL de esquema versionado» de `.github/workflows/tests.yml`, con su test en `src/tests/sql-esquema-versionado.test.ts`) falla si:

- una marca de `MARCAS` no está en `schema.prisma`;
- una marca desde `tipoIvaIsp` (bloque 2) no nombra su SQL o lo nombra y no existe;
- un `.sql` de esquema de 2026-12 en adelante no lo nombra ninguna marca;
- un `.sql` de esquema de 2026-12 en adelante tiene ADD COLUMN, CREATE TABLE o CREATE INDEX sin `IF NOT EXISTS`, o DROP, MODIFY, CHANGE COLUMN o RENAME fuera de comentarios;
- un `.sql` no se llama `AAAA-MM-DD-<descripcion>.sql`.

Solo lee ficheros: no necesita la base ni el historial de git. Se descartó la alternativa «si un commit cambia `schema.prisma`, tiene que traer un `.sql` nuevo». Esa regla depende de cuánta historia trae el checkout del CI (fetch-depth, pushes de varios commits, merges) y salta con cambios que no tocan la base, como comentarios o formato. Un campo nuevo sin marca ya lo delata `aplicar-esquema-prod.sh`, porque no lo comprobaría, y la revisión del diff de `schema.prisma`.

Las marcas anteriores a `tipoIvaIsp` (hasta 2026-10) no guardaron su SQL y quedan fuera de la comprobación.

## Ficheros de esquema ya aplicados en producción

| Fichero | Bloque | Aplicado |
|---|---|---|
| `2026-12-20-bloque2-tipo-iva-isp.sql` | 2 (FIS-02) | 20-12-2026 |
| `2026-12-21-bloque3-importacion-limite-intento-indices.sql` | 3 (FIS-04, FIS-06, VFIS-N1, CFG-09, ARI-14) | 22-12-2026 (constaba el 21-12, pero no estaba aplicado) |
| `2026-12-21-bloque5-difiere-iva-importacion.sql` | 5 (VFIS-N1) | 21-12-2026 |
| `2026-12-21-SEG-14.sql` | 6 (SEG-14) | 22-12-2026 |
| `2026-12-21-SEG-06.sql` | 6 (SEG-06) | 22-12-2026 |
| `2026-12-21-ARI-08.sql` | 6 (ARI-08) | 22-12-2026 |
| `2026-12-21-ARI-11.sql` | 6 (ARI-11) | 22-12-2026 |
| `2026-12-21-FIS-13.sql` | 6 (FIS-13) | 22-12-2026 |

Los cinco SQL del bloque 6 se aplicaron a mano el 22-12-2026 en el editor SQL de TiDB Cloud y se comprobaron juntos (8 columnas y 2 índices). En `FIS-13` la retirada de la clave única anterior sigue comentada: es decisión del propietario.

Pendiente del propietario: comprobar en TiDB con `SHOW CREATE TABLE` (por ejemplo `IncomeInvoice`, `ExpenseInvoice`, `JournalEntryLine` o `VATBook`) que los importes son `DECIMAL(14,2)` y los precios unitarios `DECIMAL(14,4)`, como dice el esquema. Si alguno sigue en FLOAT o DOUBLE, ese cambio no es aditivo (MODIFY): necesita su propio SQL aquí, que `aplicar-esquema-prod.sh` no aplicará, y un procedimiento aparte.

`prisma/migrations/` contiene restos antiguos que no se usan. Archivarlo o borrarlo es otra tarea.
