/**
 * Servicio de auditoría de proveedores (SupplierAudit).
 * Log append-only para registrar cambios en proveedores.
 * No se borran ni editan entradas: solo se crean nuevas.
 * D38: cada fila lleva la empresa, para poder consultar el historial aunque se borre el proveedor.
 */

import { prisma, type TransaccionBD } from '../../config/database';
import { notFound } from '../../utils/http-errors';

export interface SupplierAuditEntry {
  id: string;
  supplierId: string;
  usuarioEmail?: string;
  tipoAccion: 'create' | 'update' | 'delete';
  campo?: string;
  valorAnterior?: string;
  valorNuevo?: string;
  descripcion?: string;
  createdAt: Date;
}

/** El proveedor del que se anota algo, con su empresa. */
export interface ProveedorDeHistorial {
  supplierId: string;
  companyId: string;
}

/** Donde se escribe: suelto o dentro de la transaccion de quien llama. */
type Bd = TransaccionBD | typeof prisma;

/**
 * Registrar la creación de un proveedor.
 */
export async function logCreate(proveedor: ProveedorDeHistorial, usuarioEmail?: string, descripcion?: string): Promise<SupplierAuditEntry> {
  const entry = await prisma.supplierAudit.create({
    data: {
      supplierId: proveedor.supplierId,
      companyId: proveedor.companyId,
      usuarioEmail: usuarioEmail || null,
      tipoAccion: 'create',
      campo: null,
      valorAnterior: null,
      valorNuevo: null,
      descripcion: descripcion || 'Proveedor creado',
    },
  });

  return formatAuditEntry(entry);
}

/** Largo de valorAnterior y valorNuevo en la BD (String de Prisma: VARCHAR(191)). */
export const LARGO_VALOR_HISTORIAL = 191;

/**
 * Valor de un campo para el historial: en JSON y de 191 caracteres como mucho,
 * lo que cabe en la columna. Un texto mas largo (una web de hasta 255, un
 * nombre fiscal de 200) se recorta con «…» y sigue siendo JSON valido. Sin el
 * recorte, el cambio ya guardado daba un 500 (P2000) y no quedaba en el
 * historial.
 */
export function valorParaHistorial(valor: unknown): string | null {
  if (valor == null) return null;
  const json = JSON.stringify(valor);
  if (json === undefined) return null;
  if (json.length <= LARGO_VALOR_HISTORIAL) return json;
  if (typeof valor !== 'string') return `${json.slice(0, LARGO_VALOR_HISTORIAL - 1)}…`;
  // Por letras (no parte un emoji) y quitando lo que sobre tras escapar comillas o barras.
  const letras = Array.from(valor);
  let n = letras.length;
  let recortado = json;
  while (recortado.length > LARGO_VALOR_HISTORIAL && n > 0) {
    n = Math.max(0, n - Math.max(1, recortado.length - LARGO_VALOR_HISTORIAL + 1));
    recortado = JSON.stringify(`${letras.slice(0, n).join('')}…`);
  }
  return recortado;
}

/**
 * Registrar la actualización de un proveedor o entidad relacionada.
 * Graba el campo modificado y valores anterior/nuevo (recortados si no caben).
 */
export async function logUpdate(
  proveedor: ProveedorDeHistorial,
  campo: string,
  valorAnterior: any,
  valorNuevo: any,
  usuarioEmail?: string,
  descripcion?: string,
): Promise<SupplierAuditEntry> {
  const entry = await prisma.supplierAudit.create({
    data: {
      supplierId: proveedor.supplierId,
      companyId: proveedor.companyId,
      usuarioEmail: usuarioEmail || null,
      tipoAccion: 'update',
      campo,
      valorAnterior: valorParaHistorial(valorAnterior),
      valorNuevo: valorParaHistorial(valorNuevo),
      descripcion: descripcion || `Campo '${campo}' actualizado`,
    },
  });

  return formatAuditEntry(entry);
}

/**
 * Registrar la eliminación de un proveedor.
 */
export async function logDelete(proveedor: ProveedorDeHistorial, usuarioEmail?: string, descripcion?: string, db: Bd = prisma): Promise<SupplierAuditEntry> {
  const entry = await db.supplierAudit.create({
    data: {
      supplierId: proveedor.supplierId,
      companyId: proveedor.companyId,
      usuarioEmail: usuarioEmail || null,
      tipoAccion: 'delete',
      campo: null,
      valorAnterior: null,
      valorNuevo: null,
      descripcion: descripcion || 'Proveedor eliminado',
    },
  });

  return formatAuditEntry(entry);
}

