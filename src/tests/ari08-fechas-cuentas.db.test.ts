/**
 * ARI-08, sobre BD real: fecha de formulación y de aprobación de la junta del
 * ejercicio (PUT /fiscal-years/:fyId/fechas-cuentas) y plazos derivados.
 *
 *  - formulación = cierre + 3 meses; aprobación = cierre + 6 meses;
 *    depósito = aprobación + 1 mes (sin aprobación, cierre + 7 meses).
 *  - Pasarse de 3 o 6 meses da un aviso, no un error.
 *  - Solo con contabilidad:write en la empresa del ejercicio.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import { prisma } from '../config/database';
import registroMercantilRoutes from '../routes/registroMercantil.routes';
import { errorMiddleware } from '../middleware/error.middleware';

const SUFIJO = Date.now();
const EMPRESA = `ari08-${SUFIJO}`;

let rol = 'contable';
const app = express();
app.use(express.json());
app.use((req, _res, next) => {
  req.user = { userId: `u-${rol}`, roles: [rol], companies: [EMPRESA], rolesPorEmpresa: { [EMPRESA]: [rol] } } as never;
  next();
});
app.use(registroMercantilRoutes);
app.use(errorMiddleware);

let fyCerrado = '';
let fyAbierto = '';

beforeAll(async () => {
  await prisma.company.create({ data: { id: EMPRESA, name: EMPRESA, fsBaseUrl: 'http://localhost:8080', fsApiKeyEnc: 'k' } });
  fyCerrado = (
    await prisma.fiscalYear.create({
      data: {
        companyId: EMPRESA,
        label: '2026',
        fechaInicio: '2026-01-01',
        fechaFin: '2026-12-31',
        estado: 'CLOSED',
        closingDate: '2026-12-31',
        legalizationDeadline: '2027-04-30',
        accountsDepositDeadline: '2027-07-31',
      },
    })
  ).id;
  fyAbierto = (
    await prisma.fiscalYear.create({ data: { companyId: EMPRESA, label: '2027', fechaInicio: '2027-01-01', fechaFin: '2027-12-31', estado: 'OPEN' } })
  ).id;
});

afterAll(async () => {
  await prisma.auditLog.deleteMany({ where: { companyId: EMPRESA } }).catch(() => undefined);
  await prisma.fiscalYear.deleteMany({ where: { companyId: EMPRESA } });
  await prisma.company.delete({ where: { id: EMPRESA } }).catch(() => undefined);
  await prisma.$disconnect();
});

describe('ARI-08: fechas de formulación y aprobación del ejercicio', () => {
  it('guarda las fechas y el depósito pasa a aprobación + 1 mes (20-06-2027 -> 20-07-2027)', async () => {
    rol = 'contable';
    const res = await request(app)
      .put(`/fiscal-years/${fyCerrado}/fechas-cuentas`)
      .send({ fechaFormulacion: '2027-03-15', fechaAprobacionJunta: '2027-06-20' });
    expect(res.status).toBe(200);
    const d = res.body.data;
    expect(d.fechaFormulacion).toBe('2027-03-15');
    expect(d.fechaAprobacionJunta).toBe('2027-06-20');
    expect(d.formulationDeadline).toBe('2027-03-31');
    expect(d.approvalDeadline).toBe('2027-06-30');
    expect(d.legalizationDeadline).toBe('2027-04-30');
    expect(d.accountsDepositDeadline).toBe('2027-07-20');
    expect(d.avisos).toEqual([]);

    const fy = await prisma.fiscalYear.findUniqueOrThrow({ where: { id: fyCerrado } });
    expect(fy.fechaAprobacionJunta).toBe('2027-06-20');
    expect(fy.accountsDepositDeadline).toBe('2027-07-20');
    expect(fy.legalizationDeadline).toBe('2027-04-30');

    const plazos = await request(app).get(`/fiscal-years/${fyCerrado}/deadlines`);
    expect(plazos.status).toBe(200);
    expect(plazos.body.data.formulationDeadline).toBe('2027-03-31');
    expect(plazos.body.data.approvalDeadline).toBe('2027-06-30');
    expect(plazos.body.data.accountsDepositDeadline).toBe('2027-07-20');
    expect(plazos.body.data.fechaAprobacionJunta).toBe('2027-06-20');
  });

  it('fuera de plazo guarda igual y devuelve avisos', async () => {
    const res = await request(app)
      .put(`/fiscal-years/${fyCerrado}/fechas-cuentas`)
      .send({ fechaFormulacion: '2027-04-10', fechaAprobacionJunta: '2027-07-15' });
    expect(res.status).toBe(200);
    expect(res.body.data.avisos).toHaveLength(2);
    expect(res.body.data.accountsDepositDeadline).toBe('2027-08-15');
  });

  it('quitar la fecha de aprobación vuelve al depósito de cierre + 7 meses', async () => {
    const res = await request(app).put(`/fiscal-years/${fyCerrado}/fechas-cuentas`).send({ fechaAprobacionJunta: null });
    expect(res.status).toBe(200);
    expect(res.body.data.fechaAprobacionJunta).toBeNull();
    expect(res.body.data.fechaFormulacion).toBe('2027-04-10'); // la que no se envía no cambia
    expect(res.body.data.accountsDepositDeadline).toBe('2027-07-31');
  });

  it('rechaza fechas que no son AAAA-MM-DD reales y campos de más', async () => {
    const mala = await request(app).put(`/fiscal-years/${fyCerrado}/fechas-cuentas`).send({ fechaFormulacion: '2027-02-30' });
    expect(mala.status).toBe(400);
    const texto = await request(app).put(`/fiscal-years/${fyCerrado}/fechas-cuentas`).send({ fechaAprobacionJunta: '20/06/2027' });
    expect(texto.status).toBe(400);
    const sobra = await request(app).put(`/fiscal-years/${fyCerrado}/fechas-cuentas`).send({ closingDate: '2026-06-30' });
    expect(sobra.status).toBe(400);
  });

  it('en un ejercicio sin cerrar guarda las fechas pero no inventa plazos', async () => {
    const res = await request(app).put(`/fiscal-years/${fyAbierto}/fechas-cuentas`).send({ fechaFormulacion: '2028-03-01' });
    expect(res.status).toBe(200);
    expect(res.body.data.fechaFormulacion).toBe('2028-03-01');
    expect(res.body.data.formulationDeadline).toBeNull();
    expect(res.body.data.accountsDepositDeadline).toBeNull();
  });

  it('solo lectura no puede guardarlas', async () => {
    rol = 'solo_lectura';
    const res = await request(app).put(`/fiscal-years/${fyCerrado}/fechas-cuentas`).send({ fechaFormulacion: '2027-03-01' });
    expect(res.status).toBe(403);
    rol = 'contable';
  });
});
