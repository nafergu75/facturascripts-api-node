/**
 * ACCOUNTING HOOKS SERVICE - Enganches Automáticos
 *
 * Responsabilidades:
 * - Detectar eventos de facturas (creación, confirmación, modificación)
 * - Disparar contabilización automática
 * - Manejar reversiones y recálculos
 * - Fail-safe: errores no rompen operaciones de facturas
 * - Validación pre-contabilización
 */

import { badRequest } from '../utils/http-errors';
import { logger } from '../config/logger';
import { exigirFechaContabilizable } from './periodos.service';
import { registrarAuditoria } from './auditoria.service';
import { AccountingEngineController } from '../controllers/accounting-engine.controller';
import { prisma } from '../config/database';
import { asegurarPlanContableEmpresa } from './chart-of-accounts.service';
import { detalleFalloBD, motivoSinAsiento } from '../utils/errores-bd';

/** Resultado de contabilizar una factura recien emitida (no rompe la emision si falla). */
export interface ResultadoContabilizacion {
  contabilizada: boolean;
  journalEntryId?: string;
  /** Por que no se ha contabilizado (sin plan, sin tipo de cambio...). */
  motivo?: string;
}

export class AccountingHooksService {
  private controller = new AccountingEngineController();

  /**
   * Validación previa: verificar que factura tiene datos mínimos para contabilizar
   */
  private async validateInvoiceForAccounting(companyId: string, invoiceId: string): Promise<void> {
    const factura = await prisma.incomeInvoice.findUnique({
      where: { id: invoiceId },
      include: { customer: true, lineas: true },
    });

    if (!factura) {
      throw badRequest('Factura no encontrada para validación contable.');
    }
    if (factura.estadoDocumento !== 'FINAL') {
      throw badRequest('La factura está en borrador. No se contabiliza hasta emitirla.');
    }

    // Validaciones mínimas
    if (!factura.customer) {
      throw badRequest('Factura sin cliente asignado. No se puede contabilizar.');
    }

    if (!factura.lineas || factura.lineas.length === 0) {
      throw badRequest('Factura sin líneas. No se puede contabilizar.');
    }

    // Una rectificativa (base negativa) tambien se contabiliza: si no, la pareja
    // factura + rectificativa no deja la 430, la 700 y la 477 a cero.
    // Con base 0 pero con cuota o retencion tambien (B9-2-05): la rectificativa que solo
    // cambia el tipo de IVA mueve la 477 contra la 430. Y una rectificativa aunque no tenga
    // importes: la sustitucion que deja la venta a cero apunta la diferencia con la original
    // (si tampoco hay diferencia, el asiento sale a cero: asi la factura no queda en la lista de
    // ventas sin asiento que bloquea el cierre; ver ventas-sin-asiento.db.test.ts, C3).
    if (!factura.baseTotal && !factura.ivaTotal && !factura.retencionTotal && !factura.esRectificativa) {
      throw badRequest('Factura con base 0. No se puede contabilizar.');
    }

    if (!factura.fechaEmision) {
      throw badRequest('Factura sin fecha de emisión. No se puede contabilizar.');
    }

    // El plan de cuentas se crea (o se completa) solo si falta.
    await asegurarPlanContableEmpresa(companyId);
  }

  /**
   * ENGANCHE: Al confirmar factura de ingreso
   *
   * Llamado desde: income-invoices.controller.confirmInvoice()
   * DESPUÉS de que la factura se haya guardado con estado PENDING/CONFIRMED
   *
   * Comportamiento:
   * - Valida datos mínimos
   * - Llama contabilizarFacturaIngreso en modo AUTO
   * - Registra auditoría
   * - Fail-safe: no falla la confirmación si hay error en contabilización
   */
  async onIncomeInvoiceConfirmed(companyId: string, invoiceId: string): Promise<ResultadoContabilizacion> {
    // Si el asiento ya se ha creado, un fallo despues (auditoria) no lo deshace.
    let journalEntryId: string | undefined;
    try {
      const factura = await prisma.incomeInvoice.findUnique({
        where: { id: invoiceId },
      });

      if (!factura) {
        throw badRequest('Factura no encontrada');
      }

      // Validación previa
      await this.validateInvoiceForAccounting(companyId, invoiceId);

      // Contabilizar automáticamente
      const resultado = await this.controller.contabilizarFacturaIngreso(
        companyId,
        invoiceId,
        'AUTO'
      );
      journalEntryId = resultado.journalEntryId;

      // SOB-05: ya no se guarda el JSON de archivado (facturas/...): nadie lo
      // leia y la clave no llevaba la empresa, asi que dos empresas se pisaban.

      // Auditoría de éxito
      await registrarAuditoria({
        userId: 'SYSTEM',
        companyId,
        action: 'HOOK_INCOME_INVOICE_CONFIRMED_SUCCESS',
        resourceType: 'IncomeInvoice',
        resourceId: invoiceId,
        meta: {
          journalEntryId: resultado.journalEntryId,
          estado: resultado.estado,
          advertencias: resultado.advertencias,
        },
      });

      // Log si hay advertencias
      if (resultado.advertencias && resultado.advertencias.length > 0) {
        // Solo cuantas: el texto puede llevar nombres o importes (estan en la auditoria).
        logger.warn(`Advertencias en la contabilizacion de la factura ${invoiceId}: ${resultado.advertencias.length}`);
      }
      return { contabilizada: true, journalEntryId: resultado.journalEntryId };
    } catch (err) {
      // FAIL-SAFE: No falla la confirmación si hay error en contabilización.
      // Al log y a la auditoria, el detalle (tambien el tecnico); a la persona,
      // el motivo: el de negocio tal cual y el de la base de datos en castellano.
      const errorMsg = detalleFalloBD(err) ?? (err instanceof Error ? err.message : String(err));
      logger.error(`Error en la contabilizacion automatica de la factura ${invoiceId}: ${errorMsg}`);

      // Auditoría del error (para que contable lo vea después)
      try {
        await registrarAuditoria({
          userId: 'SYSTEM',
          companyId,
          action: 'HOOK_INCOME_INVOICE_CONFIRMED_ERROR',
          resourceType: 'IncomeInvoice',
          resourceId: invoiceId,
          meta: {
            error: errorMsg,
            timestamp: new Date().toISOString(),
            nota: 'Factura confirmada pero contabilización falló. Requiere revisión manual.',
          },
        });
      } catch (auditErr) {
        logger.error(`No se pudo registrar en la auditoria el error de la factura ${invoiceId}`, auditErr);
      }

      // NO relanzamos el error - la confirmación de factura es exitosa. La
      // respuesta de emitir lo dice (contabilizada: false) para que la ficha
      // muestre "Emitida sin asiento".
      return journalEntryId ? { contabilizada: true, journalEntryId } : { contabilizada: false, motivo: motivoSinAsiento(err) };
    }
  }

