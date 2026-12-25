-- Bloque 3 (21-12-2026, rama fix/bloque3-media, commit e0cb2fa): FIS-04 (parte
-- deducible por linea), FIS-06 (tipo de IVA intracomunitario), VFIS-N1 (DUA de
-- importacion y su base), CFG-09 / AUT-03 (tabla LimiteIntento para el limite
-- de intentos compartido entre instancias) y ARI-14 (indices de informes, diario
-- y mayor).
-- APLICADO EN PRODUCCION (TiDB, base `conta`) por el propietario el 22-12-2026, a
-- mano en el editor SQL de TiDB Cloud (comprobado: 5 filas). Constaba como
-- aplicado el 21-12, antes de desplegar el backend d3004a8 (CHANGELOG_BLOQUE3.md,
-- apartado 3), pero la copia de TiDB del 22-12 no tenia sus columnas, la tabla
-- LimiteIntento ni cuatro de los cinco indices (CHANGELOG_BLOQUE6, apartado 3).
-- Se versiona aqui despues (CFG-17 / CAL-10, 22-12-2026).
--
-- Es lo que saca `prisma migrate diff` entre el esquema de e0cb2fa^ y el de
-- e0cb2fa (identico al del changelog), escrito con IF NOT EXISTS:
-- scripts/aplicar-arreglos-datos.sh ejecuta todos los .sql de esta carpeta en
-- cada despliegue y en produccion este no cambia nada. Los nombres de los
-- indices son los de Prisma: no cambiarlos. Marcas en MARCAS: 'tipoIvaIntra',
-- 'importacionDua', 'porcentajeDeducible', 'baseImportacion',
-- 'model LimiteIntento', 'Informes y listado del diario por empresa, estado y
-- fecha' y 'Mayor por empresa y cuenta'.
--
-- Riesgo: bajo. Solo AÑADE columnas (NULL o con DEFAULT), una tabla y cinco
-- indices (en TiDB se crean en linea, sin bloquear escrituras).
-- Reversible (perdiendo lo anotado en esas columnas y los contadores de intentos):
--   DROP INDEX `ExpenseInvoice_companyId_fechaEmision_idx` ON `ExpenseInvoice`;
--   DROP INDEX `JournalEntryLine_companyId_accountCode_idx` ON `JournalEntryLine`;
--   DROP INDEX `JournalEntry_companyId_fecha_idx` ON `JournalEntry`;
--   DROP INDEX `JournalEntry_companyId_estado_fecha_idx` ON `JournalEntry`;
--   DROP INDEX `IncomeInvoice_companyId_fechaEmision_idx` ON `IncomeInvoice`;
--   DROP TABLE `LimiteIntento`;
--   ALTER TABLE `ExpenseInvoiceLine` DROP COLUMN `baseImportacion`, DROP COLUMN `porcentajeDeducible`;
--   ALTER TABLE `ExpenseInvoice` DROP COLUMN `importacionDua`, DROP COLUMN `tipoIvaIntra`;
--
-- Consultas previas, de SOLO LECTURA:
--   SELECT TABLE_NAME, COLUMN_NAME FROM information_schema.COLUMNS
--    WHERE TABLE_SCHEMA = DATABASE()
--      AND ((TABLE_NAME = 'ExpenseInvoice' AND COLUMN_NAME IN ('importacionDua', 'tipoIvaIntra'))
--        OR (TABLE_NAME = 'ExpenseInvoiceLine' AND COLUMN_NAME IN ('baseImportacion', 'porcentajeDeducible')));
--   SHOW CREATE TABLE `LimiteIntento`;
--   SELECT TABLE_NAME, INDEX_NAME FROM information_schema.STATISTICS
--    WHERE TABLE_SCHEMA = DATABASE() AND INDEX_NAME IN (
--      'IncomeInvoice_companyId_fechaEmision_idx', 'JournalEntry_companyId_estado_fecha_idx',
--      'JournalEntry_companyId_fecha_idx', 'JournalEntryLine_companyId_accountCode_idx',
--      'ExpenseInvoice_companyId_fechaEmision_idx');

-- AlterTable
ALTER TABLE `ExpenseInvoice` ADD COLUMN IF NOT EXISTS `importacionDua` BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS `tipoIvaIntra` INTEGER NULL;

-- AlterTable
ALTER TABLE `ExpenseInvoiceLine` ADD COLUMN IF NOT EXISTS `baseImportacion` DECIMAL(14, 2) NULL,
    ADD COLUMN IF NOT EXISTS `porcentajeDeducible` INTEGER NOT NULL DEFAULT 100;

-- CreateTable
CREATE TABLE IF NOT EXISTS `LimiteIntento` (
    `clave` CHAR(64) NOT NULL,
    `intentos` INTEGER NOT NULL DEFAULT 0,
    `caducaEn` DATETIME(3) NOT NULL,

    INDEX `LimiteIntento_caducaEn_idx`(`caducaEn`),
    PRIMARY KEY (`clave`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateIndex
CREATE INDEX IF NOT EXISTS `IncomeInvoice_companyId_fechaEmision_idx` ON `IncomeInvoice`(`companyId`, `fechaEmision`);

-- CreateIndex
CREATE INDEX IF NOT EXISTS `JournalEntry_companyId_estado_fecha_idx` ON `JournalEntry`(`companyId`, `estado`, `fecha`);

-- CreateIndex
CREATE INDEX IF NOT EXISTS `JournalEntry_companyId_fecha_idx` ON `JournalEntry`(`companyId`, `fecha`);

-- CreateIndex
CREATE INDEX IF NOT EXISTS `JournalEntryLine_companyId_accountCode_idx` ON `JournalEntryLine`(`companyId`, `accountCode`);

-- CreateIndex
CREATE INDEX IF NOT EXISTS `ExpenseInvoice_companyId_fechaEmision_idx` ON `ExpenseInvoice`(`companyId`, `fechaEmision`);
