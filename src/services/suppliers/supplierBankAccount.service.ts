/**
 * Servicio de cuentas bancarias de proveedores (SupplierBankAccount).
 * CRUD para gestionar IBANs, BICs y datos de pago de un proveedor.
 *
 * D38: con `actor`, cada cambio deja su fila en el historial del proveedor (IBAN enteros)
 * y el del IBAN o el de la cuenta principal, ademas, en el rastro general de la empresa
 * (IBAN tapados). Todo en la misma transaccion: sin rastro no hay cambio.
 */

import { Prisma } from '@prisma/client';
import { prisma, type TransaccionBD } from '../../config/database';
import { notFound, badRequest } from '../../utils/http-errors';
import { enmascararIban } from '../../utils/iban';
import { validateIban } from '../../utils/validateIban';
import { registrarAuditoriaEnTransaccion } from '../auditoria.service';
import { logBankAccountChange } from './supplierAudit.service';

export interface SupplierBankAccountInput {
  iban: string;
  bic?: string;
  banco?: string;
  alias?: string;
  formaPagoPorDefecto?: string;
  esPrincipal?: boolean;
  observaciones?: string;
}

export interface SupplierBankAccountOutput {
  id: string;
  supplierId: string;
  iban: string;
  bic?: string;
  banco?: string;
  alias: string;
  formaPagoPorDefecto: string;
  esPrincipal: boolean;
  observaciones?: string;
  createdAt: Date;
  updatedAt: Date;
}

/** Quien cambia la cuenta, y en que empresa. */
export interface ActorCuenta {
  companyId: string;
  userId: string;
  usuarioEmail?: string;
}

/** Fila del rastro general: los IBAN, siempre tapados. */
async function rastroCuenta(
  tx: TransaccionBD,
  actor: ActorCuenta,
  supplierId: string,
  action: 'CAMBIAR_IBAN_PROVEEDOR' | 'CUENTA_PRINCIPAL_PROVEEDOR',
  d: { cuentaId: string; ibanAnterior: string | null; ibanNuevo: string | null },
): Promise<void> {
  await registrarAuditoriaEnTransaccion(tx, {
    userId: actor.userId,
    companyId: actor.companyId,
    action,
    resourceType: 'PROVEEDOR',
    resourceId: supplierId,
    meta: { cuentaId: d.cuentaId, ibanAnterior: enmascararIban(d.ibanAnterior) || null, ibanNuevo: enmascararIban(d.ibanNuevo) || null },
  });
}

/** Con la fila bloqueada, cada lectura ve lo ultimo confirmado tambien en TiDB (como AISLAMIENTO_COBROS). */
const AISLAMIENTO_CUENTAS = { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted };

/** Bloquea el proveedor hasta el final de la transaccion: dos cambios a la vez van uno detras de otro y el «IBAN anterior» es el de verdad (G1-01). */
async function bloquearProveedor(tx: TransaccionBD, supplierId: string): Promise<void> {
  await tx.$queryRaw`SELECT id FROM Supplier WHERE id = ${supplierId} FOR UPDATE`;
}

/** Las cuentas principales del proveedor que no son `cuentaId`. Deberia haber una como mucho, pero puede haber datos antiguos con dos (G1-04). */
const otrasPrincipales = (supplierId: string, cuentaId?: string) => ({ supplierId, esPrincipal: true, ...(cuentaId ? { id: { not: cuentaId } } : {}) });

/** Desmarca la cuenta principal del proveedor (menos `cuentaId`, la que va a serlo) y devuelve su IBAN (null si no habia ninguna). */
async function desmarcarPrincipal(tx: TransaccionBD, supplierId: string, cuentaId?: string): Promise<string | null> {
  const where = otrasPrincipales(supplierId, cuentaId);
  const anterior = await tx.supplierBankAccount.findFirst({ where, select: { iban: true } });
  await tx.supplierBankAccount.updateMany({ where, data: { esPrincipal: false } });
  return anterior?.iban ?? null;
}

