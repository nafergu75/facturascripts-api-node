// Ayuda de las pruebas B9-2-02-R3 (arranque, nóminas y traspaso a la 4709): empresas de
// mentira y la forma de colar una operación entera entre la comprobación de la fecha y la
// transacción que graba, sin depender del reloj.
import { jest } from '@jest/globals';
import { randomBytes } from 'crypto';
import { prisma } from '../config/database';
import { asegurarPlanContableEmpresa } from '../services/chart-of-accounts.service';
import { crearEmpleado } from '../services/empleados.service';
import { contabilizarNominas, crearNomina } from '../services/nominas.service';
import { letraNif } from '../utils/nif';
import * as reintento from '../utils/reintento';
import { borrarEmpresas } from './b7-c1-limpieza';

export const SUFIJO = `${Date.now()}${randomBytes(3).toString('hex')}`;
/** El año pasado: siempre se puede cerrar y la prueba no depende del día en que se lance. */
export const Y = new Date().getUTCFullYear() - 1;
export const USUARIO = 'usuario-b9-2-02-r3';
export const empresas: string[] = [];

/** Empresa nueva, con su plan contable y sin exigir el cuadre de bancos al cerrar. */
export async function empresaNueva(prefijo: string): Promise<string> {
  const E = `${prefijo}-${empresas.length}-${SUFIJO}`;
  empresas.push(E);
  await prisma.company.create({ data: { id: E, name: 'B9-2-02-R3 SL', fsBaseUrl: 'http://localhost:8080', fsApiKeyEnc: 'k' } });
  await prisma.companyCierreConfig.create({ data: { companyId: E, exigirCuadreBancos: false, toleranciaCuadre: 0.01 } });
  await prisma.legalConfig.create({ data: { companyId: E, tipoSociedad: 'SL', pais: 'ES', denominacion: 'B9-2-02-R3 SL', nif: 'B10000008' } });
  await asegurarPlanContableEmpresa(E);
  return E;
}

export async function borrarEmpresasDePrueba(): Promise<void> {
  await prisma.auditLog.deleteMany({ where: { companyId: { in: empresas } } });
  await borrarEmpresas(empresas);
}

type Colada = { colado: boolean; resultado: unknown };

/** Cuela `intruso`, entero, justo antes de que la operación llame a conReintento (utils/reintento). */
export function colarAntesDeConReintento(intruso: () => Promise<unknown>): Colada {
  const real = reintento.conReintento;
  const estado: Colada = { colado: false, resultado: undefined };
  jest.spyOn(reintento, 'conReintento').mockImplementation((async (fn: () => Promise<unknown>, opciones?: Parameters<typeof real>[1]) => {
    if (!estado.colado) {
      estado.colado = true;
      estado.resultado = await intruso();
    }
    return real(fn, opciones);
  }) as typeof real);
  return estado;
}

/** Cuela `intruso`, entero, justo antes de que la operación abra su primera transacción. */
export function colarAntesDeLaTransaccion(intruso: () => Promise<unknown>): Colada {
  const real = prisma.$transaction.bind(prisma) as (...a: unknown[]) => Promise<unknown>;
  const estado: Colada = { colado: false, resultado: undefined };
  jest.spyOn(prisma, '$transaction').mockImplementation((async (...args: unknown[]) => {
    if (!estado.colado) {
      estado.colado = true;
      estado.resultado = await intruso();
    }
    return real(...args);
  }) as never);
  return estado;
}

export const enY = { fecha: { gte: new Date(Date.UTC(Y, 0, 1)), lt: new Date(Date.UTC(Y + 1, 0, 1)) } };
export const conSaldo = (m: Map<string, number>) => Object.fromEntries([...m].filter(([, v]) => v !== 0));
export const error = (p: Promise<unknown>) =>
  p.then(
    () => null,
    (e: { statusCode?: number; message?: string }) => e,
  );
/** Asientos de la empresa en esos estados (y, si se indica, de ese origen). */
export const asientos = (E: string, estados: string[], origen?: string) => prisma.journalEntry.count({ where: { companyId: E, estado: { in: estados }, ...(origen ? { origen } : {}) } });

/** Un asiento en firme del 1 de enero (1.000 en el banco contra capital): el año ya tiene algo que cerrar. */
export async function asientoInicial(E: string): Promise<void> {
  await prisma.journalEntry.create({
    data: {
      companyId: E,
      fecha: new Date(Date.UTC(Y, 0, 1)),
      numeroAsiento: 'INI-00001',
      descripcion: 'Aportación inicial de mentira',
      origen: 'MANUAL',
      estado: 'POSTED',
      lineas: {
        create: [
          { companyId: E, accountCode: '572', accountName: 'Bancos', debe: 1000, haber: 0 },
          { companyId: E, accountCode: '100', accountName: 'Capital social', debe: 0, haber: 1000 },
        ],
      },
    },
  });
}

/**
 * Empresa con un asiento inicial y la nómina de marzo del año pasado de un trabajador (NIF
 * inventado): 800 de bruto, 16 de IRPF, 733,20 de líquido y 240 de SS de la empresa. Con
 * `contabilizada`, ya en firme.
 */
export async function empresaConNomina(prefijo: string, contabilizada = false): Promise<string> {
  const E = await empresaNueva(prefijo);
  await asientoInicial(E);
  const d = await crearEmpleado(E, { nif: `20000004${letraNif(20000004)}`, nombre: 'Persona', apellidos: 'De Mentira', fechaAlta: `${Y}-01-15` });
  await crearNomina(E, { empleadoId: d.id, ejercicio: Y, mes: 3, brutoDinerario: 800, ssTrabajador: 50.8, irpf: 16, liquido: 733.2, ssEmpresa: 240 });
  if (contabilizada) await contabilizarNominas(E, Y, 3);
  return E;
}
