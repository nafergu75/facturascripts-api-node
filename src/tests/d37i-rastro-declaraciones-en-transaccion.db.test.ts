/**
 * D37 (pieza de declaraciones de la AEAT): el rastro de poner número a una declaración,
 * marcarla como presentada, preparar o cancelar su rectificación y marcarla como no
 * presentada se graba DENTRO de la transacción de la operación. Si no se puede grabar, no
 * queda nada hecho y el error llega a quien lo pidió; si va bien, queda UNA fila como siempre.
 *
 * Necesita MySQL. Los casos van en orden: cada uno parte de lo que dejó el anterior.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, jest } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import { prisma } from '../config/database';
import * as auditoria from '../services/auditoria.service';
import declaracionesAeatRoutes from '../routes/declaraciones-aeat.routes';
import impuestosModuloRoutes from '../routes/impuestosModulo.routes';
import { errorMiddleware } from '../middleware/error.middleware';
import { borrarEmpresas } from './b7-c1-limpieza';

const E = `d37i-decl-${Date.now()}`;
const U = `u-${E}`;

const app = express();
app.use(express.json());
app.use('/companies/:companyId', (req, _res, next) => {
  req.user = { userId: U, roles: ['admin'], companies: [E], rolesPorEmpresa: { [E]: ['admin'] } } as never;
  req.companyId = req.params.companyId;
  next();
});
app.use('/companies/:companyId/tax-models', declaracionesAeatRoutes);
app.use('/companies/:companyId/impuestos', impuestosModuloRoutes);
app.use(errorMiddleware);
const ruta = (r: string) => `/companies/${E}${r}`;

/** El rastro no se puede grabar dentro de la transacción (la tabla de auditoría falla). */
const rastroCaido = () => jest.spyOn(auditoria, 'registrarAuditoriaEnTransaccion').mockRejectedValue(new Error('rastro caído') as never);
const rastro = (action: string) => prisma.auditLog.findMany({ where: { companyId: E, action } });
/** Todo lo guardado de los modelos de la empresa, para comparar antes y después. */
const guardado = async () =>
  JSON.stringify([
    await prisma.declaracionAeat.findMany({ where: { companyId: E }, orderBy: { id: 'asc' } }),
    await prisma.modeloImpuesto.findMany({ where: { companyId: E }, orderBy: { id: 'asc' } }),
  ]);

/** Con el rastro caído: error 500, nada cambia y no queda ninguna fila nueva. */
async function seDeshace(accion: string, pedir: () => request.Test) {
  const antes = await guardado();
  const filas = (await rastro(accion)).length;
  rastroCaido();
  const r = await pedir();
  jest.restoreAllMocks();
  expect(r.status).toBe(500);
  expect(await guardado()).toBe(antes);
  expect(await rastro(accion)).toHaveLength(filas);
}

const DE_347 = { ejercicio: 2025 };
const DE_111 = { ejercicio: 2025, periodo: '1T' };
const justificante = { numero: '1112025000001', fecha: '2025-04-15' };

describe('D37: el rastro de las declaraciones va dentro de su transacción', () => {
  beforeAll(async () => {
    await prisma.company.create({ data: { id: E, name: 'Declaraciones D37i', fsBaseUrl: '', fsApiKeyEnc: '' } });
    await prisma.legalConfig.create({
      data: { companyId: E, denominacion: 'Declaraciones Turia, S.L.', nif: 'B46000006', telefono: '961 23 45 67', personaContacto: 'García Pérez Ana', cnae: '4646' },
    });
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });
  afterAll(() => borrarEmpresas([E]));

  describe('número identificativo', () => {
    const pedir = () => request(app).post(ruta('/tax-models/347/declaraciones/numero')).send(DE_347);
    it('sin rastro no se gasta el número', () => seDeshace('NUMERO_347', pedir));
    it('con rastro queda una fila, y volver a pedirlo no deja otra', async () => {
      expect((await pedir()).status).toBe(200);
      expect((await pedir()).status).toBe(200);
      const filas = await rastro('NUMERO_347');
      expect(filas).toHaveLength(1);
      expect(filas[0]).toMatchObject({ userId: U, resourceType: 'modelo_fiscal', resourceId: '347-2025-0A', meta: { numero: '3472025000001' } });
    });
  });

  describe('presentado', () => {
    const pedir = () => request(app).post(ruta('/tax-models/111/presentado')).send({ ...DE_111, justificante });
    it('sin rastro no queda presentado', () => seDeshace('MARCAR_111_PRESENTADO', pedir));
    it('con rastro queda una fila', async () => {
      expect((await pedir()).status).toBe(200);
      const filas = await rastro('MARCAR_111_PRESENTADO');
      expect(filas).toHaveLength(1);
      expect(filas[0]).toMatchObject({ userId: U, resourceType: 'modelo_fiscal', resourceId: '111-2025-1T' });
      expect(filas[0].meta).toEqual({ secuencia: 1, tipo: 'N', numero: null, justificante: justificante.numero });
    });
  });

  describe('rectificación', () => {
    const preparar = () => request(app).post(ruta('/tax-models/111/declaraciones/rectificacion')).send({ ...DE_111, tipo: 'C' });
    const cancelar = () => request(app).delete(ruta('/tax-models/111/declaraciones/rectificacion?ejercicio=2025&periodo=1T'));
    it('sin rastro no se prepara', () => seDeshace('RECTIFICACION_111', preparar));
    it('con rastro queda una fila', async () => {
      expect((await preparar()).status).toBe(201);
      const filas = await rastro('RECTIFICACION_111');
      expect(filas).toHaveLength(1);
      expect(filas[0]).toMatchObject({ userId: U, resourceType: 'modelo_fiscal', resourceId: '111-2025-1T' });
      expect(filas[0].meta).toEqual({ tipo: 'C', secuencia: 2, numero: null, anterior: justificante.numero });
    });
    it('sin rastro no se cancela', () => seDeshace('CANCELAR_RECTIFICACION_111', cancelar));
    it('al cancelarla queda una fila', async () => {
      expect((await cancelar()).status).toBe(200);
      const filas = await rastro('CANCELAR_RECTIFICACION_111');
      expect(filas).toHaveLength(1);
      expect(filas[0]).toMatchObject({ userId: U, resourceType: 'modelo_fiscal', resourceId: '111-2025-1T', meta: null });
    });
    it('cancelar sin nada en preparación responde 400 y no deja rastro', async () => {
      expect((await cancelar()).status).toBe(400);
      expect(await rastro('CANCELAR_RECTIFICACION_111')).toHaveLength(1);
    });
  });

  describe('no presentado', () => {
    const pedir = async () => {
      const f = await prisma.modeloImpuesto.findFirstOrThrow({ where: { companyId: E, codigo: '111', ejercicio: 2025, periodo: '1T' } });
      return ruta(`/impuestos/modelos/${f.id}/no-presentado`);
    };
    it('sin rastro sigue presentado', async () => {
      const r = await pedir();
      await seDeshace('NO_PRESENTADO_111', () => request(app).post(r));
    });
    it('con rastro queda una fila', async () => {
      expect((await request(app).post(await pedir())).status).toBe(200);
      const filas = await rastro('NO_PRESENTADO_111');
      expect(filas).toHaveLength(1);
      expect(filas[0]).toMatchObject({ userId: U, resourceType: 'modelo_fiscal', resourceId: '111-2025-1T', meta: null });
    });
  });
});