/**
 * Registrar un cambio en contacto (crear/actualizar/eliminar).
 */
export async function logContactChange(
  proveedor: ProveedorDeHistorial,
  tipoAccion: 'create' | 'update' | 'delete',
  contactoNombre: string,
  usuarioEmail?: string,
): Promise<SupplierAuditEntry> {
  const descripcion = `Contacto '${contactoNombre}' ${tipoAccion === 'create' ? 'creado' : tipoAccion === 'update' ? 'actualizado' : 'eliminado'}`;

  const entry = await prisma.supplierAudit.create({
    data: {
      supplierId: proveedor.supplierId,
      companyId: proveedor.companyId,
      usuarioEmail: usuarioEmail || null,
      // La accion real (antes siempre 'update'): filtrar el historial por
      // creaciones o borrados no encontraba nada.
      tipoAccion,
      campo: 'contacto',
      valorAnterior: null,
      valorNuevo: contactoNombre,
      descripcion,
    },
  });

  return formatAuditEntry(entry);
}

/**
 * Registrar un cambio en cuenta bancaria. `ibanAnterior`, entero, cuando cambia el
 * IBAN o la cuenta principal (D38). El campo es siempre 'cuenta_bancaria': es el que
 * mira historialParaLector para tapar los IBAN a quien solo lee.
 */
export async function logBankAccountChange(
  proveedor: ProveedorDeHistorial,
  tipoAccion: 'create' | 'update' | 'delete',
  cambio: { ibanAnterior?: string | null; iban: string | null; descripcion: string },
  usuarioEmail?: string,
  db: Bd = prisma,
): Promise<SupplierAuditEntry> {
  const entry = await db.supplierAudit.create({
    data: {
      supplierId: proveedor.supplierId,
      companyId: proveedor.companyId,
      usuarioEmail: usuarioEmail || null,
      tipoAccion,
      campo: 'cuenta_bancaria',
      valorAnterior: cambio.ibanAnterior ?? null,
      valorNuevo: cambio.iban,
      descripcion: cambio.descripcion,
    },
  });

  return formatAuditEntry(entry);
}

/**
 * Historial de un proveedor de la empresa (más reciente primero), tambien si ya se
 * borro (D38). Con el proveedor en la empresa, todas sus filas, incluidas las antiguas
 * que no llevan empresa; borrado, solo las que la llevan y es esta. En cualquier otro
 * caso, el mismo 404 que da un proveedor que no existe.
 */
export async function historialDeProveedor(companyId: string, supplierId: string, tipoAccion?: 'create' | 'update' | 'delete'): Promise<SupplierAuditEntry[]> {
  const supplier = await prisma.supplier.findUnique({ where: { id: supplierId }, select: { companyId: true } });
  if (supplier) {
    if (supplier.companyId !== companyId) throw notFound('Proveedor no encontrado.');
  } else if (!(await prisma.supplierAudit.count({ where: { companyId, supplierId } }))) {
    throw notFound('Proveedor no encontrado.');
  }

  const entries = await prisma.supplierAudit.findMany({
    where: { supplierId, ...(supplier ? { OR: [{ companyId }, { companyId: null }] } : { companyId }), ...(tipoAccion ? { tipoAccion } : {}) },
    orderBy: { createdAt: 'desc' },
  });

  return entries.map(formatAuditEntry);
}

/**
 * Contar cambios en un periodo (para estadísticas).
 */
export async function countChanges(supplierId: string, fromDate?: Date, toDate?: Date): Promise<number> {
  const where: any = { supplierId: String(supplierId) };
  if (fromDate || toDate) {
    where.createdAt = {};
    if (fromDate) where.createdAt.gte = fromDate;
    if (toDate) where.createdAt.lte = toDate;
  }

  return await prisma.supplierAudit.count({ where });
}

function formatAuditEntry(a: any): SupplierAuditEntry {
  return {
    id: a.id,
    supplierId: a.supplierId,
    usuarioEmail: a.usuarioEmail || undefined,
    tipoAccion: a.tipoAccion,
    campo: a.campo || undefined,
    valorAnterior: a.valorAnterior || undefined,
    valorNuevo: a.valorNuevo || undefined,
    descripcion: a.descripcion || undefined,
    createdAt: a.createdAt,
  };
}
