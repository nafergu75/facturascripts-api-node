/**
 * D37 (R1 y R2): preparar el expediente mientras otra persona regenera los libros o presenta otro
 * expediente. Se leían y se montaba el ZIP antes de abrir la transacción y dentro no se volvía a
 * mirar: quedaba presentado un ZIP con un PDF antiguo, o dos expedientes con el mismo libro. Ahora la que llega tarde se rechaza, sin cambiar nada, sin rastro y sin dejar su fichero.
 *
 * Por la ruta real. Necesita MySQL. Datos inventados.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, jest } from '@jest/globals';
import { prisma } from '../config/database';
import * as almacen from '../utils/storage';
import { BD_DE_PRUEBAS, prepararEntorno, type Entorno } from './d37k-ayuda';

const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

type Respuesta = { status: number; body: { message?: string; data?: { packageId?: string } } };
let x: Entorno;

describeBd('D37: el expediente y los libros no se cruzan con otro cambio a la vez', () => {
  const generar = (fy: string): Promise<Respuesta> => x.c.post(`/fiscal-years/${fy}/books/generate`, { tipos: ['DIARIO'] }).then((r) => r);
  const preparar = (fy: string): Promise<Respuesta> => x.c.post(`/fiscal-years/${fy}/legalization-package`, {}).then((r) => r);
  const presentar = (id: string): Promise<Respuesta> => x.c.patch(`/legalization-packages/${id}`, { status: 'FILED', filedAt: '2025-03-01', registryEntryNumber: 'PRUEBA-1' }).then((r) => r);
  const diario = (fy: string) => prisma.legalBook.findFirstOrThrow({ where: { fiscalYearId: fy, type: 'DIARIO' } });
  const paquetes = async (fy: string) => (await prisma.legalizationPackage.findMany({ where: { fiscalYearId: fy }, orderBy: { createdAt: 'asc' } })).map((p) => p.status);
  const filas = async (accion: string) => (await x.rastro(accion)).length;

  /** Ejercicio cerrado con su Diario generado. */
  async function conDiario(anio: number): Promise<string> {
    const fy = (await prisma.fiscalYear.create({ data: { companyId: x.E, label: String(anio), fechaInicio: `${anio}-01-01`, fechaFin: `${anio}-12-31`, estado: 'CLOSED', closingDate: `${anio}-12-31` } })).id;
    expect((await generar(fy)).status).toBe(201);
    return fy;
  }
  async function conExpediente(anio: number) {
    const fy = await conDiario(anio);
    const r = await preparar(fy);
    expect(r.status).toBe(201);
    return { fy, id: r.body.data!.packageId! };
  }
  /** `otra` ocurre con el primer fichero ya subido y justo antes de que se graben las filas. */
  function alSubir(otra: () => Promise<unknown>): void {
    const subir = almacen.putObject;
    let hecha = false;
    jest.spyOn(almacen, 'putObject').mockImplementation(async (...a) => {
      const ref = await subir(...a);
      if (!hecha) {
        hecha = true;
        await otra();
      }
      return ref;
    });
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

  it('R1: si se regeneran los libros con el ZIP ya montado, el expediente no se crea', async () => {
    const fy = await conDiario(2024);
    const antes = await filas('CREATE_LEGALIZATION_PACKAGE');
    let otra: Respuesta | undefined;
    let ficheros: string[] = [];
    alSubir(async () => {
      otra = await generar(fy);
      ficheros = await x.ficheros();
    });
    const r = await preparar(fy);
    expect(otra?.status).toBe(201);
    expect(r.status).toBe(409);
    expect(r.body.message).toBe('Los libros han cambiado mientras se preparaba el expediente: vuelve a prepararlo.');
    expect((await diario(fy)).status).toBe('GENERATED');
    expect(await paquetes(fy)).toEqual([]);
    expect(await filas('CREATE_LEGALIZATION_PACKAGE')).toBe(antes);
    // Solo se ha borrado el ZIP que no vale.
    const quedan = await x.ficheros();
    expect(ficheros.filter((f) => !quedan.includes(f)).map((f) => /expediente-legalizacion-.*\.zip$/.test(f))).toEqual([true]);
    expect((await preparar(fy)).status).toBe(201);
  }, 60_000);

  it('R1: si se regeneran y se prepara otro mientras se presenta el primero, el primero no queda presentado', async () => {
    const { fy, id } = await conExpediente(2023);
    const abrir = prisma.$transaction.bind(prisma) as (...a: unknown[]) => Promise<unknown>;
    const otras: number[] = [];
    // Con las comprobaciones de la presentación ya hechas y antes de su transacción.
    jest.spyOn(prisma, '$transaction').mockImplementationOnce((async (...a: unknown[]) => {
      otras.push((await generar(fy)).status, (await preparar(fy)).status);
      return abrir(...a);
    }) as never);
    const r = await presentar(id);
    expect(otras).toEqual([201, 201]);
    expect(await paquetes(fy)).toEqual(['CREATED', 'CREATED']);
    expect((await diario(fy)).status).toBe('PACKAGE_READY');
    expect(r.status).toBe(409);
    expect(r.body.message).toBe('El ZIP de este expediente ya no corresponde a los libros actuales: prepara uno nuevo.');
  }, 60_000);

  it('R2: si se presenta el primer expediente mientras se prepara el segundo, los libros siguen presentados', async () => {
    const { fy, id } = await conExpediente(2022);
    const antes = await filas('CREATE_LEGALIZATION_PACKAGE');
    let presentado: Respuesta | undefined;
    alSubir(async () => {
      presentado = await presentar(id);
    });
    const r = await preparar(fy);
    expect(presentado?.status).toBe(200);
    expect((await diario(fy)).status).toBe('FILED');
    expect(await paquetes(fy)).toEqual(['FILED']);
    expect(r.status).toBe(409);
    expect(await filas('CREATE_LEGALIZATION_PACKAGE')).toBe(antes);
  }, 60_000);
});
