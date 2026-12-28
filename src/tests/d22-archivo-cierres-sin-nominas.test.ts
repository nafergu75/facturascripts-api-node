/**
 * D22 (R2-FUGA-4): un diario, un mayor o un balance subidos al archivo de cierres llevan las cuentas
 * de cada trabajador, como los libros oficiales. Descargarlos pide también Nóminas; el resto del
 * archivo (memoria, cuenta de resultados...), subir y listar no cambian. Sin BD. Datos inventados.
 */
const mockLeer = jest.fn(async () => Buffer.from('4650001 Fulano Uno;1880,00'));
jest.mock('../utils/storage', () => ({ getObject: (...a: unknown[]) => mockLeer(...(a as [])), putObject: jest.fn() }));
jest.mock('../config/database', () => ({
  prisma: {
    accountingClosureFile: {
      // El id del fichero es su tipo de documento.
      findFirst: jest.fn(async ({ where }: { where: { id: string } }) => (where.id === 'NO_ESTA' ? null : { id: where.id, tipoContenido: where.id, nombre: 'mayor.txt', mimeType: 'text/plain', storagePath: 'x' })),
    },
  },
}));

import request from 'supertest';
import closuresRoutes from '../routes/accounting-closure.routes';
import { permisosDeRoles } from '../services/rbac.service';
import { conRouter } from './_b7_app';

const CON_DETALLE = ['LIBROS_DIARIOS', 'LIBRO_MAYOR', 'BALANCE_GENERAL'];
const descargar = (permisos: string[], tipo: string) => request(conRouter(permisos, '/closures', closuresRoutes)).get(`/closures/2026/files/${tipo}/descargar`);

describe('D22: descargar del archivo de cierres sin permiso de Nóminas', () => {
  beforeEach(() => mockLeer.mockClear());

  it.each(CON_DETALLE)('%s: 403 con el motivo, sin leer el fichero', async (tipo) => {
    for (const permisos of [['contabilidad:read'], ['contabilidad:read', 'contabilidad:write'], permisosDeRoles(['solo_lectura'])]) {
      const r = await descargar(permisos, tipo);
      expect([r.status, r.text]).toEqual([403, expect.stringMatching(/detalle de las nóminas.*permiso de Nóminas/)]);
      expect(r.text).not.toContain('Fulano');
    }
    expect(mockLeer).not.toHaveBeenCalled();
  });

  it.each(CON_DETALLE)('%s: con Nóminas, contable o administrador se descarga como siempre', async (tipo) => {
    for (const permisos of [['contabilidad:read', 'nominas:read'], permisosDeRoles(['contable']), permisosDeRoles(['admin'])]) {
      const r = await descargar(permisos, tipo);
      expect([r.status, r.text]).toEqual([200, '4650001 Fulano Uno;1880,00']);
    }
  });

  it('la memoria no pide Nóminas, y un documento que no está sigue siendo un 404', async () => {
    expect((await descargar(['contabilidad:read'], 'MEMORIA')).status).toBe(200);
    expect((await descargar(['contabilidad:read'], 'NO_ESTA')).status).toBe(404);
  });
});
