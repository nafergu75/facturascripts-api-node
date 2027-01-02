/**
 * D37 (pieza de ajustes de facturación): el rastro de cambiar los ajustes de facturación y
 * de subir o quitar el logo de la marca y el sello se graba DENTRO de la transacción del
 * cambio. Si no se puede grabar, no cambia nada (tampoco se crea la serie B) y el error
 * llega a quien lo pidió; si va bien, queda UNA fila con el detalle de siempre.
 *
 * Necesita MySQL. Los casos van en orden: cada uno parte de lo que dejó el anterior.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, jest } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import { prisma } from '../config/database';
import * as auditoria from '../services/auditoria.service';
import ajustesFacturacionRoutes from '../routes/ajustesFacturacion.routes';
import { errorMiddleware } from '../middleware/error.middleware';
import { borrarEmpresas } from './b7-c1-limpieza';

const E = `d37i-fact-${Date.now()}`;
const U = `u-${E}`;
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

const app = express();
app.use(express.json());
app.use('/companies/:companyId', (req, _res, next) => {
  req.user = { userId: U, roles: ['admin'], companies: [E], rolesPorEmpresa: { [E]: ['admin'] } } as never;
  req.companyId = req.params.companyId;
  next();
});
app.use('/companies/:companyId/ajustes-facturacion', ajustesFacturacionRoutes);
app.use(errorMiddleware);
const RUTA = `/companies/${E}/ajustes-facturacion`;

/** El rastro no se puede grabar dentro de la transacción (la tabla de auditoría falla). */
const rastroCaido = () => jest.spyOn(auditoria, 'registrarAuditoriaEnTransaccion').mockRejectedValue(new Error('rastro caído') as never);
const rastro = (action: string) => prisma.auditLog.findMany({ where: { companyId: E, action }, orderBy: { timestamp: 'asc' } });
const guardado = async () =>
  JSON.stringify([
    await prisma.ajustesFacturacion.findMany({ where: { companyId: E } }),
    await prisma.invoiceSeries.findMany({ where: { companyId: E }, orderBy: { codigo: 'asc' } }),
    await prisma.imagenFactura.findMany({ where: { companyId: E }, orderBy: { tipo: 'asc' } }),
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

describe('D37: el rastro de los ajustes de facturación va dentro de su transacción', () => {
  beforeAll(async () => {
    await prisma.company.create({ data: { id: E, name: 'Ajustes D37i', fsBaseUrl: '', fsApiKeyEnc: '' } });
    await prisma.legalConfig.create({ data: { companyId: E, denominacion: 'Ajustes D37i SL', nif: 'B12345674' } });
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });
  afterAll(() => borrarEmpresas([E]));

  const comun = { userId: U, resourceType: 'AJUSTES_FACTURACION', resourceId: E };

  describe('ajustes', () => {
    const vender = () => request(app).put(RUTA).send({ vendeCeramica: true, diasVencimiento: 45 });
    it('sin rastro no se guardan ni se crea la serie B', () => seDeshace('UPDATE_AJUSTES_FACTURACION', vender));
    it('con rastro queda una fila, que dice que se creó la serie B', async () => {
      const r = await vender();
      expect(r.status).toBe(200);
      expect(r.body.data).toMatchObject({ vendeCeramica: true, diasVencimiento: 45, serieCeramica: { codigo: 'B', estado: 'creada' } });
      const filas = await rastro('UPDATE_AJUSTES_FACTURACION');
      expect(filas).toHaveLength(1);
      expect(filas[0]).toMatchObject(comun);
      expect(filas[0].meta).toEqual({ campos: ['vendeCeramica', 'diasVencimiento'], serieCreada: 'B' });
    });
    it('con la serie B ya creada, el rastro no la nombra', async () => {
      expect((await request(app).put(RUTA).send({ textoPie: 'Gracias' })).status).toBe(200);
      const filas = await rastro('UPDATE_AJUSTES_FACTURACION');
      expect(filas).toHaveLength(2);
      expect(filas[1].meta).toEqual({ campos: ['textoPie'] });
    });
    it('un cambio rechazado no deja rastro', async () => {
      expect((await request(app).put(RUTA).send({ diasVencimiento: -1 })).status).toBe(400);
      expect(await rastro('UPDATE_AJUSTES_FACTURACION')).toHaveLength(2);
    });
  });

  describe('imágenes', () => {
    const subir = () => request(app).put(`${RUTA}/imagenes/marca`).attach('imagen', PNG, 'logo.png');
    const quitar = () => request(app).delete(`${RUTA}/imagenes/marca`);
    it('sin rastro no se guarda', () => seDeshace('UPDATE_IMAGEN_FACTURA', subir));
    it('al subirla queda una fila', async () => {
      expect((await subir()).status).toBe(200);
      const filas = await rastro('UPDATE_IMAGEN_FACTURA');
      expect(filas).toHaveLength(1);
      expect(filas[0]).toMatchObject(comun);
      expect(filas[0].meta).toEqual({ tipo: 'MARCA' });
    });
    it('sin rastro no se quita', () => seDeshace('DELETE_IMAGEN_FACTURA', quitar));
    it('al quitarla queda una fila', async () => {
      expect((await quitar()).status).toBe(200);
      expect(await prisma.imagenFactura.count({ where: { companyId: E } })).toBe(0);
      const filas = await rastro('DELETE_IMAGEN_FACTURA');
      expect(filas).toHaveLength(1);
      expect(filas[0]).toMatchObject(comun);
      expect(filas[0].meta).toEqual({ tipo: 'MARCA' });
    });
  });
});
