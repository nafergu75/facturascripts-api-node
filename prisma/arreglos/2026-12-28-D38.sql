-- D38 / B9-5-04 (28-12-2026, rama fix/decisiones-resto): el historial de
-- proveedores (SupplierAudit) guarda la empresa, para poder consultarlo aunque
-- el proveedor se haya borrado. APLICADO en produccion (TiDB, base `conta`) el
-- 28-12-2026 por el propietario. Habia que aplicarlo ANTES de desplegar el backend
-- que lo usa: el codigo nuevo escribe la columna.
--
-- Riesgo: bajo. ANADE una columna NULL y un indice normal (no unico): no puede
-- fallar por los datos de hoy. El codigo anterior no lee la columna.
-- El UPDATE del final rellena la empresa en las filas de proveedores que
-- siguen existiendo; las de proveedores ya borrados se quedan a NULL (no hay de
-- donde sacarla). Es repetible: solo toca filas con companyId NULL.
--
-- Reversible (antes hay que desplegar el backend anterior):
--   DROP INDEX `SupplierAudit_companyId_supplierId_idx` ON `SupplierAudit`;
--   ALTER TABLE `SupplierAudit` DROP COLUMN `companyId`;
--
-- Consultas previas, de SOLO LECTURA:
--   SELECT COUNT(*) FROM `SupplierAudit`;
--   SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE FROM information_schema.COLUMNS
--    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'SupplierAudit' AND COLUMN_NAME = 'companyId';
--   -- Filas que el UPDATE rellenaria, y filas que se quedarian sin empresa:
--   SELECT SUM(s.id IS NOT NULL) AS se_rellenan, SUM(s.id IS NULL) AS sin_proveedor
--     FROM `SupplierAudit` a LEFT JOIN `Supplier` s ON s.id = a.supplierId;

-- AlterTable
ALTER TABLE `SupplierAudit` ADD COLUMN IF NOT EXISTS `companyId` VARCHAR(191) NULL;

-- CreateIndex
CREATE INDEX IF NOT EXISTS `SupplierAudit_companyId_supplierId_idx` ON `SupplierAudit`(`companyId`, `supplierId`);

-- Relleno (repetible)
UPDATE `SupplierAudit` a JOIN `Supplier` s ON s.`id` = a.`supplierId` SET a.`companyId` = s.`companyId` WHERE a.`companyId` IS NULL;
