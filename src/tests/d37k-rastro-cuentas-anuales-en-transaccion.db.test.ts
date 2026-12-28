/**
 * D37 (cuentas anuales): generar una versión de las cuentas y guardar las notas de la memoria graban
 * su rastro DENTRO de la misma transacción. Si el rastro no se puede grabar, no queda la versión (la
 * anterior sigue siendo la última y no queda un PDF suelto) ni cambian las notas, y el error llega al
 * cliente; si se hace, queda una sola fila, igual que antes.
 *
 * App real y una empresa propia que se borra al acabar. Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, jest } from '@jest/globals';
import { prisma } from '../config/database';
import { BD_DE_PRUEBAS, prepararEntorno, rastroCaido, type Entorno } from './d37k-ayuda';

const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

let x: Entorno;
let fyId = '';

describeBd('D37: el rastro de las cuentas anuales va dentro de la transacción', () => {
  beforeAll(async () => {
    x = await prepararEntorno();
    fyId = (await prisma.fiscalYear.create({ data: { companyId: x.E, label: '2024', fechaInicio: '2024-01-01', fechaFin: '2024-12-31', estado: 'OPEN' } })).id;
    await prisma.journalEntry.create({
      data: {
        companyId: x.E,
        fecha: new Date('2024-01-02T00:00:00Z'),
        numeroAsiento: `D37K-${x.E}-1`,
        descripcion: 'Aportación inventada',
        origen: 'AJUSTE_MANUAL',
        estado: 'POSTED',
        lineas: { create: [['572', 10000, 0], ['100', 0, 10000]].map(([cuenta, debe, haber]) => ({ companyId: x.E, accountCode: String(cuenta), accountName: String(cuenta), debe: Number(debe), haber: Number(haber) })) },
      },
    });
  }, 120_000);
  afterEach(() => {
    jest.restoreAllMocks();
  });
  afterAll(async () => {
    await x?.limpiar();
  }, 120_000);

  const versiones = () => prisma.annualAccounts.findMany({ where: { fiscalYearId: fyId }, orderBy: { version: 'asc' }, select: { id: true, version: true, isLatestVersion: true, status: true } });
  const generar = () => x.c.post(`/fiscal-years/${fyId}/annual-accounts/generate`, { modelo: 'ABREVIADO' });

  describe('generar las cuentas', () => {
    it('si el rastro no se puede grabar, no queda ni la versión ni su PDF', async () => {
      rastroCaido();
      const r = await generar();
      expect(r.status).toBeGreaterThanOrEqual(500);
      expect(await versiones()).toEqual([]);
      expect(await x.ficheros()).toEqual([]);
      expect(await x.rastro('GENERATE_ANNUAL_ACCOUNTS')).toHaveLength(0);
    }, 60_000);

    it('con el rastro en pie quedan la versión, su PDF y una sola fila', async () => {
      const r = await generar();
      expect(r.status).toBe(201);
      const [v1, ...otras] = await versiones();
      expect(otras).toEqual([]);
      expect(v1).toMatchObject({ id: r.body.data.accountId, version: 1, isLatestVersion: true, status: 'DRAFT' });
      expect(await x.ficheros()).toHaveLength(1);
      const filas = await x.rastro('GENERATE_ANNUAL_ACCOUNTS');
      expect(filas).toHaveLength(1);
      expect(filas[0]).toMatchObject({ userId: x.admin, resourceType: 'ANNUAL_ACCOUNTS', resourceId: v1.id });
      expect(r.body.data.bloqueos.length).toBeGreaterThan(0);
      expect(filas[0].meta).toEqual({ modelo: 'ABREVIADO', status: 'DRAFT', bloqueos: r.body.data.bloqueos.length });
    }, 60_000);

    it('si el rastro de una segunda versión no se puede grabar, la primera sigue siendo la última y conserva su PDF', async () => {
      rastroCaido();
      expect((await generar()).status).toBeGreaterThanOrEqual(500);
      expect(await versiones()).toEqual([expect.objectContaining({ version: 1, isLatestVersion: true })]);
      const ficheros = await x.ficheros();
      expect(ficheros).toHaveLength(1);
      expect(ficheros[0]).toMatch(/cuentas-anuales-2024-v1\.pdf$/);
      expect(await x.rastro('GENERATE_ANNUAL_ACCOUNTS')).toHaveLength(1);
    }, 60_000);

    it('con el rastro en pie la segunda versión releva a la primera y deja su fila', async () => {
      expect((await generar()).status).toBe(201);
      expect((await versiones()).map((v) => [v.version, v.isLatestVersion])).toEqual([[1, false], [2, true]]);
      expect(await x.rastro('GENERATE_ANNUAL_ACCOUNTS')).toHaveLength(2);
    }, 60_000);

    it('varias generaciones a la vez salen todas adelante, cada una con su fila (como antes de la transacción)', async () => {
      const otro = (await prisma.fiscalYear.create({ data: { companyId: x.E, label: '2023', fechaInicio: '2023-01-01', fechaFin: '2023-12-31', estado: 'OPEN' } })).id;
      const rs = await Promise.all([1, 2, 3, 4].map(() => x.c.post(`/fiscal-years/${otro}/annual-accounts/generate`, { modelo: 'PYME' })));
      expect(rs.map((r) => r.status)).toEqual([201, 201, 201, 201]);
      expect(await prisma.annualAccounts.count({ where: { fiscalYearId: otro } })).toBe(4);
      expect(await x.rastro('GENERATE_ANNUAL_ACCOUNTS')).toHaveLength(6);
    }, 60_000);
  });

  describe('guardar las notas de la memoria', () => {
    const notas = async () => (await prisma.fiscalYear.findUniqueOrThrow({ where: { id: fyId } })).memoriaNotas;
    const guardar = () => x.c.put(`/fiscal-years/${fyId}/memoria`, { hechosPosteriores: 'No se han producido.' });

    it('si el rastro no se puede grabar, las notas no cambian', async () => {
      rastroCaido();
      const r = await guardar();
      expect(r.status).toBeGreaterThanOrEqual(500);
      expect(await notas()).toBeNull();
      expect(await x.rastro('UPDATE_MEMORIA_NOTES')).toHaveLength(0);
    }, 60_000);

    it('con el rastro en pie se guardan y dejan una sola fila, sin el texto de las notas', async () => {
      const r = await guardar();
      expect(r.status).toBe(200);
      expect(r.body.data.notas).toMatchObject({ hechosPosteriores: 'No se han producido.' });
      expect(await notas()).toMatchObject({ hechosPosteriores: 'No se han producido.' });
      const filas = await x.rastro('UPDATE_MEMORIA_NOTES');
      expect(filas).toHaveLength(1);
      expect(filas[0]).toMatchObject({ userId: x.admin, resourceType: 'FISCAL_YEAR', resourceId: fyId, meta: null });
    }, 60_000);
  });
});
