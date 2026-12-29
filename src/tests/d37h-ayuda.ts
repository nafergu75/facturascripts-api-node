// Ayuda de las pruebas D37 de los asientos fiscales (liquidación del IVA, Impuesto sobre
// Sociedades, aplicación del resultado y traspaso a la 4709): una empresa de mentira con su
// administrador sobre la app REAL, y la forma de que falle SOLO la fila de rastro de una acción.
import { jest } from '@jest/globals';
import { randomBytes } from 'crypto';
import { prisma } from '../config/database';
import * as auditoria from '../services/auditoria.service';
import { authService } from '../services/auth.service';
import { hashPassword } from '../utils/password';
import { como, type Cliente } from './b7-e1-ayuda';
import { borrarEmpresasDePrueba, empresaNueva, SUFIJO } from './b9-2-02-r3-ayuda';

const usuarios: string[] = [];

export interface EmpresaConAdmin {
  E: string;
  admin: string;
  c: Cliente;
}

/** Empresa nueva con su plan contable y un administrador con la sesión iniciada. */
export async function empresaConAdmin(prefijo: string): Promise<EmpresaConAdmin> {
  const E = await empresaNueva(prefijo);
  const email = `${prefijo}-${SUFIJO}@test.local`;
  const contrasena = randomBytes(18).toString('base64url');
  const admin = (await prisma.user.create({ data: { email, passwordHash: await hashPassword(contrasena), memberships: { create: { companyId: E, role: 'admin' } } }, select: { id: true } })).id;
  usuarios.push(admin);
  return { E, admin, c: como((await authService.login({ email, password: contrasena })).token) };
}

export async function limpiarEmpresas(): Promise<void> {
  await prisma.auditLog.deleteMany({ where: { userId: { in: usuarios } } });
  await borrarEmpresasDePrueba();
  await prisma.user.deleteMany({ where: { id: { in: usuarios } } });
}

/** Asientos en firme de mentira: [fecha, [[cuenta, debe, haber], ...]]. */
export async function apuntar(E: string, apuntes: Array<[string, Array<[string, number, number]>]>): Promise<void> {
  for (const [i, [fecha, lineas]] of apuntes.entries()) {
    await prisma.journalEntry.create({
      data: {
        companyId: E,
        fecha: new Date(`${fecha}T00:00:00Z`),
        numeroAsiento: `D37H-${i + 1}`,
        descripcion: `Apunte de prueba ${fecha}`,
        origen: 'AJUSTE_MANUAL',
        estado: 'POSTED',
        lineas: { create: lineas.map(([accountCode, debe, haber]) => ({ accountCode, accountName: accountCode, debe, haber, companyId: E })) },
      },
    });
  }
}

/**
 * La fila de rastro de esa acción no se puede grabar, vaya dentro o fuera de la transacción. Las
 * demás (p. ej. REVERTIR_ASIENTO, que ya iba dentro) se graban como siempre: así se ve que se deshacen.
 */
export function rastroCaido(accion: string): void {
  const real = auditoria.registrarAuditoriaEnTransaccion;
  jest.spyOn(auditoria, 'registrarAuditoriaEnTransaccion').mockImplementation(async (tx, log) => {
    if (log.action === accion) throw new Error('rastro caído');
    return real(tx, log);
  });
  // La de fuera de la transacción se traga el fallo: no graba nada y sigue.
  jest.spyOn(auditoria, 'registrarAuditoria').mockResolvedValue(undefined);
}

export const filas = (E: string, action: string) => prisma.auditLog.findMany({ where: { companyId: E, action }, orderBy: { timestamp: 'asc' } });

/** Lo que una operación deshecha no puede mover: los asientos, sus líneas y todo el rastro de la empresa. */
export async function foto(E: string) {
  const asientos = await prisma.journalEntry.findMany({
    where: { companyId: E },
    select: { id: true, estado: true, invoiceType: true, updatedAt: true, _count: { select: { lineas: true } } },
    orderBy: { id: 'asc' },
  });
  return { asientos, rastro: await prisma.auditLog.count({ where: { companyId: E } }) };
}
