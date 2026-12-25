-- SEG-14 (21-12-2026, rama fix/bloque6-cierre): IP y User-Agent en la auditoria
-- e indice por empresa y fecha para la consulta del administrador
-- (GET /companies/:companyId/auditoria). APLICADO en produccion (TiDB, base `conta`) el 22-12-2026,
-- a mano en el editor SQL de TiDB Cloud; comprobado junto con los otros cuatro
-- SQL del bloque 6 (8 columnas y 2 indices, CHANGELOG_BLOQUE6 apartado 3).
--
-- Es lo que `prisma migrate diff` saca desde el esquema anterior y lo que
-- aplica scripts/aplicar-esquema-prod.sh (marcas SEG-14 en MARCAS), escrito con
-- IF NOT EXISTS (TiDB y MariaDB lo admiten): scripts/aplicar-arreglos-datos.sh
-- ejecuta todos los .sql de esta carpeta despues del esquema y este no debe
-- fallar ni hacer nada si las columnas y el indice ya existen.
--
-- Riesgo: bajo. Solo AÑADE dos columnas NULL (sin default que reescribir) y un
-- indice. Las filas existentes quedan con ip y userAgent a NULL. En TiDB el
-- ADD COLUMN nullable es instantaneo (solo metadatos); el CREATE INDEX se
-- construye en linea (online DDL) sin bloquear escrituras: su duracion depende
-- de las filas de AuditLog (ver la consulta previa).
--
-- Reversible (si hiciera falta volver atras, perdiendo solo ip/userAgent):
--   DROP INDEX `AuditLog_companyId_timestamp_idx` ON `AuditLog`;
--   ALTER TABLE `AuditLog` DROP COLUMN `userAgent`, DROP COLUMN `ip`;
-- El codigo anterior no lee estas columnas, asi que puede convivir con ellas.
--
-- Consultas previas, de SOLO LECTURA:
--   SELECT COUNT(*) FROM `AuditLog`;
--   SHOW INDEX FROM `AuditLog`;
--   SELECT COLUMN_NAME FROM information_schema.COLUMNS
--    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'AuditLog' AND COLUMN_NAME IN ('ip', 'userAgent');
--   (si ya aparecen las columnas y el indice, ejecutarlo no cambia nada)

-- AlterTable
ALTER TABLE `AuditLog` ADD COLUMN IF NOT EXISTS `ip` VARCHAR(45) NULL,
    ADD COLUMN IF NOT EXISTS `userAgent` VARCHAR(255) NULL;

-- CreateIndex
CREATE INDEX IF NOT EXISTS `AuditLog_companyId_timestamp_idx` ON `AuditLog`(`companyId`, `timestamp`);