/** La cuenta ha pasado a ser la principal: historial (con la de antes) y rastro general. */
async function anotarPrincipal(tx: TransaccionBD, actor: ActorCuenta, supplierId: string, cuenta: { id: string; iban: string }, ibanAnterior: string | null): Promise<void> {
  const descripcion = `Cuenta bancaria ${cuenta.iban} marcada como principal${ibanAnterior ? ` (antes, ${ibanAnterior})` : ''}`;
  await logBankAccountChange({ supplierId, companyId: actor.companyId }, 'update', { ibanAnterior, iban: cuenta.iban, descripcion }, actor.usuarioEmail, tx);
  await rastroCuenta(tx, actor, supplierId, 'CUENTA_PRINCIPAL_PROVEEDOR', { cuentaId: cuenta.id, ibanAnterior, ibanNuevo: cuenta.iban });
}

/**
 * Validar formato IBAN (robusto: checksum mod-97, longitud por país, estructura).
 */
function validarIBAN(iban: string): { valid: boolean; error?: string } {
  const validation = validateIban(iban);
  return {
    valid: validation.valid,
    error: validation.error,
  };
}

/**
 * Crear una cuenta bancaria para un proveedor.
 * Si esPrincipal=true, desmarca la anterior.
 */
export async function createBankAccount(supplierId: string, data: SupplierBankAccountInput, actor?: ActorCuenta): Promise<SupplierBankAccountOutput> {
  if (!data.iban || !data.iban.trim()) {
    throw badRequest('El IBAN es requerido.');
  }

  const ibanValidation = validarIBAN(data.iban);
  if (!ibanValidation.valid) {
    throw badRequest(`IBAN inválido: ${ibanValidation.error || 'formato incorrecto'}`);
  }

  // Verificar que el proveedor existe
  const supplier = await prisma.supplier.findUnique({ where: { id: String(supplierId) } });
  if (!supplier) throw notFound('Proveedor no encontrado.');

  // Verificar que no existe otro IBAN igual en este proveedor
  const exists = await prisma.supplierBankAccount.findFirst({
    where: { supplierId: String(supplierId), iban: data.iban.replace(/\s/g, '').toUpperCase() },
  });
  if (exists) throw badRequest('Este IBAN ya existe para este proveedor.');

  const account = await prisma.$transaction(async (tx) => {
    await bloquearProveedor(tx, String(supplierId));
    // Si es principal, desmarca otros
    const principalAnterior = data.esPrincipal ? await desmarcarPrincipal(tx, String(supplierId)) : null;
    const nueva = await tx.supplierBankAccount.create({
      data: {
        supplierId: String(supplierId),
        iban: data.iban.replace(/\s/g, '').toUpperCase(),
        bic: data.bic ? data.bic.trim().toUpperCase() : null,
        banco: data.banco ? data.banco.trim() : null,
        alias: data.alias ? data.alias.trim() : 'Cuenta principal',
        formaPagoPorDefecto: data.formaPagoPorDefecto || 'transferencia',
        esPrincipal: data.esPrincipal || false,
        observaciones: data.observaciones || null,
      },
    });
    if (actor) {
      const como = data.esPrincipal ? ` como principal${principalAnterior ? ` (antes, ${principalAnterior})` : ''}` : '';
      await logBankAccountChange(
        { supplierId: String(supplierId), companyId: actor.companyId },
        'create',
        { ibanAnterior: principalAnterior, iban: nueva.iban, descripcion: `Cuenta bancaria ${nueva.iban} creada${como}` },
        actor.usuarioEmail,
        tx,
      );
      if (data.esPrincipal) await rastroCuenta(tx, actor, String(supplierId), 'CUENTA_PRINCIPAL_PROVEEDOR', { cuentaId: nueva.id, ibanAnterior: principalAnterior, ibanNuevo: nueva.iban });
    }
    return nueva;
  }, AISLAMIENTO_CUENTAS);

  return formatBankAccount(account);
}

/**
 * Actualizar una cuenta bancaria.
 */
