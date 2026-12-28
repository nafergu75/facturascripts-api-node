/**
 * ARI-05, sobre BD real: el administrador de la empresa puede marcar como «Lista
 * para presentar» una versión que la app deja en borrador por la memoria
 * incompleta (POST /annual-accounts/:id/forzar-lista, con confirmación). Queda
 * en la auditoría quién y cuándo. El resto de roles recibe 403, y lo demás
 * (ejercicio abierto, balance descuadrado, NIF) no se fuerza.
 *
 * D36: con la memoria incompleta hay que escribir además el motivo (de 10 a 500 caracteres),
 * que queda en el detalle del rastro y en dataJson.forzadaLista. Antes bastaba la confirmación
 * y un motivo enviado se ignoraba. Con la memoria completa no se pide.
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
const MOTIVO = 'Sociedad sin participaciones propias: ese dato no aplica.';
const forzar = (id: string, body: object = { confirmo: true, motivo: MOTIVO }) => request(app).post(`/annual-accounts/${id}/forzar-lista`).send(body);
const estado = async (id: string) => (await prisma.annualAccounts.findUniqueOrThrow({ where: { id } })).status;
const rastros = (id: string) => prisma.auditLog.findMany({ where: { companyId: EMPRESA, action: 'FORCE_READY_ANNUAL_ACCOUNTS', resourceId: id } });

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
  // D36: borradores de ejercicios cerrados, uno sin nada pendiente en la memoria y los demás con la memoria incompleta.
  const fy = (label: string) => prisma.fiscalYear.create({ data: { companyId: EMPRESA, label, fechaInicio: `${label}-07-01`, fechaFin: `${Number(label) + 1}-06-30`, estado: 'CLOSED' } });
  ids.completa = await borrador((await fy('2023')).id, [], []);
  ids.limites = await borrador((await fy('2022')).id, [MEMORIA], []);
  ids.minimo = await borrador((await fy('2020')).id, [MEMORIA], []);
  ids.espacios = await borrador((await fy('2021')).id, [MEMORIA], []);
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

  it.each([
    ['sin motivo', { confirmo: true }],
    ['con el motivo vacío', { confirmo: true, motivo: '' }],
    ['con un motivo de solo espacios', { confirmo: true, motivo: '            ' }],
    ['con un motivo de menos de 10 caracteres', { confirmo: true, motivo: '  No aplica  ' }],
    ['con un motivo de más de 500 caracteres', { confirmo: true, motivo: 'x'.repeat(501) }],
    ['con un motivo que no es texto', { confirmo: true, motivo: 1234567890123 }],
    ['con un motivo que es una lista', { confirmo: true, motivo: ['La memoria no aplica a esta sociedad'] }],
  ])('D36: con la memoria incompleta y %s: 400 en el campo motivo, sigue en borrador y sin rastro', async (_caso, body) => {
    const res = await forzar(ids.memoria, body);
    expect(res.status).toBe(400);
    expect(res.body.details).toEqual({ campo: 'motivo' });
    expect(res.body.message).toBe('Escribe por qué das por buena la memoria incompleta (entre 10 y 500 caracteres). Quedará anotado.');
    expect(await estado(ids.memoria)).toBe('DRAFT');
    expect(await rastros(ids.memoria)).toHaveLength(0);
  });

  it('D36: el motivo sin la confirmación no basta: 400 en el campo confirmo', async () => {
    const res = await forzar(ids.memoria, { motivo: MOTIVO });
    expect(res.status).toBe(400);
    expect(res.body.details).toEqual({ campo: 'confirmo' });
    expect(await estado(ids.memoria)).toBe('DRAFT');
  });

  it('D36: lo que no se fuerza sigue dando su 409 aunque falte el motivo', async () => {
    const res = await forzar(ids.abierto, { confirmo: true });
    expect(res.status).toBe(409);
    expect(res.body.message).toMatch(/no está cerrado/);
  });

  it('D36: el motivo queda, recortado, en el detalle del rastro y en lo guardado de la versión', async () => {
    const res = await forzar(ids.espacios, { confirmo: true, motivo: `   ${MOTIVO}  \n` });
    expect(res.status).toBe(200);
    const c = await prisma.annualAccounts.findUniqueOrThrow({ where: { id: ids.espacios } });
    expect(c.status).toBe('READY');
    expect((c.dataJson as { forzadaLista?: object }).forzadaLista).toMatchObject({ userId: `u-admin-${SUFIJO}`, bloqueos: [MEMORIA], motivo: MOTIVO });
    const filas = await rastros(ids.espacios);
    expect(filas).toHaveLength(1);
    expect(filas[0].meta).toEqual({ version: 1, bloqueosAsumidos: [MEMORIA], motivo: MOTIVO });
  });

  it('D36: valen justo 10 y justo 500 caracteres', async () => {
    expect((await forzar(ids.minimo, { confirmo: true, motivo: 'x'.repeat(9) })).status).toBe(400);
    expect((await forzar(ids.minimo, { confirmo: true, motivo: 'x'.repeat(10) })).status).toBe(200);
    const res = await forzar(ids.limites, { confirmo: true, motivo: ` ${'x'.repeat(500)} ` });
    expect(res.status).toBe(200);
    expect(((await rastros(ids.limites))[0].meta as { motivo: string }).motivo).toHaveLength(500);
  });

  it('D36: con la memoria completa no se pide motivo, y el rastro no lleva ninguno', async () => {
    const res = await forzar(ids.completa, { confirmo: true });
    expect(res.status).toBe(200);
    expect(await estado(ids.completa)).toBe('READY');
    const filas = await rastros(ids.completa);
    expect(filas).toHaveLength(1);
    expect(filas[0].meta).toEqual({ version: 1, bloqueosAsumidos: [] });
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
