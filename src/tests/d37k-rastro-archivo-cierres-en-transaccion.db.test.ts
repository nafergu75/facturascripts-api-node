/**
 * D37 (archivo de cierres): crear el cierre, cambiar su estado, subir un documento y guardar los
 * datos de un ejercicio anterior graban su rastro DENTRO de la misma transacción. Si el rastro no
 * se puede grabar, la operación no queda hecha (ni el fichero subido, suelto) y el error llega al
 * cliente; si se hace, queda una sola fila, igual que antes.
 *
 * App real y una empresa propia que se borra al acabar. Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, jest } from '@jest/globals';
import { prisma } from '../config/database';
import { BD_DE_PRUEBAS, prepararEntorno, rastroCaido, type Entorno } from './d37k-ayuda';

const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

let x: Entorno;
let R = '';

describeBd('D37: el rastro del archivo de cierres va dentro de la transacción', () => {
  beforeAll(async () => {
    x = await prepararEntorno();
    R = `/companies/${x.E}/accounting/closures`;
  }, 120_000);
  afterEach(() => {
    jest.restoreAllMocks();
  });
  afterAll(async () => {
    await x?.limpiar();
  }, 120_000);

  const cierre = (ejercicio: number) => prisma.accountingClosure.findFirst({ where: { companyId: x.E, ejercicio } });

  describe('crear el cierre', () => {
    it('si el rastro no se puede grabar, no se crea', async () => {
      rastroCaido();
      const r = await x.c.post(R, { ejercicio: 2023 });
      expect(r.status).toBeGreaterThanOrEqual(500);
      expect(await cierre(2023)).toBeNull();
      expect(await x.rastro('CREAR_CIERRE_PERIODO')).toHaveLength(0);
    }, 60_000);

    it('con el rastro en pie se crea y deja una sola fila; repetirlo es un 400 sin rastro', async () => {
      const r = await x.c.post(R, { ejercicio: 2023 });
      expect(r.status).toBe(201);
      const id = (await cierre(2023))!.id;
      expect(r.body.data.cierre).toMatchObject({ id, ejercicio: 2023, estado: 'ABIERTO' });
      expect((await x.c.post(R, { ejercicio: 2023 })).status).toBe(400);
      const filas = await x.rastro('CREAR_CIERRE_PERIODO');
      expect(filas).toHaveLength(1);
      expect(filas[0]).toMatchObject({ userId: x.admin, resourceType: 'ACCOUNTING_CLOSURE', resourceId: id });
      expect(filas[0].meta).toEqual({ ejercicio: 2023 });
    }, 60_000);
  });

  describe('cambiar el estado del cierre', () => {
    it('si el rastro no se puede grabar, el estado no cambia', async () => {
      rastroCaido();
      const r = await x.c.patch(`${R}/2023/status`, { estado: 'cerrado', observaciones: 'Prueba' });
      expect(r.status).toBeGreaterThanOrEqual(500);
      expect(await cierre(2023)).toMatchObject({ estado: 'ABIERTO', observaciones: null, fechaCierre: null });
      expect(await x.rastro('CAMBIAR_ESTADO_CIERRE')).toHaveLength(0);
    }, 60_000);

    it('con el rastro en pie cambia y deja una sola fila, con el estado tal y como se pidió', async () => {
      const r = await x.c.patch(`${R}/2023/status`, { estado: 'cerrado', observaciones: 'Prueba' });
      expect(r.status).toBe(200);
      const fila = (await cierre(2023))!;
      expect(fila).toMatchObject({ estado: 'CERRADO', observaciones: 'Prueba' });
      const filas = await x.rastro('CAMBIAR_ESTADO_CIERRE');
      expect(filas).toHaveLength(1);
      expect(filas[0]).toMatchObject({ userId: x.admin, resourceType: 'ACCOUNTING_CLOSURE', resourceId: fila.id });
      expect(filas[0].meta).toEqual({ estado: 'cerrado' });
    }, 60_000);
  });

  describe('subir un documento', () => {
    const subir = (ejercicio: number, nombre = 'memoria.pdf') =>
      x.c.post(`${R}/${ejercicio}/upload?tipoContenido=MEMORIA`, { nombreArchivo: nombre, mimeType: 'application/pdf', contenidoBase64: Buffer.from('%PDF-1.4\n%%EOF\n').toString('base64') });

    it('si el rastro no se puede grabar, no queda ni el documento, ni el archivo del ejercicio, ni el fichero', async () => {
      rastroCaido();
      const r = await subir(2022);
      expect(r.status).toBeGreaterThanOrEqual(500);
      expect(await cierre(2022)).toBeNull();
      expect(await prisma.accountingClosureFile.count({ where: { companyId: x.E } })).toBe(0);
      expect(await x.ficheros()).toEqual([]);
      expect(await x.rastro('SUBIR_ARCHIVO_CIERRE')).toHaveLength(0);
    }, 60_000);

    it('con el rastro en pie se guarda y deja una sola fila', async () => {
      const r = await subir(2022);
      expect(r.status).toBe(201);
      const doc = await prisma.accountingClosureFile.findFirstOrThrow({ where: { companyId: x.E } });
      expect(doc).toMatchObject({ ejercicio: 2022, nombre: 'memoria.pdf', uploadedBy: x.admin, closureId: (await cierre(2022))!.id });
      expect(r.body.data.archivo.id).toBe(doc.id);
      expect(await x.ficheros()).toHaveLength(1);
      const filas = await x.rastro('SUBIR_ARCHIVO_CIERRE');
      expect(filas).toHaveLength(1);
      expect(filas[0]).toMatchObject({ userId: x.admin, resourceType: 'ACCOUNTING_CLOSURE_FILE', resourceId: doc.id });
      expect(filas[0].meta).toEqual({ tipoArchivo: 'PDF', tipoContenido: 'MEMORIA' });
    }, 60_000);

    it('varias primeras subidas a la vez usan el mismo archivo del ejercicio, cada una con su rastro', async () => {
      const antes = (await x.rastro('SUBIR_ARCHIVO_CIERRE')).length;
      const rs = await Promise.all([subir(2021, 'a.pdf'), subir(2021, 'b.pdf'), subir(2021, 'c.pdf')]);
      expect(rs.map((r) => r.status)).toEqual([201, 201, 201]);
      expect(await prisma.accountingClosure.count({ where: { companyId: x.E, ejercicio: 2021 } })).toBe(1);
      expect(await prisma.accountingClosureFile.count({ where: { companyId: x.E, ejercicio: 2021 } })).toBe(3);
      expect(await x.rastro('SUBIR_ARCHIVO_CIERRE')).toHaveLength(antes + 3);
    }, 60_000);
  });

  describe('guardar los datos de un ejercicio anterior', () => {
    const guardar = (datos: object) => x.c.post(`${R}/prior-years`, { ejercicio: 2020, ...datos });
    const datos = (ejercicio = 2020) => prisma.priorYearData.findFirst({ where: { companyId: x.E, ejercicio } });

    it('si el rastro no se puede grabar, no se guardan', async () => {
      rastroCaido();
      const r = await guardar({ ingresos: 100 });
      expect(r.status).toBeGreaterThanOrEqual(500);
      expect(await datos()).toBeNull();
      expect(await x.rastro('GUARDAR_DATOS_EJERCICIO')).toHaveLength(0);
    }, 60_000);

    it('con el rastro en pie se guardan y dejan una sola fila', async () => {
      const r = await guardar({ ingresos: 100 });
      expect(r.status).toBe(201);
      const fila = (await datos())!;
      expect(fila).toMatchObject({ ingresos: 100, estado: 'BORRADOR' });
      const filas = await x.rastro('GUARDAR_DATOS_EJERCICIO');
      expect(filas).toHaveLength(1);
      expect(filas[0]).toMatchObject({ userId: x.admin, resourceType: 'PRIOR_YEAR_DATA', resourceId: fila.id });
      expect(filas[0].meta).toEqual({ ejercicio: 2020 });
    }, 60_000);

    it('si el rastro no se puede grabar, tampoco se cambian los que ya había', async () => {
      rastroCaido();
      expect((await guardar({ ingresos: 999 })).status).toBeGreaterThanOrEqual(500);
      expect(await datos()).toMatchObject({ ingresos: 100 });
      expect(await x.rastro('GUARDAR_DATOS_EJERCICIO')).toHaveLength(1);
    }, 60_000);

    it('varias a la vez sobre el mismo ejercicio nuevo no chocan', async () => {
      const rs = await Promise.all([1, 2, 3, 4].map((n) => x.c.post(`${R}/prior-years`, { ejercicio: 2019, ingresos: n })));
      expect(rs.map((r) => r.status)).toEqual([201, 201, 201, 201]);
      expect(await prisma.priorYearData.count({ where: { companyId: x.E, ejercicio: 2019 } })).toBe(1);
      expect(await x.rastro('GUARDAR_DATOS_EJERCICIO')).toHaveLength(5);
    }, 60_000);
  });
});