export async function updateBankAccount(supplierId: string, accountId: string, data: SupplierBankAccountInput, actor?: ActorCuenta): Promise<SupplierBankAccountOutput> {
  const cuentaVista = await prisma.supplierBankAccount.findFirst({
    where: { id: String(accountId), supplierId: String(supplierId) },
  });
  if (!cuentaVista) throw notFound('Cuenta bancaria no encontrada.');

  // Si se actualiza IBAN, validar formato y unicidad
  if (data.iban && data.iban !== cuentaVista.iban) {
    const ibanValidation = validarIBAN(data.iban);
    if (!ibanValidation.valid) {
      throw badRequest(`IBAN inválido: ${ibanValidation.error || 'formato incorrecto'}`);
    }
    const exists = await prisma.supplierBankAccount.findFirst({
      where: {
        supplierId: String(supplierId),
        iban: data.iban.replace(/\s/g, '').toUpperCase(),
        id: { not: String(accountId) },
      },
    });
    if (exists) throw badRequest('Este IBAN ya existe para este proveedor.');
  }

  const updated = await prisma.$transaction(async (tx) => {
    await bloquearProveedor(tx, String(supplierId));
    // Como esta ahora, ya bloqueada: de aqui sale el «IBAN anterior».
    const account = await tx.supplierBankAccount.findFirst({ where: { id: String(accountId), supplierId: String(supplierId) } });
    if (!account) throw notFound('Cuenta bancaria no encontrada.');

    // Si ahora es principal, desmarca otros (también si ya lo era y había otra marcada)
    const pasaAPrincipal =
      !!data.esPrincipal && (!account.esPrincipal || (await tx.supplierBankAccount.count({ where: otrasPrincipales(account.supplierId, account.id) })) > 0);
    const principalAnterior = pasaAPrincipal ? await desmarcarPrincipal(tx, String(supplierId), account.id) : null;

    const cuenta = await tx.supplierBankAccount.update({
      where: { id: String(accountId) },
      data: {
        ...(data.iban !== undefined ? { iban: data.iban.replace(/\s/g, '').toUpperCase() } : {}),
        ...(data.bic !== undefined ? { bic: data.bic ? data.bic.trim().toUpperCase() : null } : {}),
        ...(data.banco !== undefined ? { banco: data.banco ? data.banco.trim() : null } : {}),
        ...(data.alias !== undefined ? { alias: data.alias ? data.alias.trim() : 'Cuenta principal' } : {}),
        ...(data.formaPagoPorDefecto !== undefined ? { formaPagoPorDefecto: data.formaPagoPorDefecto } : {}),
        ...(data.esPrincipal !== undefined ? { esPrincipal: data.esPrincipal } : {}),
        ...(data.observaciones !== undefined ? { observaciones: data.observaciones || null } : {}),
      },
    });
    if (!actor) return cuenta;

    const proveedor = { supplierId: String(supplierId), companyId: actor.companyId };
    const cambiaIban = cuenta.iban !== account.iban;
    const dejaDeSerPrincipal = data.esPrincipal === false && account.esPrincipal;
    if (cambiaIban) {
      const descripcion = `IBAN de la cuenta cambiado de ${account.iban} a ${cuenta.iban}`;
      await logBankAccountChange(proveedor, 'update', { ibanAnterior: account.iban, iban: cuenta.iban, descripcion }, actor.usuarioEmail, tx);
      await rastroCuenta(tx, actor, String(supplierId), 'CAMBIAR_IBAN_PROVEEDOR', { cuentaId: cuenta.id, ibanAnterior: account.iban, ibanNuevo: cuenta.iban });
    }
    if (pasaAPrincipal) await anotarPrincipal(tx, actor, String(supplierId), cuenta, principalAnterior);
    if (dejaDeSerPrincipal) {
      await logBankAccountChange(proveedor, 'update', { ibanAnterior: cuenta.iban, iban: null, descripcion: `Cuenta bancaria ${cuenta.iban} deja de ser la principal` }, actor.usuarioEmail, tx);
      await rastroCuenta(tx, actor, String(supplierId), 'CUENTA_PRINCIPAL_PROVEEDOR', { cuentaId: cuenta.id, ibanAnterior: cuenta.iban, ibanNuevo: null });
    }
    if (!cambiaIban && !pasaAPrincipal && !dejaDeSerPrincipal) {
      await logBankAccountChange(proveedor, 'update', { iban: cuenta.iban, descripcion: `Cuenta bancaria ${cuenta.iban} actualizada` }, actor.usuarioEmail, tx);
    }
    return cuenta;
  }, AISLAMIENTO_CUENTAS);

  return formatBankAccount(updated);
}