  /**
   * ENGANCHE: Al confirmar factura de gasto.
   * Dispara contabilizarFacturaGasto → asiento 600/472/4751/400 en DRAFT.
   */
  async onExpenseInvoiceConfirmed(companyId: string, invoiceId: string): Promise<void> {
    try {
      const factura = await prisma.expenseInvoice.findUnique({
        where: { id: invoiceId },
      });

      if (!factura) {
        throw badRequest('Factura de gasto no encontrada');
      }

      // Contabilizar
      const resultado = await this.controller.contabilizarFacturaGasto(
        companyId,
        invoiceId,
        'AUTO'
      );

      await registrarAuditoria({
        userId: 'SYSTEM',
        companyId,
        action: 'HOOK_EXPENSE_INVOICE_CONFIRMED_SUCCESS',
        resourceType: 'ExpenseInvoice',
        resourceId: invoiceId,
        meta: {
          journalEntryId: resultado.journalEntryId,
          estado: resultado.estado,
        },
      });
    } catch (err) {
      // Como en ventas: al log y a la auditoria, el detalle tecnico (no el texto traducido).
      const errorMsg = detalleFalloBD(err) ?? (err instanceof Error ? err.message : String(err));
      logger.error(`Error contabilizando gasto ${invoiceId}: ${errorMsg}`);

      try {
        await registrarAuditoria({
          userId: 'SYSTEM',
          companyId,
          action: 'HOOK_EXPENSE_INVOICE_CONFIRMED_ERROR',
          resourceType: 'ExpenseInvoice',
          resourceId: invoiceId,
          meta: { error: errorMsg },
        });
      } catch (auditErr) {
        logger.error(`No se pudo registrar en la auditoria el error del gasto ${invoiceId}`, auditErr);
      }
    }
  }

  /**
   * Reversión de asiento: crear asiento con líneas opuestas
   *
   * Cuando se detecta que un asiento debe ser anulado:
   * - Se crea nuevo asiento con líneas opuestas (debe↔haber)
   * - El estado de este nuevo asiento es POSTED inmediatamente (reversión es definitiva)
   * - El asiento original se marca como REVERSED
   *
   * Private: utilizado internamente por recalculateJournalEntry
   */
  private async reversarAsiento(journalEntryId: string): Promise<string> {
    const asiento = await prisma.journalEntry.findUnique({
      where: { id: journalEntryId },
      include: { lineas: true },
    });

    if (!asiento) {
      throw badRequest(`Asiento ${journalEntryId} no encontrado para reversal.`);
    }

    // Un año llevado por la gestoria es de solo lectura (red de seguridad).
    await exigirFechaContabilizable(asiento.companyId, new Date());
    // Crear asiento de reversión en una transacción
    const resultado = await prisma.$transaction(async (tx) => {
      // Crear asiento con líneas opuestas
      const asientoReversal = await tx.journalEntry.create({
        data: {
          companyId: asiento.companyId,
          fecha: new Date(),
          numeroAsiento: `${asiento.numeroAsiento}-REV`,
          descripcion: `Reversión: ${asiento.descripcion}`,
          origen: asiento.origen,
          estado: 'POSTED', // Reversión es inmediata
          invoiceId: asiento.invoiceId,
          invoiceType: asiento.invoiceType,
          lineas: {
            create: asiento.lineas.map((linea) => ({
              accountCode: linea.accountCode,
              accountName: linea.accountName,
              debe: linea.haber || 0,
              haber: linea.debe || 0,
              referencia: `REV-${linea.referencia || 'sin-ref'}`,
              companyId: asiento.companyId,
            })),
          },
        },
      });

      // Marcar original como REVERSED
      await tx.journalEntry.update({
        where: { id: journalEntryId },
        data: { estado: 'REVERSED' },
      });

      return asientoReversal.id;
    });

    return resultado;
  }
}

export const accountingHooksService = new AccountingHooksService();
