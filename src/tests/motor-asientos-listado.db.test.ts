/**
 * CAL-03: listado de asientos del motor contable sobre BD real. Paginado (con
 * total y orden estable), varios estados de una vez, filtro «hasta» de dia
 * completo y tope del modo antiguo (sin page ni limit).
 *
 * Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import { prisma } from '../config/database';
import { accountingEngineController } from '../controllers/accounting-engine.controller';
import { consultaListadoAsientos } from '../utils/listadoAsientos';
import { accountingEngineRoutes } from '../routes/accounting-engine.routes';
import { errorMiddleware } from '../middleware/error.middleware';

const C = `listado-${Date.now()}`;

async function asiento(numeroAsiento: string, fecha: string, estado = 'POSTED') {
  return prisma.journalEntry.create({
    data: {
      companyId: C,
      fecha: new Date(fecha),
      numeroAsiento,
      descripcion: `Asiento ${numeroAsiento}`,
      origen: 'AJUSTE_MANUAL',
      estado,
      lineas: {
        create: [
          { accountCode: '572', accountName: 'Bancos', debe: 10, haber: 0, companyId: C },
          { accountCode: '700', accountName: 'Ventas', debe: 0, haber: 10, companyId: C },
        ],
      },
    },
  });
}

const dia = (n: number) => new Date(Date.UTC(2026, 0, 1 + n)).toISOString();

beforeAll(async () => {
  await prisma.company.create({ data: { id: C, name: 'Listado Test SL', fsBaseUrl: 'http://localhost:8080', fsApiKeyEnc: 'k' } });
  const trabajos: Array<() => Promise<unknown>> = [];
  for (let n = 1; n <= 120; n++) trabajos.push(() => asiento(`L-${String(n).padStart(4, '0')}`, dia(n - 1)));
  for (let n = 1; n <= 3; n++) trabajos.push(() => asiento(`D-${n}`, '2026-06-01T00:00:00Z', 'DRAFT'));
  for (let n = 1; n <= 2; n++) trabajos.push(() => asiento(`P-${n}`, '2026-06-02T00:00:00Z', 'PENDING_REVIEW'));
  trabajos.push(() => asiento('R-1', '2026-06-03T00:00:00Z', 'REVERSED'));
  trabajos.push(() => asiento('L-HORA', '2026-03-31T10:00:00Z'));
  for (let i = 0; i < trabajos.length; i += 20) await Promise.all(trabajos.slice(i, i + 20).map((t) => t()));
}, 120000);

afterAll(async () => {
  await prisma.journalEntry.deleteMany({ where: { companyId: C } });
  await prisma.company.deleteMany({ where: { id: C } });
});

describe('listado paginado de asientos (CAL-03)', () => {
  it('primera pagina de los POSTED: 50 de 121, de mas nuevo a mas antiguo, lineas solo con debe y haber', async () => {
    const r = await accountingEngineController.listarAsientosPagina(C, { estados: ['POSTED'] }, { limit: 50, offset: 0, page: 1 });
    expect(r.items).toHaveLength(50);
    expect(r.total).toBe(121);
    expect(r).toMatchObject({ limit: 50, offset: 0, page: 1 });
    const fechas = r.items.map((a: { fecha: Date }) => a.fecha.getTime());
    expect(fechas).toEqual([...fechas].sort((a, b) => b - a));
    expect(Object.keys(r.items[0].lineas[0]).sort()).toEqual(['debe', 'haber']);
  });

  it('las tres paginas no se solapan y suman 121', async () => {
    const ids = new Set<string>();
    let n = 0;
    for (const page of [1, 2, 3]) {
      const r = await accountingEngineController.listarAsientosPagina(C, { estados: ['POSTED'] }, { limit: 50, offset: (page - 1) * 50, page });
      if (page === 3) expect(r.items).toHaveLength(21);
      for (const a of r.items) ids.add(a.id);
      n += r.items.length;
    }
    expect(n).toBe(121);
    expect(ids.size).toBe(121);
  });

  it('varios estados de una vez: borradores y pendientes de revisar', async () => {
    const r = await accountingEngineController.listarAsientosPagina(C, { estados: ['DRAFT', 'PENDING_REVIEW'] }, { limit: 50, offset: 0, page: 1 });
    expect(r.total).toBe(5);
  });

  it('sin estado, los que esperan aprobacion van primero en todas las paginas', async () => {
    const r = await accountingEngineController.listarAsientosPagina(C, {}, { limit: 6, offset: 0, page: 1 });
    expect(r.total).toBe(127);
    expect(r.items.map((a: { estado: string }) => a.estado)).toEqual(['DRAFT', 'DRAFT', 'DRAFT', 'PENDING_REVIEW', 'PENDING_REVIEW', 'POSTED']);
  });

  it('«hasta» cuenta el dia entero: entra el asiento grabado con hora ese dia', async () => {
    const { filtros } = consultaListadoAsientos({ desde: '2026-03-31', hasta: '2026-03-31' });
    const r = await accountingEngineController.listarAsientosPagina(C, filtros, { limit: 50, offset: 0, page: 1 });
    expect(r.items.map((a: { numeroAsiento: string }) => a.numeroAsiento).sort()).toEqual(['L-0090', 'L-HORA']);
    // La llamada interna con texto (modo antiguo) sigue la misma regla.
    const viejo = await accountingEngineController.listarAsientos(C, { desde: '2026-03-31', hasta: '2026-03-31' });
    expect(viejo).toHaveLength(2);
  });

  it('modo antiguo: un array con las lineas completas', async () => {
    const r = await accountingEngineController.listarAsientos(C, {});
    expect(Array.isArray(r)).toBe(true);
    expect(r).toHaveLength(127);
    expect(r[0].lineas[0].accountCode).toBeDefined();
  });

  it('modo antiguo con tope: devuelve el tope y lo marca como recortado', async () => {
    const r = await accountingEngineController.listarAsientosConTope(C, {}, 100);
    expect(r.asientos).toHaveLength(100);
    expect(r.recortado).toBe(true);
    const justo = await accountingEngineController.listarAsientosConTope(C, {}, 127);
    expect(justo.asientos).toHaveLength(127);
    expect(justo.recortado).toBe(false);
  });

  it('por la API: con page responde { items, total }; sin page, el array; estado o fecha mal, 400', async () => {
    const app = express();
    app.use((req, _res, next) => {
      req.user = {
        userId: 'u-listado',
        email: 'contable@test.local',
        roles: ['contable'],
        companies: [C],
        rolesPorEmpresa: { [C]: ['contable'] },
        sesionVerificada: true,
      } as never;
      next();
    });
    app.use('/companies/:companyId/accounting', accountingEngineRoutes);
    app.use(errorMiddleware);
    const base = `/companies/${C}/accounting/journal-entries`;

    const pag = await request(app).get(`${base}?estado=DRAFT,PENDING_REVIEW&page=1&limit=2`);
    expect(pag.status).toBe(200);
    expect(pag.body).toMatchObject({ total: 5, limit: 2, offset: 0, page: 1 });
    expect(pag.body.items).toHaveLength(2);

    const viejo = await request(app).get(`${base}?estado=PENDING_REVIEW`);
    expect(viejo.status).toBe(200);
    expect(Array.isArray(viejo.body)).toBe(true);
    expect(viejo.body).toHaveLength(2);
    expect(viejo.headers['x-listado-recortado']).toBeUndefined();

    const malEstado = await request(app).get(`${base}?estado=FOO`);
    expect(malEstado.status).toBe(400);
    expect(malEstado.body.error).toContain('Estado no válido: FOO');
    const malaFecha = await request(app).get(`${base}?hasta=2026-02-30`);
    expect(malaFecha.status).toBe(400);
  });

  it('SUSTITUIDO: los asientos retirados al traer la contabilidad de la gestoria salen filtrando por SUSTITUIDO', async () => {
    // Se crea aqui y se borra al final para no mover los totales de los demas casos.
    const s = await asiento('S-1', '2026-06-04T00:00:00Z', 'SUSTITUIDO');
    try {
      const { filtros } = consultaListadoAsientos({ estado: 'SUSTITUIDO' });
      const r = await accountingEngineController.listarAsientosPagina(C, filtros, { limit: 50, offset: 0, page: 1 });
      expect(r.total).toBe(1);
      expect(r.items.map((a: { numeroAsiento: string }) => a.numeroAsiento)).toEqual(['S-1']);

      const app = express();
      app.use((req, _res, next) => {
        req.user = {
          userId: 'u-listado',
          email: 'contable@test.local',
          roles: ['contable'],
          companies: [C],
          rolesPorEmpresa: { [C]: ['contable'] },
          sesionVerificada: true,
        } as never;
        next();
      });
      app.use('/companies/:companyId/accounting', accountingEngineRoutes);
      app.use(errorMiddleware);
      const res = await request(app).get(`/companies/${C}/accounting/journal-entries?estado=SUSTITUIDO&page=1`);
      expect(res.status).toBe(200);
      expect(res.body.total).toBe(1);
      expect(res.body.items[0].numeroAsiento).toBe('S-1');
    } finally {
      await prisma.journalEntry.delete({ where: { id: s.id } });
    }
  });
});