/**
 * Eliminar una cuenta bancaria.
 */
export async function deleteBankAccount(supplierId: string, accountId: string, actor?: ActorCuenta): Promise<void> {
  await prisma.$transaction(async (tx) => {
    await bloquearProveedor(tx, String(supplierId));
    // Como esta ahora, ya bloqueada: el historial lleva el IBAN que de verdad se borra (C1-02).
    const account = await tx.supplierBankAccount.findFirst({ where: { id: String(accountId), supplierId: String(supplierId) } });
    if (!account) throw notFound('Cuenta bancaria no encontrada.');
    await tx.supplierBankAccount.delete({ where: { id: String(accountId) } });
    if (actor) {
      const cambio = { iban: account.iban, descripcion: `Cuenta bancaria ${account.iban} eliminada` };
      await logBankAccountChange({ supplierId: String(supplierId), companyId: actor.companyId }, 'delete', cambio, actor.usuarioEmail, tx);
    }
  }, AISLAMIENTO_CUENTAS);
}

/**
 * Listar cuentas bancarias de un proveedor.
 */
export async function listBankAccountsBySupplier(supplierId: string): Promise<SupplierBankAccountOutput[]> {
  const accounts = await prisma.supplierBankAccount.findMany({
    where: { supplierId: String(supplierId) },
    orderBy: [{ esPrincipal: 'desc' }, { createdAt: 'desc' }],
  });

  return accounts.map(formatBankAccount);
}

/**
 * Obtener una cuenta bancaria específica.
 */
export async function getBankAccount(supplierId: string, accountId: string): Promise<SupplierBankAccountOutput> {
  const account = await prisma.supplierBankAccount.findFirst({
    where: { id: String(accountId), supplierId: String(supplierId) },
  });
  if (!account) throw notFound('Cuenta bancaria no encontrada.');

  return formatBankAccount(account);
}

/**
 * Marcar una cuenta como principal (desmarca otras).
 */
export async function setBankAccountPrincipal(supplierId: string, accountId: string, actor?: ActorCuenta): Promise<SupplierBankAccountOutput> {
  const updated = await prisma.$transaction(async (tx) => {
    await bloquearProveedor(tx, String(supplierId));
    const account = await tx.supplierBankAccount.findFirst({ where: { id: String(accountId), supplierId: String(supplierId) } });
    if (!account) throw notFound('Cuenta bancaria no encontrada.');
    // Ya lo es, y es la única: no cambia nada (ni se anota un cambio).
    if (account.esPrincipal && !(await tx.supplierBankAccount.count({ where: otrasPrincipales(account.supplierId, account.id) }))) return account;
    // Desmarca todas las demás y marca esta como principal
    const principalAnterior = await desmarcarPrincipal(tx, String(supplierId), account.id);
    const cuenta = await tx.supplierBankAccount.update({
      where: { id: String(accountId) },
      data: { esPrincipal: true },
    });
    if (actor) await anotarPrincipal(tx, actor, String(supplierId), cuenta, principalAnterior);
    return cuenta;
  }, AISLAMIENTO_CUENTAS);

  return formatBankAccount(updated);
}

function formatBankAccount(a: any): SupplierBankAccountOutput {
  return {
    id: a.id,
    supplierId: a.supplierId,
    iban: a.iban,
    bic: a.bic || undefined,
    banco: a.banco || undefined,
    alias: a.alias,
    formaPagoPorDefecto: a.formaPagoPorDefecto,
    esPrincipal: a.esPrincipal,
    observaciones: a.observaciones || undefined,
    createdAt: a.createdAt,
    updatedAt: a.updatedAt,
  };
}
