// Ayuda de las pruebas d37k (rastro dentro de la transacción en el archivo de cierres, los ejercicios,
// las cuentas anuales, los libros y los expedientes): empresa propia con su administrador, cliente HTTP
// sobre la app real y limpieza al acabar. Datos inventados.
import { jest } from '@jest/globals';
import { randomBytes } from 'crypto';
import { rm } from 'fs/promises';
import request from 'supertest';
import { app } from '../app';
import { prisma } from '../config/database';
import { authService } from '../services/auth.service';
import * as auditoria from '../services/auditoria.service';
import { hashPassword } from '../utils/password';
import { controlCif } from '../utils/nif';
import * as almacen from '../utils/storage';
import { listObjects } from '../utils/storage';
import { borrarEmpresas } from './b7-c1-limpieza';
import { como } from './b7-e1-ayuda';

function hostDeLaBd(): string {
  try {
    return new URL(process.env.DATABASE_URL ?? '').hostname;
  } catch {
    return '';
  }
}
export const BD_DE_PRUEBAS = process.env.CI === 'true' || ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(hostDeLaBd());

/** El rastro dentro de la transacción no se puede grabar (la tabla de auditoría falla). */
export function rastroCaido() {
  return jest.spyOn(auditoria, 'registrarAuditoriaEnTransaccion').mockRejectedValue(new Error('rastro caído') as never);
}

/**
 * Doble clic durante un fallo de la base: la primera operación se queda dentro de su transacción
 * hasta que la segunda ya ha subido su fichero, y entonces su rastro falla; la segunda no confirma
 * hasta que la primera ha terminado de deshacerse. Las esperas tienen tope: con una sola conexión
 * la segunda no puede avanzar mientras la primera no suelta la suya, y entonces van una tras otra.
 */
export async function dobleClicConLaPrimeraCaida<T>(operacion: () => PromiseLike<T>): Promise<[T, T]> {
  const senal = () => {
    let dar = () => {};
    const hecha = new Promise<void>((r) => (dar = r));
    return { dar, hecha };
  };
  const dentro = senal();
  const segundaSubida = senal();
  const primeraDeshecha = senal();
  const conTope = async (p: Promise<void>, ms: number) => {
    let reloj: NodeJS.Timeout | undefined;
    await Promise.race([p, new Promise<void>((r) => (reloj = setTimeout(r, ms)))]);
    clearTimeout(reloj);
  };
  const subir = almacen.putObject;
  let subidas = 0;
  const espiaSubida = jest.spyOn(almacen, 'putObject').mockImplementation(async (...a) => {
    const ref = await subir(...a);
    if (++subidas === 2) segundaSubida.dar();
    return ref;
  });
  const grabar = auditoria.registrarAuditoriaEnTransaccion;
  let rastros = 0;
  const espiaRastro = jest.spyOn(auditoria, 'registrarAuditoriaEnTransaccion').mockImplementation(async (tx, linea) => {
    if (++rastros === 1) {
      dentro.dar();
      await conTope(segundaSubida.hecha, 6_000);
      throw new Error('rastro caído');
    }
    await conTope(primeraDeshecha.hecha, 3_000);
    return grabar(tx, linea);
  });
  try {
    const primera = Promise.resolve(operacion()).finally(primeraDeshecha.dar);
    await conTope(dentro.hecha, 30_000);
    return await Promise.all([primera, Promise.resolve(operacion())]);
  } finally {
    espiaSubida.mockRestore();
    espiaRastro.mockRestore();
  }
}

export interface Entorno {
  E: string;
  admin: string;
  c: ReturnType<typeof como> & { patch: (ruta: string, body?: object) => request.Test };
  /** Filas de auditoría de la empresa con esa acción. */
  rastro: (accion: string) => ReturnType<typeof buscarRastro>;
  /** Claves de los ficheros guardados de la empresa. */
  ficheros: () => Promise<string[]>;
  limpiar: () => Promise<void>;
}

const buscarRastro = (companyId: string, action: string) => prisma.auditLog.findMany({ where: { companyId, action }, orderBy: { timestamp: 'asc' } });

export async function prepararEntorno(): Promise<Entorno> {
  const sufijo = `${Date.now()}${randomBytes(3).toString('hex')}`;
  const contrasena = randomBytes(18).toString('base64url');
  const siete = String(randomBytes(4).readUInt32BE(0) % 10_000_000).padStart(7, '0');
  const E = (await prisma.company.create({ data: { name: `D37k ${sufijo}`, fsBaseUrl: '', fsApiKeyEnc: '', isActive: true }, select: { id: true } })).id;
  await prisma.companyCierreConfig.create({ data: { companyId: E, exigirCuadreBancos: false, toleranciaCuadre: 0.01 } });
  await prisma.legalConfig.create({ data: { companyId: E, tipoSociedad: 'SL', pais: 'ES', denominacion: `D37k ${sufijo} SL`, nif: `B${siete}${controlCif(siete).cifra}` } });
  const email = `d37k-${sufijo}@test.local`;
  const admin = (await prisma.user.create({ data: { email, passwordHash: await hashPassword(contrasena), memberships: { create: { companyId: E, role: 'admin' } } }, select: { id: true } })).id;
  const token = (await authService.login({ email, password: contrasena })).token;
  const carpetas = [`accounting-closures/${E}`, `registro-mercantil/${E}`];
  return {
    E,
    admin,
    c: { ...como(token), patch: (ruta, body = {}) => request(app).patch(ruta).set('Authorization', `Bearer ${token}`).send(body) },
    rastro: (accion) => buscarRastro(E, accion),
    ficheros: async () => (await Promise.all(carpetas.map((k) => listObjects(`${k}/`)))).flat().map((o) => o.key).sort(),
    limpiar: async () => {
      await prisma.auditLog.deleteMany({ where: { OR: [{ userId: admin }, { companyId: E }] } });
      await borrarEmpresas([E]);
      await prisma.user.deleteMany({ where: { id: admin } });
      for (const k of carpetas) await rm(`storage/${k}`, { recursive: true, force: true });
    },
  };
}
