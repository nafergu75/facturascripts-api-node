/**
 * Archivo de documentos de cierre (/accounting/closures) sobre BD real.
 *
 * Antes GET '/:ejercicio' iba antes que GET '/prior-years', que nunca se
 * alcanzaba (buscaba el cierre del ejercicio "prior-years"), y PATCH
 * ':ejercicio/status' aceptaba cualquier texto como estado.
 */
import { describe, it, expect, beforeAll } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import { prisma } from '../config/database';
import closuresRoutes from '../routes/accounting-closure.routes';
import { errorMiddleware } from '../middleware/error.middleware';

const COMPANY_ID = `closures-test-${Date.now()}`;
const ruta = `/companies/${COMPANY_ID}/accounting/closures`;

const app = express();
app.use(express.json());
app.use('/companies/:companyId', (req, _res, next) => {
  req.user = { userId: 'u-contable', roles: ['contable'], rolesPorEmpresa: { [COMPANY_ID]: ['contable'] } } as never;
  req.companyId = req.params.companyId;
  next();
});
app.use('/companies/:companyId/accounting/closures', closuresRoutes);
app.use(errorMiddleware);

beforeAll(async () => {
  await prisma.company.create({ data: { id: COMPANY_ID, name: 'Archivo Cierres SL', fsBaseUrl: 'http://localhost:8080', fsApiKeyEnc: 'k' } });
  await prisma.accountingClosure.create({ data: { companyId: COMPANY_ID, ejercicio: 2024 } });
  await prisma.priorYearData.create({ data: { companyId: COMPANY_ID, ejercicio: 2023, estado: 'CONFIRMADO' } });
});

describe('orden de las rutas', () => {
  it('GET /prior-years ya se alcanza y lista los ejercicios anteriores', async () => {
    const res = await request(app).get(`${ruta}/prior-years`);
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).toContain('2023');
  });

  it('GET /prior-years/2023 y GET /2024 siguen funcionando', async () => {
    expect((await request(app).get(`${ruta}/prior-years/2023`)).status).toBe(200);
    const res = await request(app).get(`${ruta}/2024`);
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).toContain('2024');
  });

  it('un ejercicio que no es un año es un 400 claro', async () => {
    const res = await request(app).get(`${ruta}/dos-mil`);
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toMatch(/no es un ejercicio válido/);
  });
});

describe('PATCH /:ejercicio/status', () => {
  it('rechaza un estado que no es del documento de cierre', async () => {
    const res = await request(app).patch(`${ruta}/2024/status`).send({ estado: 'LO_QUE_SEA' });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toMatch(/Estado no válido/);
    expect((await prisma.accountingClosure.findFirstOrThrow({ where: { companyId: COMPANY_ID, ejercicio: 2024 } })).estado).toBe('ABIERTO');
  });

  it('acepta los de su lista (en minusculas tambien)', async () => {
    const res = await request(app).patch(`${ruta}/2024/status`).send({ estado: 'en_cierre' });
    expect(res.status).toBe(200);
    expect((await prisma.accountingClosure.findFirstOrThrow({ where: { companyId: COMPANY_ID, ejercicio: 2024 } })).estado).toBe('EN_CIERRE');
  });
});

describe('POST /prior-years: la empresa y el ejercicio los pone el servidor (AUTZA-01)', () => {
  const OTRA = `${COMPANY_ID}-otra`;
  const enOtra = () => prisma.priorYearData.count({ where: { companyId: OTRA } });

  it('alta: un companyId (o un id) en el cuerpo es un 400 y no se crea nada, ni aqui ni en la otra empresa', async () => {
    for (const extra of [{ companyId: OTRA }, { id: 'id-elegido' }, { createdAt: '2020-01-01' }]) {
      const res = await request(app).post(`${ruta}/prior-years`).send({ ejercicio: 2021, estado: 'CONFIRMADO', ingresos: 100, ...extra });
      expect([extra, res.status]).toEqual([extra, 400]);
      expect(res.body.details?.campo).toBe(Object.keys(extra)[0]);
    }
    expect(await enOtra()).toBe(0);
    expect(await prisma.priorYearData.count({ where: { companyId: COMPANY_ID, ejercicio: 2021 } })).toBe(0);
  });

  it('alta sin campos de mas: la fila queda en la empresa de la ruta, con los importes a centimos', async () => {
    const res = await request(app).post(`${ruta}/prior-years`).send({ ejercicio: 2021, estado: 'CONFIRMADO', ingresos: 1234.567 });
    expect(res.status).toBe(201);
    const fila = await prisma.priorYearData.findFirstOrThrow({ where: { companyId: COMPANY_ID, ejercicio: 2021 } });
    expect([Number(fila.ingresos), fila.estado]).toEqual([1234.57, 'CONFIRMADO']);
  });

  it('modificacion: tampoco se puede mover la fila a otra empresa, y la fila no cambia', async () => {
    const res = await request(app).post(`${ruta}/prior-years`).send({ ejercicio: 2021, gasto: 10, companyId: OTRA });
    expect(res.status).toBe(400);
    expect(await enOtra()).toBe(0);
    const igual = await prisma.priorYearData.findFirstOrThrow({ where: { companyId: COMPANY_ID, ejercicio: 2021 } });
    expect([Number(igual.gasto), Number(igual.ingresos), igual.estado]).toEqual([0, 1234.57, 'CONFIRMADO']);
    // Sin el campo de mas, se modifica solo lo enviado.
    expect((await request(app).post(`${ruta}/prior-years`).send({ ejercicio: 2021, gasto: 10 })).status).toBe(201);
    const fila = await prisma.priorYearData.findFirstOrThrow({ where: { companyId: COMPANY_ID, ejercicio: 2021 } });
    expect([Number(fila.gasto), Number(fila.ingresos), fila.estado]).toEqual([10, 1234.57, 'CONFIRMADO']);
  });

  it('sin estado, el alta queda en BORRADOR; un estado o un importe raros son un 400', async () => {
    expect((await request(app).post(`${ruta}/prior-years`).send({ ejercicio: 2020 })).status).toBe(201);
    expect((await prisma.priorYearData.findFirstOrThrow({ where: { companyId: COMPANY_ID, ejercicio: 2020 } })).estado).toBe('BORRADOR');
    for (const cuerpo of [{ estado: 'LO_QUE_SEA' }, { ingresos: '100' }, { ingresos: 1e15 }, { gasto: null }, { observaciones: 7 }]) {
      const mal = await request(app).post(`${ruta}/prior-years`).send({ ejercicio: 2019, ...cuerpo });
      expect([cuerpo, mal.status]).toEqual([cuerpo, 400]);
    }
    expect(await prisma.priorYearData.count({ where: { companyId: COMPANY_ID, ejercicio: 2019 } })).toBe(0);
  });
});
