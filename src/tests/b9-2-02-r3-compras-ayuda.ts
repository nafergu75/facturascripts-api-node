// Ayuda de las pruebas B9-2-02-R3 de compras (alta, corrección y anulación de facturas de
// gasto, aplicar un abono a mano y aprobar el borrador del lector): empresa y proveedor de
// mentira, y la forma de colar una operación entera entre la comprobación de la fecha y la
// transacción que graba, sin depender del reloj.
import { jest } from '@jest/globals';
import { randomBytes } from 'crypto';
import { prisma } from '../config/database';
import { asegurarPlanContableEmpresa } from '../services/chart-of-accounts.service';
import { borrarEmpresas } from './b7-c1-limpieza';

export const SUFIJO = `${Date.now()}${randomBytes(3).toString('hex')}`;
/** El año pasado: siempre se puede cerrar y la prueba no depende del día en que se lance. */
export const Y = new Date().getUTCFullYear() - 1;
export const USUARIO = 'usuario-b9-2-02-r3-compras';
export const empresas: string[] = [];

/** Empresa nueva con su plan contable y un proveedor. */
export async function empresaConProveedor(prefijo: string): Promise<{ E: string; supplierId: string }> {
  const E = `${prefijo}-${empresas.length}-${SUFIJO}`;
  empresas.push(E);
  await prisma.company.create({ data: { id: E, name: 'B9-2-02-R3 Compras SL', fsBaseUrl: 'http://localhost:8080', fsApiKeyEnc: 'k' } });
  await prisma.companyCierreConfig.create({ data: { companyId: E, exigirCuadreBancos: false, toleranciaCuadre: 0.01 } });
  await prisma.legalConfig.create({ data: { companyId: E, tipoSociedad: 'SL', pais: 'ES', denominacion: 'B9-2-02-R3 Compras SL', nif: 'B10000008' } });
  await asegurarPlanContableEmpresa(E);
  const supplierId = (await prisma.supplier.create({ data: { companyId: E, nombreFiscal: 'Proveedor de Mentira SL', nifCif: 'B20000006' } })).id;
  return { E, supplierId };
}

/** Cuerpo de una factura de gasto de 1.000 + 21 % de IVA, del día `mmdd` del año pasado. */
export const facturaGasto = (supplierId: string, mmdd: string, extra: Record<string, unknown> = {}) => ({
  proveedor: { id: supplierId },
  numeroFacturaProveedor: `S-${mmdd}`,
  fechaEmision: `${Y}-${mmdd}`,
  tipoGasto: 'SUMINISTROS',
  lineas: [{ descripcion: 'Luz', cantidad: 1, precioUnitario: 1000, tipoIva: 21 }],
  ...extra,
});

export async function borrarEmpresasDePrueba(): Promise<void> {
  await prisma.auditLog.deleteMany({ where: { companyId: { in: empresas } } });
  await borrarEmpresas(empresas);
}

export type Colada = { colado: boolean; resultado: unknown };

/**
 * Cuela `intruso`, entero, la primera vez que la operación llama a `objeto[metodo]` (una
 * función que el código llama después de comprobar la fecha y antes de grabar).
 */
export function colarAlLlamar<T extends object>(objeto: T, metodo: keyof T & string, intruso: () => Promise<unknown>): Colada {
  const o = objeto as unknown as Record<string, (...a: unknown[]) => unknown>;
  const real = o[metodo].bind(objeto);
  const estado: Colada = { colado: false, resultado: undefined };
  jest.spyOn(o, metodo).mockImplementation((async (...args: unknown[]) => {
    if (!estado.colado) {
      estado.colado = true;
      estado.resultado = await intruso();
    }
    return real(...args);
  }) as never);
  return estado;
}

/** Cuela `intruso`, entero, justo antes de que la operación abra su primera transacción. */
export const colarAntesDeLaTransaccion = (intruso: () => Promise<unknown>): Colada => colarAlLlamar(prisma as unknown as Record<string, unknown>, '$transaction', intruso);

export const enY = { fecha: { gte: new Date(Date.UTC(Y, 0, 1)), lt: new Date(Date.UTC(Y + 1, 0, 1)) } };
export const conSaldo = (m: Map<string, number>) => Object.fromEntries([...m].filter(([, v]) => v !== 0));
export const error = (p: Promise<unknown>) =>
  p.then(
    () => null,
    (e: { statusCode?: number; message?: string; details?: Record<string, unknown> }) => e,
  );
/** Asientos de facturas de gasto de la empresa en esos estados. */
export const asientosDeGasto = (E: string, estados: string[]) => prisma.journalEntry.count({ where: { companyId: E, origen: 'FACTURA_GASTO', estado: { in: estados } } });
