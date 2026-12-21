/**
 * ARI-05, sobre BD real: el administrador de la empresa puede marcar como «Lista
 * para presentar» una versión que la app deja en borrador por la memoria
 * incompleta (POST /annual-accounts/:id/forzar-lista, con confirmación). Queda
 * en la auditoría quién y cuándo. El resto de roles recibe 403, y lo demás
 * (ejercicio abierto, balance descuadrado, NIF) no se fuerza.
 */
import { describe, it, expect, beforeAll } from '@jest/globals';

jest.mock('../services/perfilEmpresa.service', () => ({
  ...jest.requireActual('../services/perfilEmpresa.service'),
  esEmpresaEspanola: jest.fn(async () => true),
}));

import express from 'express';
import request from 'supertest';
import { prisma } from '../config/database';
import registroMercantilRoutes from '../routes/registroMercantil.routes';
import { errorMiddleware } from '../middleware/error.middleware';

const SUFIJO = Date.now();
const EMPRESA = `cc-forzar-${SUFIJO}`;
const MEMORIA = 'La memoria tiene 1 dato(s) pendiente(s): número y valor nominal de las participaciones.';
const ABIERTO = 'El ejercicio 2026 está abierto: cierra el ejercicio y genera una versión nueva para presentarla.';
const DESCUADRE = 'El balance de 2025 no cuadra (diferencia 100,00 €). Revisa los asientos: D2 lo rechazaría.';

let rol = 'admin';
const app = express();
app.use(express.json());
app.use((req, _res, next) => {
  req.user = { userId: `u-${rol}-${SUFIJO}`, roles: [rol], companies: [EMPRESA], rolesPorEmpresa: { [EMPRESA]: [rol] } } as never;
  next();
});
app.use(registroMercantilRoutes);
app.use(errorMiddleware);

const ids: Record<string, string> = {};
const forzar = (id: string, body: object = { confirmo: true }) => request(app).post(`/annual-accounts/${id}/forzar-lista`).send(body);

async function borrador(fiscalYearId: string, bloqueos: string[], bloqueosNoForzables?: string[]) {
  const c = await prisma.annualAccounts.create({
    data: {
      companyId: EMPRESA,
      fiscalYearId,
      filePath: 'x.pdf',
      hash: 'h',
      status: 'DRAFT',
      version: 1,
      isLatestVersion: true,
      dataJson: { bloqueos, ...(bloqueosNoForzables ? { bloqueosNoForzables } : {}) },
    },
  });
  return c.id;
}

beforeAll(async () => {
  await prisma.company.create({ data: { id: EMPRESA, name: EMPRESA, fsBaseUrl: 'http://localhost:8080', fsApiKeyEnc: 'k' } });
  // 2025 partido y cerrado con sus asientos de cierre; 2026 abierto.
  const cerrado = await prisma.fiscalYear.create({ data: { companyId: EMPRESA, label: '2025', fechaInicio: '2025-07-01', fechaFin: '2026-06-30', estado: 'OPEN' } });
  const abierto = await prisma.fiscalYear.create({ data: { companyId: EMPRESA, label: '2026', fechaInicio: '2026-07-01', fechaFin: '2027-06-30', estado: 'OPEN' } });
  await prisma.journalEntry.create({
    data: { companyId: EMPRESA, fecha: new Date('2026-06-30T00:00:00Z'), numeroAsiento: `CIE-${SUFIJO}`, descripcion: 'Cierre', origen: 'CIERRE', estado: 'POSTED' },
  });
  // Cada caso en su ejercicio para que todas sean la ultima version.
  ids.memoria = await borrador(cerrado.id, [MEMORIA], []);
  ids.abierto = await borrador(abierto.id, [ABIERTO, MEMORIA], [ABIERTO]);
  const otro = await prisma.fiscalYear.create({ data: { companyId: EMPRESA, label: '2024', fechaInicio: '2024-07-01', fechaFin: '2025-06-30', estado: 'CLOSED' } });
  ids.descuadre = await borrador(otro.id, [DESCUADRE, MEMORIA]); // sin bloqueosNoForzables (versión antigua)
});

describe('POST /annual-accounts/:id/forzar-lista', () => {
  it('un usuario que no es administrador recibe 403 y la versión sigue en borrador', async () => {
    rol = 'contable';
    const res = await forzar(ids.memoria);
    rol = 'admin';
    expect(res.status).toBe(403);
    expect((await prisma.annualAccounts.findUniqueOrThrow({ where: { id: ids.memoria } })).status).toBe('DRAFT');
  });

  it('sin la confirmación explícita: 400', async () => {
    const res = await forzar(ids.memoria, {});
    expect(res.status).toBe(400);
    expect((await prisma.annualAccounts.findUniqueOrThrow({ where: { id: ids.memoria } })).status).toBe('DRAFT');
  });

  it('el administrador la marca como lista y queda en la auditoría quién y cuándo', async () => {
    const antes = new Date(Date.now() - 1000);
    const res = await forzar(ids.memoria);
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('READY');
    const c = await prisma.annualAccounts.findUniqueOrThrow({ where: { id: ids.memoria } });
    expect(c.status).toBe('READY');
    expect((c.dataJson as { forzadaLista?: { userId: string } }).forzadaLista).toMatchObject({ userId: `u-admin-${SUFIJO}`, bloqueos: [MEMORIA] });
    const log = await prisma.auditLog.findFirst({ where: { companyId: EMPRESA, action: 'FORCE_READY_ANNUAL_ACCOUNTS', resourceId: ids.memoria } });
    expect(log).not.toBeNull();
    expect(log!.userId).toBe(`u-admin-${SUFIJO}`);
    expect(log!.timestamp.getTime()).toBeGreaterThanOrEqual(antes.getTime());
    // Ya no esta en borrador: una segunda vez da 409.
    expect((await forzar(ids.memoria)).status).toBe(409);
  });

  it('con el ejercicio abierto no se fuerza (409)', async () => {
    const res = await forzar(ids.abierto);
    expect(res.status).toBe(409);
    expect(res.body.error?.message ?? res.body.message ?? JSON.stringify(res.body)).toMatch(/no está cerrado/);
    expect((await prisma.annualAccounts.findUniqueOrThrow({ where: { id: ids.abierto } })).status).toBe('DRAFT');
  });

  it('con el balance descuadrado tampoco (409), también en versiones sin bloqueosNoForzables', async () => {
    const res = await forzar(ids.descuadre);
    expect(res.status).toBe(409);
    expect(JSON.stringify(res.body)).toMatch(/no cuadra/);
    expect((await prisma.annualAccounts.findUniqueOrThrow({ where: { id: ids.descuadre } })).status).toBe('DRAFT');
  });
});
