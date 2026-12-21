/**
 * AUTZB-06: /plantillas guardaba en memoria lo que llegara en el cuerpo (spread
 * sin esquema). Ahora valida el cuerpo y limita cuántas plantillas guarda cada
 * empresa. La ruta sigue montada (retirarla es decisión del propietario).
 */
jest.mock('../services/auditoria.service', () => ({ registrarAuditoria: jest.fn(async () => undefined) }));

import express, { Express } from 'express';
import request from 'supertest';
import plantillasRoutes from '../routes/plantillasDocumento.routes';
import { errorMiddleware } from '../middleware/error.middleware';
import type { AuthUser } from '../types/express';

function app(empresa: string): Express {
  const a = express();
  a.use(express.json());
  a.use('/companies/:companyId/plantillas', (req, _res, next) => {
    req.user = { userId: 'u1', roles: ['admin'], rolesPorEmpresa: { [empresa]: ['admin'] }, companies: [empresa] } as AuthUser;
    req.companyId = empresa;
    next();
  }, plantillasRoutes);
  a.use(errorMiddleware);
  return a;
}

const valida = {
  tipoDocumento: 'FACTURA',
  nombre: 'Factura sencilla',
  secciones: [{ nombre: 'encabezado', campos: [{ id: 'c1', tipo: 'texto', origen: 'empresa', pathOrigen: 'empresa.nombre', etiqueta: 'Empresa', visible: true, orden: 1 }] }],
  predeterminada: false,
};

describe('AUTZB-06: /plantillas valida el cuerpo', () => {
  const E = 'emp-plantillas-1';

  it('una plantilla valida se crea (201)', async () => {
    const r = await request(app(E)).post(`/companies/${E}/plantillas`).send(valida);
    expect(r.status).toBe(201);
    expect(r.body.data).toMatchObject({ nombre: 'Factura sencilla', companyId: E });
  });

  it('un dato de mas responde 400 y no se guarda', async () => {
    const antes = (await request(app(E)).get(`/companies/${E}/plantillas`)).body.data.length;
    const r = await request(app(E)).post(`/companies/${E}/plantillas`).send({ ...valida, companyId: 'otra', loQueSea: 'x'.repeat(1000) });
    expect(r.status).toBe(400);
    const despues = (await request(app(E)).get(`/companies/${E}/plantillas`)).body.data.length;
    expect(despues).toBe(antes);
  });

  it('sin secciones o con un campo mal formado responde 400', async () => {
    expect((await request(app(E)).post(`/companies/${E}/plantillas`).send({ tipoDocumento: 'FACTURA', nombre: 'x' })).status).toBe(400);
    const mal = { ...valida, secciones: [{ nombre: 'encabezado', campos: [{ id: 'c1', tipo: 'otro' }] }] };
    expect((await request(app(E)).post(`/companies/${E}/plantillas`).send(mal)).status).toBe(400);
  });

  it('PUT con un dato de mas responde 400 y no cambia la plantilla', async () => {
    const creada = (await request(app(E)).post(`/companies/${E}/plantillas`).send(valida)).body.data;
    const r = await request(app(E)).put(`/companies/${E}/plantillas/${creada.id}`).send({ nombre: 'Otra', id: 'pisada' });
    expect(r.status).toBe(400);
    const leida = await request(app(E)).get(`/companies/${E}/plantillas/${creada.id}`);
    expect(leida.body.data.nombre).toBe('Factura sencilla');
  });

  it('cada empresa guarda como mucho 50 plantillas', async () => {
    const E2 = 'emp-plantillas-2';
    for (let i = 0; i < 50; i++) {
      expect((await request(app(E2)).post(`/companies/${E2}/plantillas`).send(valida)).status).toBe(201);
    }
    const r = await request(app(E2)).post(`/companies/${E2}/plantillas`).send(valida);
    expect(r.status).toBe(409);
  });
});
