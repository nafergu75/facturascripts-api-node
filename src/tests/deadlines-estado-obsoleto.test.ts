/**
 * Revision de ARI-V1: el GET /deadlines anuncia OBSOLETO entre los estados
 * posibles de un libro (es el que dejan los libros al deshacer el cierre).
 */
jest.mock('../services/fiscalYears.service', () => ({
  fiscalYearsService: { obtener: jest.fn(async () => ({ id: 'fy1', companyId: 'c1', estado: 'CLOSED', closingDate: '2026-12-31' })) },
}));
jest.mock('../services/booksService', () => ({ booksService: { listar: jest.fn(async () => [{ id: 'b1', type: 'DIARIO', status: 'OBSOLETO' }]) } }));
jest.mock('../services/annualAccountsService', () => ({ annualAccountsService: { listar: jest.fn(async () => []) } }));
jest.mock('../services/registroMercantil.helpers', () => ({ assertAccesoEmpresa: jest.fn() }));
jest.mock('../services/auditoria.service', () => ({ registrarAuditoria: jest.fn() }));

import type { NextFunction, Request, Response } from 'express';
import { fiscalYearsController } from '../controllers/fiscalYears.controller';

it('estadosLibrosPosibles incluye OBSOLETO', async () => {
  const json = jest.fn();
  const res = { status: jest.fn(() => ({ json })) } as unknown as Response;
  const next = jest.fn();
  fiscalYearsController.deadlines({ params: { fyId: 'fy1' }, user: { userId: 'u1' } } as unknown as Request, res, next as NextFunction);
  await new Promise((r) => setImmediate(r));
  expect(next).not.toHaveBeenCalled();
  const datos = json.mock.calls[0][0].data as { estadosLibrosPosibles: string[]; libros: Array<{ status: string }> };
  expect(datos.estadosLibrosPosibles).toContain('OBSOLETO');
  for (const l of datos.libros) expect(datos.estadosLibrosPosibles).toContain(l.status);
});
