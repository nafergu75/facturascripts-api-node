/**
 * D37 (ejercicios): crear un ejercicio, el del año en curso que se crea solo al abrir la lista y
 * guardar las fechas de las cuentas graban su rastro DENTRO de la misma transacción. Si el rastro
 * no se puede grabar, la operación no queda hecha y el error llega al cliente; si se hace, queda
 * una sola fila, igual que antes.
 *
 * App real y una empresa propia que se borra al acabar. Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, jest } from '@jest/globals';
import { prisma } from '../config/database';
import { anioEspana } from '../utils/fechas';
import { BD_DE_PRUEBAS, prepararEntorno, rastroCaido, type Entorno } from './d37k-ayuda';

const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

let x: Entorno;
let R = '';

describeBd('D37: el rastro de los ejercicios va dentro de la transacción', () => {
  beforeAll(async () => {
    x = await prepararEntorno();
    R = `/companies/${x.E}/fiscal-years`;
  }, 120_000);
  afterEach(() => {
    jest.restoreAllMocks();
  });
  afterAll(async () => {
    await x?.limpiar();
  }, 120_000);

  const ejercicio = (label: string) => prisma.fiscalYear.findFirst({ where: { companyId: x.E, label } });

  describe('crear un ejercicio', () => {
    it('si el rastro no se puede grabar, no se crea', async () => {
      rastroCaido();
      const r = await x.c.post(R, { anio: 2024 });
      expect(r.status).toBeGreaterThanOrEqual(500);
      expect(await ejercicio('2024')).toBeNull();
      expect(await x.rastro('CREATE_FISCAL_YEAR')).toHaveLength(0);
    }, 60_000);

    it('varias peticiones a la vez: uno creado con su única fila y un 409 para las demás', async () => {
      const rs = await Promise.all([1, 2, 3].map(() => x.c.post(R, { anio: 2024 })));
      expect(rs.map((r) => r.status).sort()).toEqual([201, 409, 409]);
      const fy = (await ejercicio('2024'))!;
      expect(fy).toMatchObject({ estado: 'OPEN', fechaInicio: '2024-01-01', fechaFin: '2024-12-31' });
      expect(rs.find((r) => r.status === 201)!.body.data.id).toBe(fy.id);
      const filas = await x.rastro('CREATE_FISCAL_YEAR');
      expect(filas).toHaveLength(1);
      expect(filas[0]).toMatchObject({ userId: x.admin, resourceType: 'FISCAL_YEAR', resourceId: fy.id, meta: null });
    }, 60_000);
  });

  describe('fechas de formulación y aprobación de las cuentas', () => {
    const guardar = async (cuerpo: object) => x.c.put(`/fiscal-years/${(await ejercicio('2024'))!.id}/fechas-cuentas`, cuerpo);

    it('si el rastro no se puede grabar, las fechas no cambian', async () => {
      rastroCaido();
      const r = await guardar({ fechaFormulacion: '2025-03-20' });
      expect(r.status).toBeGreaterThanOrEqual(500);
      expect(await ejercicio('2024')).toMatchObject({ fechaFormulacion: null, fechaAprobacionJunta: null });
      expect(await x.rastro('UPDATE_ANNUAL_ACCOUNTS_DATES')).toHaveLength(0);
    }, 60_000);

    it('con el rastro en pie se guardan y dejan una sola fila, con las dos fechas', async () => {
      const r = await guardar({ fechaFormulacion: '2025-03-20' });
      expect(r.status).toBe(200);
      expect(r.body.data).toMatchObject({ fechaFormulacion: '2025-03-20', fechaAprobacionJunta: null });
      const fy = (await ejercicio('2024'))!;
      expect(fy.fechaFormulacion).toBe('2025-03-20');
      const filas = await x.rastro('UPDATE_ANNUAL_ACCOUNTS_DATES');
      expect(filas).toHaveLength(1);
      expect(filas[0]).toMatchObject({ userId: x.admin, resourceType: 'FISCAL_YEAR', resourceId: fy.id });
      expect(filas[0].meta).toEqual({ ejercicio: '2024', fechaFormulacion: '2025-03-20', fechaAprobacionJunta: null });
    }, 60_000);
  });

  describe('ejercicio del año en curso, creado al abrir la lista', () => {
    const enCurso = String(anioEspana());

    it('si el rastro no se puede grabar, no se crea', async () => {
      rastroCaido();
      const r = await x.c.get(R);
      expect(r.status).toBeGreaterThanOrEqual(500);
      expect(await ejercicio(enCurso)).toBeNull();
      expect(await x.rastro('CREATE_FISCAL_YEAR_AUTO')).toHaveLength(0);
    }, 60_000);

    it('con el rastro en pie se crea y deja una sola fila; volver a abrir la lista no deja otra', async () => {
      const rs = await Promise.all([x.c.get(R), x.c.get(R)]);
      expect(rs.map((r) => r.status)).toEqual([200, 200]);
      // Con el ejercicio ya creado no hay nada que grabar: el rastro caído no estorba a la lista.
      rastroCaido();
      expect((await x.c.get(R)).status).toBe(200);
      const fy = (await ejercicio(enCurso))!;
      const filas = await x.rastro('CREATE_FISCAL_YEAR_AUTO');
      expect(filas).toHaveLength(1);
      expect(filas[0]).toMatchObject({ userId: x.admin, resourceType: 'FISCAL_YEAR', resourceId: fy.id });
      expect(filas[0].meta).toEqual({ ejercicio: enCurso, motivo: 'Ejercicio del año en curso creado al abrir la lista de ejercicios.' });
    }, 60_000);
  });
});
