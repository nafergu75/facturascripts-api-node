// ARI-09: el Registro Mercantil solo aplica a sociedades espanolas. El servidor
// bloquea las escrituras (generar libros y cuentas, expedientes, presentaciones)
// de una empresa no espanola con 409. Las lecturas siguen abiertas: la pantalla
// tambien muestra los datos de la sociedad y el logo de cualquier empresa.
const ejercicios: Record<string, { id: string; companyId: string; estado: string }> = {
  'fy-es': { id: 'fy-es', companyId: 'ES1', estado: 'CLOSED' },
  'fy-pt': { id: 'fy-pt', companyId: 'PT1', estado: 'CLOSED' },
};

jest.mock('../services/fiscalYears.service', () => ({
  fiscalYearsService: { obtener: jest.fn(async (id: string) => ejercicios[id]) },
}));
jest.mock('../services/perfilEmpresa.service', () => ({
  esEmpresaEspanola: jest.fn(async (companyId: string) => companyId === 'ES1'),
}));
jest.mock('../services/booksService', () => ({
  booksService: { obtener: jest.fn(), listar: jest.fn(async () => []), generar: jest.fn(async () => []) },
}));
jest.mock('../services/legalizationService', () => ({
  legalizationService: {
    obtener: jest.fn(async (id: string) => ({ id, companyId: id === 'p-pt' ? 'PT1' : 'ES1', fiscalYearId: 'fy-pt', status: 'CREATED' })),
    listar: jest.fn(async () => []),
    actualizarPresentacion: jest.fn(),
  },
}));
jest.mock('../services/annualAccountsService', () => ({
  annualAccountsService: {
    obtener: jest.fn(async (id: string) => ({ id, companyId: id === 'a-pt' ? 'PT1' : 'ES1', fiscalYearId: 'fy-pt' })),
    listar: jest.fn(async () => []),
    generar: jest.fn(),
    registrarPresentacion: jest.fn(),
  },
}));
jest.mock('../services/auditoria.service', () => ({ registrarAuditoria: jest.fn() }));

import express from 'express';
import request from 'supertest';
import registroMercantilRoutes from '../routes/registroMercantil.routes';
import { booksService } from '../services/booksService';
import { annualAccountsService } from '../services/annualAccountsService';

const app = express();
app.use(express.json());
app.use((req, _res, next) => {
  req.user = { userId: 'u1', roles: ['contable'], companies: ['ES1', 'PT1'], rolesPorEmpresa: { ES1: ['contable'], PT1: ['contable'] } } as never;
  next();
});
app.use(registroMercantilRoutes);
app.use((err: { status?: number; statusCode?: number; message: string }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  res.status(err.status ?? err.statusCode ?? 500).json({ error: err.message });
});

describe('Registro Mercantil: solo sociedades espanolas', () => {
  beforeEach(() => jest.clearAllMocks());

  it('empresa no espanola: generar libros da 409 sin llamar al servicio', async () => {
    const res = await request(app).post('/fiscal-years/fy-pt/books/generate').send({ tipos: ['DIARIO'] });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/sociedades españolas/);
    expect(booksService.generar).not.toHaveBeenCalled();
  });

  it('empresa no espanola: generar cuentas anuales, expediente y presentaciones dan 409', async () => {
    expect((await request(app).post('/fiscal-years/fy-pt/annual-accounts/generate').send({})).status).toBe(409);
    expect(annualAccountsService.generar).not.toHaveBeenCalled();
    expect((await request(app).post('/fiscal-years/fy-pt/legalization-package').send({})).status).toBe(409);
    expect((await request(app).patch('/legalization-packages/p-pt').send({ status: 'FILED' })).status).toBe(409);
    expect((await request(app).post('/legalization-packages/p-pt/diligence').send({ contenidoBase64: 'JVBERi0=' })).status).toBe(409);
    expect((await request(app).post('/annual-accounts/a-pt/filing').send({})).status).toBe(409);
    expect((await request(app).post('/annual-accounts/a-pt/resolution').send({ status: 'APROBADO' })).status).toBe(409);
  });

  it('empresa no espanola: las lecturas siguen funcionando', async () => {
    expect((await request(app).get('/fiscal-years/fy-pt/books')).status).toBe(200);
    expect((await request(app).get('/fiscal-years/fy-pt/legalization-packages')).status).toBe(200);
    expect((await request(app).get('/fiscal-years/fy-pt/annual-accounts')).status).toBe(200);
  });

  it('empresa espanola: generar libros sigue funcionando', async () => {
    const res = await request(app).post('/fiscal-years/fy-es/books/generate').send({ tipos: ['DIARIO'] });
    expect(res.status).toBe(201);
    expect(booksService.generar).toHaveBeenCalled();
  });
});
