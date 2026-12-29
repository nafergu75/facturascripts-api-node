/**
 * D37 (L1): solo se anota como presentado un expediente cuyo ZIP lleva los libros actuales. Bastaba con
 * que quedara alguno en el expediente: regenerando solo el Diario, se presentaba un ZIP con el Diario
 * antiguo y el nuevo ya no se podía legalizar. Ahora, 409 y no cambia nada. Un libro que no va en ese
 * ZIP (se legaliza por separado) no lo impide.
 *
 * Por la ruta real. Necesita MySQL. Datos inventados.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, jest } from '@jest/globals';
import { prisma } from '../config/database';
import { BD_DE_PRUEBAS, prepararEntorno, type Entorno } from './d37k-ayuda';

const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

type Respuesta = { status: number; body: { message?: string; data?: { packageId?: string } } };
const NO_CORRESPONDE = 'El ZIP de este expediente ya no corresponde a los libros actuales: prepara uno nuevo.';
let x: Entorno;

describeBd('D37: solo se presenta un expediente con los libros actuales', () => {
  const generar = (fy: string, ...tipos: string[]): Promise<Respuesta> => x.c.post(`/fiscal-years/${fy}/books/generate`, { tipos }).then((r) => r);
  const presentar = (id: string): Promise<Respuesta> => x.c.patch(`/legalization-packages/${id}`, { status: 'FILED', filedAt: '2025-03-01', registryEntryNumber: 'PRUEBA-1' }).then((r) => r);
  const preparar = async (fy: string, bookIds?: string[]): Promise<string> => {
    const r: Respuesta = await x.c.post(`/fiscal-years/${fy}/legalization-package`, bookIds ? { bookIds } : {});
    expect(r.status).toBe(201);
    return r.body.data!.packageId!;
  };
  const libros = async (fy: string) => Object.fromEntries((await prisma.legalBook.findMany({ where: { fiscalYearId: fy } })).map((l) => [l.type, l.status]));
  const idDe = async (fy: string, type: string) => (await prisma.legalBook.findFirstOrThrow({ where: { fiscalYearId: fy, type } })).id;
  const estado = async (id: string) => (await prisma.legalizationPackage.findUniqueOrThrow({ where: { id } })).status;
  const presentados = async () => (await x.rastro('FILE_LEGALIZATION_PACKAGE')).length;

  /** Ejercicio cerrado con el Diario y el de Inventarios generados. */
  async function conLibros(anio: number): Promise<string> {
    const fy = (await prisma.fiscalYear.create({ data: { companyId: x.E, label: String(anio), fechaInicio: `${anio}-01-01`, fechaFin: `${anio}-12-31`, estado: 'CLOSED', closingDate: `${anio}-12-31` } })).id;
    expect((await generar(fy, 'DIARIO', 'INVENTARIOS_CUENTAS_ANUALES')).status).toBe(201);
    return fy;
  }

  beforeAll(async () => {
    x = await prepararEntorno();
  }, 120_000);
  afterEach(() => {
    jest.restoreAllMocks();
  });
  afterAll(async () => {
    await x?.limpiar();
  }, 120_000);

  it('si se ha regenerado uno de sus libros, 409; con un expediente nuevo se presenta', async () => {
    const fy = await conLibros(2024);
    const id = await preparar(fy);
    expect((await generar(fy, 'DIARIO')).status).toBe(201);
    const antes = await presentados();

    const r = await presentar(id);
    expect(r.status).toBe(409);
    expect(r.body.message).toBe(NO_CORRESPONDE);
    expect(await estado(id)).toBe('CREATED');
    expect(await libros(fy)).toEqual({ DIARIO: 'GENERATED', INVENTARIOS_CUENTAS_ANUALES: 'PACKAGE_READY' });
    expect(await presentados()).toBe(antes);

    expect((await presentar(await preparar(fy))).status).toBe(200);
    expect(await libros(fy)).toEqual({ DIARIO: 'FILED', INVENTARIOS_CUENTAS_ANUALES: 'FILED' });
  }, 60_000);

  it('si se regenera justo mientras se presenta, tampoco', async () => {
    const fy = await conLibros(2023);
    const id = await preparar(fy);
    const abrir = prisma.$transaction.bind(prisma) as (...a: unknown[]) => Promise<unknown>;
    let otra = 0;
    jest.spyOn(prisma, '$transaction').mockImplementationOnce((async (...a: unknown[]) => {
      otra = (await generar(fy, 'DIARIO')).status;
      return abrir(...a);
    }) as never);
    const r = await presentar(id);
    expect(otra).toBe(201);
    expect(r.status).toBe(409);
    expect(await estado(id)).toBe('CREATED');
    expect(await libros(fy)).toEqual({ DIARIO: 'GENERATED', INVENTARIOS_CUENTAS_ANUALES: 'PACKAGE_READY' });
  }, 60_000);

  it('los libros se pueden legalizar por separado: regenerar el que no va en el ZIP no lo impide', async () => {
    const fy = await conLibros(2022);
    const id = await preparar(fy, [await idDe(fy, 'DIARIO')]);
    expect((await generar(fy, 'INVENTARIOS_CUENTAS_ANUALES')).status).toBe(201);
    expect((await presentar(id)).status).toBe(200);
    expect(await libros(fy)).toEqual({ DIARIO: 'FILED', INVENTARIOS_CUENTAS_ANUALES: 'GENERATED' });

    const segundo = await preparar(fy, [await idDe(fy, 'INVENTARIOS_CUENTAS_ANUALES')]);
    expect((await presentar(segundo)).status).toBe(200);
    expect(await libros(fy)).toEqual({ DIARIO: 'FILED', INVENTARIOS_CUENTAS_ANUALES: 'FILED' });
  }, 60_000);
});
