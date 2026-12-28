/**
 * D37 (libros y expediente de legalización): generar los libros, preparar el expediente, anotar su
 * presentación o su rechazo y subir la diligencia graban su rastro DENTRO de la misma transacción.
 * Si el rastro no se puede grabar, la operación se deshace entera (también el estado de los libros,
 * y sin dejar ficheros sueltos) y el error llega al cliente; si se hace, queda una sola fila, igual
 * que antes.
 *
 * App real y una empresa propia que se borra al acabar. Necesita MySQL. Los casos van en orden.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, jest } from '@jest/globals';
import { prisma } from '../config/database';
import { leerArtefacto } from '../services/registroMercantil.helpers';
import { BD_DE_PRUEBAS, dobleClicConLaPrimeraCaida, prepararEntorno, rastroCaido, type Entorno } from './d37k-ayuda';

const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

let x: Entorno;
let fyId = '';

describeBd('D37: el rastro de los libros y del expediente va dentro de la transacción', () => {
  const crearEjercicio = async (anio: number) =>
    (await prisma.fiscalYear.create({ data: { companyId: x.E, label: String(anio), fechaInicio: `${anio}-01-01`, fechaFin: `${anio}-12-31`, estado: 'CLOSED', closingDate: `${anio}-12-31` } })).id;

  beforeAll(async () => {
    x = await prepararEntorno();
    fyId = await crearEjercicio(2024);
  }, 120_000);
  afterEach(() => {
    jest.restoreAllMocks();
  });
  afterAll(async () => {
    await x?.limpiar();
  }, 120_000);

  const libros = async (fy = fyId) => (await prisma.legalBook.findMany({ where: { fiscalYearId: fy }, orderBy: { type: 'asc' } })).map((l) => [l.type, l.status]);
  const generar = (fy = fyId, tipos: string[] = ['DIARIO', 'ACTAS']) => x.c.post(`/fiscal-years/${fy}/books/generate`, { tipos });

  describe('generar los libros', () => {
    it('si el rastro no se puede grabar, no queda ningún libro ni su PDF', async () => {
      rastroCaido();
      const r = await generar();
      expect(r.status).toBeGreaterThanOrEqual(500);
      expect(await libros()).toEqual([]);
      expect(await x.ficheros()).toEqual([]);
      expect(await x.rastro('GENERATE_BOOKS')).toHaveLength(0);
    }, 60_000);

    it('con el rastro en pie quedan todos y una sola fila, con los tipos pedidos', async () => {
      const r = await generar();
      expect(r.status).toBe(201);
      expect(r.body.data.map((l: { type: string; status: string }) => [l.type, l.status])).toEqual([['DIARIO', 'GENERATED'], ['ACTAS', 'SIN_DATOS']]);
      expect(await libros()).toEqual([['ACTAS', 'SIN_DATOS'], ['DIARIO', 'GENERATED']]);
      expect(await x.ficheros()).toHaveLength(1);
      const filas = await x.rastro('GENERATE_BOOKS');
      expect(filas).toHaveLength(1);
      expect(filas[0]).toMatchObject({ userId: x.admin, resourceType: 'LEGAL_BOOK', resourceId: fyId });
      expect(filas[0].meta).toEqual({ tipos: ['DIARIO', 'ACTAS'] });
    }, 60_000);

    it('si falla el rastro al regenerar, el libro conserva el PDF y la huella que tenía', async () => {
      const antes = await prisma.legalBook.findFirstOrThrow({ where: { fiscalYearId: fyId, type: 'DIARIO' } });
      rastroCaido();
      expect((await generar()).status).toBeGreaterThanOrEqual(500);
      expect(await prisma.legalBook.findUniqueOrThrow({ where: { id: antes.id } })).toEqual(antes);
      expect(await x.ficheros()).toHaveLength(1);
      expect((await leerArtefacto(antes.filePath)).subarray(0, 5).toString('latin1')).toBe('%PDF-');
      expect(await x.rastro('GENERATE_BOOKS')).toHaveLength(1);
    }, 60_000);

    it('el mismo libro pedido dos veces deja una sola fila del libro, y varias peticiones a la vez salen todas adelante', async () => {
      const otro = await crearEjercicio(2023);
      expect((await generar(otro, ['DIARIO', 'DIARIO'])).status).toBe(201);
      expect(await libros(otro)).toEqual([['DIARIO', 'GENERATED']]);
      const rs = await Promise.all([generar(otro, ['DIARIO', 'ACTAS']), generar(otro, ['DIARIO']), generar(otro, ['DIARIO'])]);
      expect(rs.map((r) => r.status)).toEqual([201, 201, 201]);
      expect(await x.rastro('GENERATE_BOOKS')).toHaveLength(5);
    }, 60_000);
  });

  const paquetes = () => prisma.legalizationPackage.findMany({ where: { fiscalYearId: fyId }, orderBy: { createdAt: 'asc' } });
  const diario = async () => (await prisma.legalBook.findFirstOrThrow({ where: { fiscalYearId: fyId, type: 'DIARIO' } })).status;
  const preparar = () => x.c.post(`/fiscal-years/${fyId}/legalization-package`, {});

  describe('preparar el expediente', () => {
    it('si el rastro no se puede grabar, no queda ni el expediente ni su ZIP, y los libros siguen igual', async () => {
      const antes = await x.ficheros();
      rastroCaido();
      const r = await preparar();
      expect(r.status).toBeGreaterThanOrEqual(500);
      expect(await paquetes()).toEqual([]);
      expect(await diario()).toBe('GENERATED');
      expect(await x.ficheros()).toEqual(antes);
      expect(await x.rastro('CREATE_LEGALIZATION_PACKAGE')).toHaveLength(0);
    }, 60_000);

    it('con el rastro en pie queda preparado y deja una sola fila', async () => {
      const r = await preparar();
      expect(r.status).toBe(201);
      const [p, ...otros] = await paquetes();
      expect(otros).toEqual([]);
      expect(p).toMatchObject({ id: r.body.data.packageId, status: 'CREATED' });
      expect(await diario()).toBe('PACKAGE_READY');
      const filas = await x.rastro('CREATE_LEGALIZATION_PACKAGE');
      expect(filas).toHaveLength(1);
      expect(filas[0]).toMatchObject({ userId: x.admin, resourceType: 'LEGALIZATION_PACKAGE', resourceId: p.id, meta: null });
    }, 60_000);

    it('varios a la vez salen todos adelante, cada uno con su fila', async () => {
      const rs = await Promise.all([preparar(), preparar(), preparar()]);
      expect(rs.map((r) => r.status)).toEqual([201, 201, 201]);
      expect(await x.rastro('CREATE_LEGALIZATION_PACKAGE')).toHaveLength(4);
      // Se deja uno solo para los casos de abajo.
      const [, ...sobran] = await paquetes();
      await prisma.legalizationPackage.deleteMany({ where: { id: { in: sobran.map((p) => p.id) } } });
    }, 60_000);
  });

  describe('anotar la presentación, subir la diligencia y anotar un rechazo', () => {
    const paquete = async () => (await paquetes())[0];
    const presentar = async () => x.c.patch(`/legalization-packages/${(await paquete()).id}`, { status: 'FILED', filedAt: '2025-03-01', registryEntryNumber: 'PRUEBA-1' });
    const diligencia = async () => x.c.post(`/legalization-packages/${(await paquete()).id}/diligence`, { contenidoBase64: Buffer.from('%PDF-1.4\n%%EOF\n').toString('base64') });

    it('si el rastro no se puede grabar, no queda presentado ni cambian los libros', async () => {
      rastroCaido();
      const r = await presentar();
      expect(r.status).toBeGreaterThanOrEqual(500);
      expect(await paquete()).toMatchObject({ status: 'CREATED', filedAt: null, registryEntryNumber: null });
      expect(await diario()).toBe('PACKAGE_READY');
      expect(await x.rastro('FILE_LEGALIZATION_PACKAGE')).toHaveLength(0);
    }, 60_000);

    it('con el rastro en pie queda presentado y deja una sola fila, con el número de entrada', async () => {
      const r = await presentar();
      expect(r.status).toBe(200);
      const p = await paquete();
      expect(p).toMatchObject({ status: 'FILED', filedAt: '2025-03-01', registryEntryNumber: 'PRUEBA-1' });
      expect(await diario()).toBe('FILED');
      const filas = await x.rastro('FILE_LEGALIZATION_PACKAGE');
      expect(filas).toHaveLength(1);
      expect(filas[0]).toMatchObject({ userId: x.admin, resourceType: 'LEGALIZATION_PACKAGE', resourceId: p.id });
      expect(filas[0].meta).toEqual({ registryEntryNumber: 'PRUEBA-1' });
    }, 60_000);

    it('si el rastro no se puede grabar, la diligencia no se guarda ni deja su PDF', async () => {
      const antes = await x.ficheros();
      rastroCaido();
      const r = await diligencia();
      expect(r.status).toBeGreaterThanOrEqual(500);
      expect(await paquete()).toMatchObject({ status: 'FILED', diligencePath: null });
      expect(await diario()).toBe('FILED');
      expect(await x.ficheros()).toEqual(antes);
      expect(await x.rastro('UPLOAD_DILIGENCE')).toHaveLength(0);
    }, 60_000);

    it('doble clic y la primera se deshace: el expediente aceptado conserva la diligencia', async () => {
      const otro = await crearEjercicio(2022);
      const { id } = await prisma.legalizationPackage.create({ data: { companyId: x.E, fiscalYearId: otro, zipPath: 'inventado.zip', hash: 'x', size: 1, status: 'FILED' } });
      const antes = await x.ficheros();
      const [primera, segunda] = await dobleClicConLaPrimeraCaida(() => x.c.post(`/legalization-packages/${id}/diligence`, { contenidoBase64: Buffer.from('%PDF-1.4\n%%EOF\n').toString('base64') }));
      expect(primera.status).toBeGreaterThanOrEqual(500);
      expect(segunda.status).toBe(200);
      const p = await prisma.legalizationPackage.findUniqueOrThrow({ where: { id } });
      expect(p.status).toBe('ACCEPTED');
      // Solo se ha añadido la diligencia guardada, y se puede leer.
      expect((await x.ficheros()).filter((f) => !antes.includes(f)).map((f) => `storage/${f}`)).toEqual([p.diligencePath]);
      expect((await leerArtefacto(p.diligencePath!)).toString('latin1')).toContain('%PDF-1.4');
      // Fuera, para que los casos de abajo cuenten solo sus filas.
      await prisma.auditLog.deleteMany({ where: { companyId: x.E, action: 'UPLOAD_DILIGENCE', resourceId: id } });
    }, 60_000);

    it('con el rastro en pie queda legalizado y deja una sola fila', async () => {
      const antes = await x.ficheros();
      const r = await diligencia();
      expect(r.status).toBe(200);
      const p = await paquete();
      expect(p.status).toBe('ACCEPTED');
      expect((await leerArtefacto(p.diligencePath!)).toString('latin1')).toContain('%PDF-1.4');
      expect(await diario()).toBe('ACCEPTED');
      expect(await x.ficheros()).toHaveLength(antes.length + 1);
      const filas = await x.rastro('UPLOAD_DILIGENCE');
      expect(filas).toHaveLength(1);
      expect(filas[0]).toMatchObject({ userId: x.admin, resourceType: 'LEGALIZATION_PACKAGE', resourceId: p.id, meta: null });
    }, 60_000);

    it('un rechazo sin rastro no cambia nada; con él, vuelve los libros a «Generado» y deja su fila', async () => {
      await prisma.legalizationPackage.updateMany({ where: { fiscalYearId: fyId }, data: { status: 'FILED' } });
      await prisma.legalBook.updateMany({ where: { fiscalYearId: fyId, type: 'DIARIO' }, data: { status: 'FILED' } });
      const rechazar = async () => x.c.patch(`/legalization-packages/${(await paquete()).id}`, { status: 'REJECTED' });
      const caido = rastroCaido();
      expect((await rechazar()).status).toBeGreaterThanOrEqual(500);
      expect([(await paquete()).status, await diario()]).toEqual(['FILED', 'FILED']);
      expect(await x.rastro('FILE_LEGALIZATION_PACKAGE')).toHaveLength(1);
      caido.mockRestore();
      expect((await rechazar()).status).toBe(200);
      expect([(await paquete()).status, await diario()]).toEqual(['REJECTED', 'GENERATED']);
      const filas = await x.rastro('FILE_LEGALIZATION_PACKAGE');
      expect(filas).toHaveLength(2);
      expect(filas[1].meta).toEqual({ registryEntryNumber: 'PRUEBA-1' });
    }, 60_000);
  });
});
