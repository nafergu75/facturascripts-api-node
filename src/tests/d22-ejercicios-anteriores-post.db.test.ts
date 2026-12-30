/**
 * D22: guardar los datos de un ejercicio anterior (POST /accounting/closures/prior-years) devuelve
 * la fila entera, con los saldos por subcuenta que ya estuvieran guardados. Quien puede escribir en
 * Contabilidad y NO tiene Nóminas los recibe con las 465 y 460 en una sola fila, como al leerlos;
 * lo guardado no cambia. Con la ruta y los permisos de verdad. Necesita MySQL. Datos inventados.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import { prisma } from '../config/database';
import closuresRoutes from '../routes/accounting-closure.routes';
import { errorMiddleware } from '../middleware/error.middleware';
import { guardarSaldosComparativo } from '../services/puestaEnMarcha/puestaEnMarcha.service';

const E = `d22-anteriores-${Date.now()}`;
const SIN = ['contabilidad:read', 'contabilidad:write'];
const CON = [...SIN, 'nominas:read'];

async function guardar(permisos: string[], cuerpo: object) {
  const app = express();
  app.use(express.json());
  app.use('/companies/:companyId', (req, _res, next) => {
    req.user = { userId: 'u-d22', roles: ['x'], companies: [E], rolesPorEmpresa: { [E]: ['x'] }, permisosPorEmpresa: { [E]: permisos } } as never;
    req.companyId = req.params.companyId;
    next();
  });
  app.use('/companies/:companyId/accounting/closures', closuresRoutes);
  app.use(errorMiddleware);
  const r = await request(app).post(`/companies/${E}/accounting/closures/prior-years`).send(cuerpo);
  expect(r.status).toBe(201);
  return r.body.data.datos as { id: string; companyId: string; ingresos: string; datosJSON: string | null };
}

const CUENTAS = [
  { codigo: '1000000', nombre: 'Capital social', saldo: -3000 },
  { codigo: '4600007', nombre: 'Anticipo Fulano', saldo: 100.1 },
  { codigo: '4650001', nombre: 'Fulano Uno', saldo: -1873.45 },
  { codigo: '4650002', nombre: 'Fulano Dos', saldo: -987.65 },
];
const FUNDIDAS = [
  CUENTAS[0],
  { codigo: '460', nombre: 'Anticipos de remuneraciones', saldo: 100.1 },
  { codigo: '465', nombre: 'Remuneraciones pendientes de pago', saldo: -2861.1 },
];
const guardado = async (ejercicio: number) => (await prisma.priorYearData.findUniqueOrThrow({ where: { companyId_ejercicio: { companyId: E, ejercicio } } })).datosJSON;

describe('D22: respuesta del POST de ejercicios anteriores', () => {
  beforeAll(async () => {
    await prisma.company.create({ data: { id: E, name: 'D22 Anteriores SL', fsBaseUrl: '', fsApiKeyEnc: '' } });
    await guardarSaldosComparativo(E, 2024, CUENTAS, 'todo', 'Importado');
  });
  afterAll(async () => {
    await prisma.auditLog.deleteMany({ where: { companyId: E } });
    await prisma.priorYearData.deleteMany({ where: { companyId: E } });
    await prisma.company.deleteMany({ where: { id: E } });
  });

  it('al cambiar solo los ingresos, los saldos que ya había vuelven fundidos y siguen guardados enteros', async () => {
    const antes = await guardado(2024);
    const fila = await guardar(SIN, { ejercicio: 2024, ingresos: 500 });
    expect(Number(fila.ingresos)).toBe(500);
    // Sin los identificadores: el de la empresa lleva la hora y puede contener esas cifras por casualidad.
    const { id: _id, companyId: _empresa, ...datos } = fila;
    expect(JSON.stringify(datos)).not.toMatch(/Fulano|46[05]0\d|1873[.,]45|987[.,]65/);
    expect(JSON.parse(fila.datosJSON!).cuentas).toEqual(FUNDIDAS);
    expect(await guardado(2024)).toBe(antes);
  });

  it('un texto libre, que no se puede fundir, no vuelve en la respuesta y queda guardado', async () => {
    const texto = 'Fulano Uno 4650001: 1873,45';
    expect((await guardar(SIN, { ejercicio: 2023, datosJSON: texto })).datosJSON).toBeNull();
    expect(await guardado(2023)).toBe(texto);
  });

  it('con Nóminas vuelve todo como está guardado', async () => {
    const fila = await guardar(CON, { ejercicio: 2024, ingresos: 600 });
    expect(JSON.parse(fila.datosJSON!).cuentas).toEqual(CUENTAS);
  });
});
