/**
 * Ayuda de las pruebas B9 de ventas: una empresa desechable con su administrador y
 * la app REAL (token con su sesión, empresa de la ruta y authorize). Necesita MySQL.
 */
import { randomBytes } from 'crypto';
import request from 'supertest';
import { Prisma, PrismaClient } from '@prisma/client';
import { createApp } from '../app';
import { prisma } from '../config/database';
import { authService } from '../services/auth.service';
import { listarSeries } from '../services/series.service';
import { exigirPlanAnteriorAntesDeAlta } from '../services/terceros/planAnteriorAlta';
import { hashPassword } from '../utils/password';

function hostDeLaBd(): string {
  try {
    return new URL(process.env.DATABASE_URL ?? '').hostname;
  } catch {
    return '';
  }
}
export const BD_DE_PRUEBAS = process.env.CI === 'true' || ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(hostDeLaBd());

export type Respuesta = { status: number; body: any };
export type Verbo = 'get' | 'post' | 'put' | 'delete';

export interface EmpresaDePrueba {
  id: string;
  clienteId: string;
  pide: (verbo: Verbo, ruta: string, cuerpo?: unknown) => Promise<Respuesta>;
  limpiar: () => Promise<void>;
}

/** Empresa con datos legales, plan contable, series, un cliente y un administrador con su token. */
export async function empresaDePrueba(prefijo: string, opciones: { planContable?: boolean } = {}): Promise<EmpresaDePrueba> {
  const sufijo = `${Date.now()}${randomBytes(3).toString('hex')}`;
  const id = `${prefijo}-${sufijo}`;
  const email = `${prefijo}-${sufijo}@test.local`;
  const contrasena = randomBytes(18).toString('base64url');
  const app = createApp({ limiteIp: 100_000, limiteUsuario: 100_000 });

  await prisma.company.create({ data: { id, name: `Empresa ${id}`, fsBaseUrl: 'http://localhost:8080', fsApiKeyEnc: 'k' } });
  await prisma.legalConfig.create({ data: { companyId: id, denominacion: `Empresa ${id}`, nif: 'B10000008' } });
  await prisma.ajustesFiscales.create({ data: { companyId: id, inicioEnApp: '2026-01-01' } });
  await exigirPlanAnteriorAntesDeAlta(id, true, 'test');
  await listarSeries(id);
  if (opciones.planContable) {
    const { asegurarPlanContableEmpresa } = await import('../services/chart-of-accounts.service');
    await asegurarPlanContableEmpresa(id);
  }
  const clienteId = (await prisma.customer.create({ data: { companyId: id, nombreFiscal: 'Cliente de Mentira SL', nifCif: 'B20000006' } })).id;
  await prisma.user.create({ data: { email, passwordHash: await hashPassword(contrasena), memberships: { create: { companyId: id, role: 'admin' } } } });
  const token = (await authService.login({ email, password: contrasena })).token;

  const pide = (verbo: Verbo, ruta: string, cuerpo?: unknown): Promise<Respuesta> => {
    const r = request(app)[verbo](`/companies/${id}${ruta}`).set('Authorization', `Bearer ${token}`);
    return (cuerpo === undefined ? r : r.send(cuerpo as object)).then((x) => ({ status: x.status, body: x.body }));
  };

  /** Borra todo lo de esta empresa (y solo eso), con un cliente sin las extensiones de la app. */
  const limpiar = async (): Promise<void> => {
    const bruto = new PrismaClient();
    type Delegado = { deleteMany: (a: unknown) => Promise<unknown> };
    const tabla = (modelo: string) => (bruto as unknown as Record<string, Delegado>)[modelo[0].toLowerCase() + modelo.slice(1)];
    const conEmpresa = Prisma.dmmf.datamodel.models.filter((m) => m.name !== 'Company' && m.fields.some((f) => f.name === 'companyId')).map((m) => m.name);
    try {
      const usuarios = (await bruto.user.findMany({ where: { email }, select: { id: true } })).map((u) => u.id);
      await bruto.auditLog.deleteMany({ where: { OR: [{ companyId: id }, { userId: { in: usuarios } }] } });
      for (let pasada = 0; pasada < 6; pasada++) {
        let fallos = 0;
        await bruto.incomeInvoiceLine.deleteMany({ where: { invoice: { companyId: id } } }).catch(() => fallos++);
        for (const m of conEmpresa) await tabla(m).deleteMany({ where: { companyId: id } }).catch(() => fallos++);
        if (!fallos) break;
      }
      await bruto.user.deleteMany({ where: { id: { in: usuarios } } });
      await bruto.company.deleteMany({ where: { id } });
    } finally {
      await bruto.$disconnect();
    }
  };

  return { id, clienteId, pide, limpiar };
}

export const linea = (precioUnitario: number, tipoIva = 21, cantidad = 1) => ({ descripcion: 'Servicio', cantidad, precioUnitario, tipoIva });
