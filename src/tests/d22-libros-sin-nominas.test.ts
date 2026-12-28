/**
 * D22 (duda 3): el libro diario, el de inventarios y el ZIP de legalización llevan cada nómina con
 * su trabajador y no se pueden reagrupar (son los que van al Registro, con su huella). Descargarlos
 * pide también Nóminas; generarlos no cambia. Sin BD.
 */
jest.mock('../services/booksService', () => ({
  booksService: {
    obtener: jest.fn(async (id: string) => ({ id, companyId: 'A', type: id.replace('libro-', ''), filePath: 'storage/x.pdf' })),
    generar: jest.fn(async () => [{ type: 'DIARIO' }]),
  },
}));
jest.mock('../services/legalizationService', () => ({ legalizationService: { obtener: jest.fn(async (id: string) => ({ id, companyId: 'A', zipPath: 'storage/x.zip' })) } }));
jest.mock('../services/annualAccountsService', () => ({ annualAccountsService: {} }));
jest.mock('../services/fiscalYears.service', () => ({ fiscalYearsService: { obtener: jest.fn(async (id: string) => ({ id, companyId: 'A' })) } }));
jest.mock('../services/perfilEmpresa.service', () => ({ esEmpresaEspanola: jest.fn(async () => true) }));
jest.mock('../services/auditoria.service', () => ({ registrarAuditoria: jest.fn() }));
jest.mock('../services/registroMercantil.helpers', () => ({
  ...(jest.requireActual('../services/registroMercantil.helpers') as object),
  leerArtefacto: jest.fn(async () => Buffer.from('fichero')),
}));

import express from 'express';
import request from 'supertest';
import registroMercantilRoutes from '../routes/registroMercantil.routes';
import { errorMiddleware } from '../middleware/error.middleware';
import { registrarAuditoria } from '../services/auditoria.service';
import { leerArtefacto } from '../services/registroMercantil.helpers';

const conPermisos = (permisos: string[]) => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    // En otra empresa sí tiene Nóminas: no le vale para esta.
    req.user = { userId: 'u1', roles: [], companies: ['A', 'B'], permisosPorEmpresa: { A: permisos, B: ['nominas:read'] } } as never;
    next();
  });
  app.use(registroMercantilRoutes);
  app.use(errorMiddleware);
  return app;
};
const CON_NOMINAS = ['/books/libro-DIARIO/download', '/books/libro-INVENTARIOS_CUENTAS_ANUALES/download', '/legalization-packages/p1/download'];

describe('D22: descargar los libros oficiales sin permiso de Nóminas', () => {
  beforeEach(() => jest.clearAllMocks());

  it.each(CON_NOMINAS)('%s: 403 con el motivo, sin leer el fichero ni anotar la descarga', async (ruta) => {
    const r = await request(conPermisos(['contabilidad:read', 'contabilidad:write'])).get(ruta);
    expect(r.status).toBe(403);
    expect(r.body.message).toMatch(/detalle de las nóminas.*permiso de Nóminas/);
    expect(leerArtefacto).not.toHaveBeenCalled();
    expect(registrarAuditoria).not.toHaveBeenCalled();
  });

  it.each(CON_NOMINAS)('%s: con Nóminas (o administrador) se descarga como siempre', async (ruta) => {
    for (const permisos of [['contabilidad:read', 'nominas:read'], ['*']]) {
      expect((await request(conPermisos(permisos)).get(ruta)).status).toBe(200);
    }
    expect(registrarAuditoria).toHaveBeenCalledTimes(2);
  });

  it('un libro sin datos contables (actas) no pide Nóminas', async () => {
    expect((await request(conPermisos(['contabilidad:read'])).get('/books/libro-ACTAS/download')).status).toBe(200);
  });

  it('generarlos no cambia: basta Contabilidad en modificar', async () => {
    const r = await request(conPermisos(['contabilidad:read', 'contabilidad:write'])).post('/fiscal-years/fy1/books/generate').send({ tipos: ['DIARIO'] });
    expect(r.status).toBe(201);
  });
});
