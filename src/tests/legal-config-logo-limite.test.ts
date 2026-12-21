/**
 * CFG-14 (revision): el logo de la empresa admite 1 MB. Pasarse de ese limite
 * no puede responder con el 413 general, que anuncia «4 MB»: la persona tiene
 * que leer el limite real del logo, el mismo que dicen la pantalla y el servicio.
 */
import express, { Express } from 'express';
import request from 'supertest';
import { errorMiddleware } from '../middleware/error.middleware';
import router from '../routes/legalConfig.routes';
import type { AuthUser } from '../types/express';

jest.mock('../config/logger', () => ({ logger: { warn: jest.fn(), info: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

const EMPRESA = 'emp-logo-limite';

function app(): Express {
  const a = express();
  a.use('/companies/:companyId', (req, _res, next) => {
    req.user = { userId: 'u1', roles: ['admin'], rolesPorEmpresa: { [EMPRESA]: ['admin'] }, companies: [EMPRESA] } as AuthUser;
    req.companyId = EMPRESA;
    next();
  });
  a.use('/companies/:companyId/legal-config', router);
  a.use(errorMiddleware);
  return a;
}

describe('CFG-14 logo de la empresa por encima de 1 MB', () => {
  it('un PNG de 1,5 MB da 400 con el limite real del logo, no «4 MB»', async () => {
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(1.5 * 1024 * 1024, 0)]);
    const r = await request(app()).put(`/companies/${EMPRESA}/legal-config/logo`).attach('logo', png, 'logo.png');
    expect(r.status).toBe(400);
    expect(r.body.message).toBe('El logo no puede pasar de 1 MB.');
    expect(r.body.message).not.toMatch(/4 MB/);
  });
});
