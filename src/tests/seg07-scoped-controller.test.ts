/**
 * SEG-07 (1): el controlador CRUD generico ya no ofrece create ni update.
 *
 * Pasaban req.body tal cual al servicio, sin esquema. El unico que lo usa
 * (compras.routes, alias de solo lectura) solo monta list y getById.
 */
import { makeScopedController } from '../controllers/scoped-crud.controller';
import type { CompanyScopedService } from '../domain/common.types';

const servicio = {
  list: jest.fn(),
  getById: jest.fn(),
  create: jest.fn(),
  update: jest.fn(),
  remove: jest.fn(),
} as unknown as CompanyScopedService;

describe('SEG-07 makeScopedController', () => {
  it('solo da lectura y baja: sin create ni update que pasen el cuerpo sin validar', () => {
    const c = makeScopedController(servicio) as Record<string, unknown>;
    expect(Object.keys(c).sort()).toEqual(['getById', 'list', 'remove']);
    expect(c.create).toBeUndefined();
    expect(c.update).toBeUndefined();
  });
});
