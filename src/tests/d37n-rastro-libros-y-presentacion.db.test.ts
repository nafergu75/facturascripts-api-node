/**
 * D37 (ACE-4): generar los libros a la vez que alguien anota la presentación de su expediente, o dos
 * primeras generaciones a la vez. La comprobación de «ya presentado» se hacía antes de abrir la
 * transacción: el expediente quedaba presentado y su Diario volvía a «Generado» con otro PDF, y dos
 * primeras generaciones dejaban cada libro repetido. Ahora las dos operaciones bloquean la fila del
 * ejercicio y repiten dentro la comprobación.
 *
 * Por la ruta real. Necesita MySQL. Datos inventados.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, jest } from '@jest/globals';
import { prisma } from '../config/database';
import * as auditoria from '../services/auditoria.service';
import * as almacen from '../utils/storage';
import { leerArtefacto } from '../services/registroMercantil.helpers';
import { BD_DE_PRUEBAS, dobleClicConLaPrimeraCaida, prepararEntorno, type Entorno } from './d37k-ayuda';
import { aLaVez } from './d37n-ayuda';

const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

type Respuesta = { status: number; body: { message?: string } };
let x: Entorno;

describeBd('D37: generar los libros respeta el expediente presentado a la vez', () => {
  const generar = (fy: string): Promise<Respuesta> => x.c.post(`/fiscal-years/${fy}/books/generate`, { tipos: ['DIARIO', 'ACTAS'] }).then((r) => r);
  const presentar = (id: string): Promise<Respuesta> => x.c.patch(`/legalization-packages/${id}`, { status: 'FILED', filedAt: '2025-03-01', registryEntryNumber: 'PRUEBA-1' }).then((r) => r);
  const crearEjercicio = async (anio: number) =>
    (await prisma.fiscalYear.create({ data: { companyId: x.E, label: String(anio), fechaInicio: `${anio}-01-01`, fechaFin: `${anio}-12-31`, estado: 'CLOSED', closingDate: `${anio}-12-31` } })).id;
  /** Ejercicio con sus libros generados y el expediente preparado, por la ruta real. */
  async function conExpediente(anio: number) {
    const fy = await crearEjercicio(anio);
    expect((await generar(fy)).status).toBe(201);
    const r = await x.c.post(`/fiscal-years/${fy}/legalization-package`, {});
    expect(r.status).toBe(201);
    return { fy, id: r.body.data.packageId as string };
  }
  const diario = (fy: string) => prisma.legalBook.findFirstOrThrow({ where: { fiscalYearId: fy, type: 'DIARIO' } });
  const estado = async (id: string) => (await prisma.legalizationPackage.findUniqueOrThrow({ where: { id } })).status;
  const filas = async (accion: string, id: string) => (await x.rastro(accion)).filter((f) => f.resourceId === id).length;

  beforeAll(async () => {
    x = await prepararEntorno();
  }, 120_000);
  afterEach(() => {
    jest.restoreAllMocks();
  });
  afterAll(async () => {
    await x?.limpiar();
  }, 120_000);

  it('si se presenta mientras se regeneran, los libros no cambian: 409, sin rastro ni PDF suelto', async () => {
    const { fy, id } = await conExpediente(2024);
    const [antes, ficheros] = [await diario(fy), await x.ficheros()];
    const subir = almacen.putObject;
    let presentado: Respuesta | undefined;
    jest.spyOn(almacen, 'putObject').mockImplementation(async (...a) => {
      const ref = await subir(...a);
      // Con el PDF nuevo ya subido y las filas aún sin grabar, otra persona anota la presentación.
      presentado ??= await presentar(id);
      return ref;
    });
    const r = await generar(fy);
    expect(presentado?.status).toBe(200);
    expect(await diario(fy)).toMatchObject({ status: 'FILED', filePath: antes.filePath, hash: antes.hash });
    expect(r.status).toBe(409);
    expect(r.body.message).toBe('Los libros de este ejercicio ya se han presentado a legalizar: no se pueden regenerar.');
    expect(await estado(id)).toBe('FILED');
    expect(await x.ficheros()).toEqual(ficheros);
    expect(await filas('GENERATE_BOOKS', fy)).toBe(1);
  }, 60_000);

  it('si se regeneran mientras se anota la presentación, no queda presentado un ZIP que ya no vale', async () => {
    const { fy, id } = await conExpediente(2023);
    const grabar = auditoria.registrarAuditoriaEnTransaccion;
    let avisar = () => {};
    const dentro = new Promise<void>((r) => (avisar = r));
    jest.spyOn(auditoria, 'registrarAuditoriaEnTransaccion').mockImplementation(async (tx, linea) => {
      if (linea.action === 'GENERATE_BOOKS') {
        // Los libros ya están cambiados, sin confirmar: la presentación llega ahora y tiene que esperar.
        avisar();
        await new Promise((r) => setTimeout(r, 1_500));
      }
      await grabar(tx, linea);
    });
    const [generados, r] = await Promise.all([generar(fy), dentro.then(() => presentar(id))]);
    expect(generados.status).toBe(201);
    expect([await estado(id), (await diario(fy)).status]).toEqual(['CREATED', 'GENERATED']);
    expect(r.status).toBe(409);
    expect(r.body.message).toBe('El ZIP de este expediente ya no corresponde a los libros actuales: prepara uno nuevo.');
    expect(await filas('FILE_LEGALIZATION_PACKAGE', id)).toBe(0);
  }, 60_000);

  it('dos primeras generaciones a la vez salen las dos y dejan un solo libro de cada', async () => {
    const fy = await crearEjercicio(2022);
    const rs = await aLaVez(() => generar(fy), () => generar(fy));
    expect(rs.map((r) => r.status)).toEqual([201, 201]);
    expect((await prisma.legalBook.findMany({ where: { fiscalYearId: fy }, orderBy: { type: 'asc' } })).map((l) => l.type)).toEqual(['ACTAS', 'DIARIO']);
    expect(await filas('GENERATE_BOOKS', fy)).toBe(2);
  }, 60_000);

  it('dos en el mismo milisegundo y la primera se deshace: el libro y el expediente conservan su fichero', async () => {
    const fy = await crearEjercicio(2021);
    const ahora = Date.now();
    jest.spyOn(Date, 'now').mockReturnValue(ahora);
    const libros = await dobleClicConLaPrimeraCaida(() => generar(fy));
    expect(libros.map((r) => r.status)).toEqual([500, 201]);
    expect((await leerArtefacto((await diario(fy)).filePath)).subarray(0, 5).toString('latin1')).toBe('%PDF-');
    const zips = await dobleClicConLaPrimeraCaida(() => x.c.post(`/fiscal-years/${fy}/legalization-package`, {}).then((r) => r));
    expect(zips.map((r) => r.status)).toEqual([500, 201]);
    const { zipPath } = await prisma.legalizationPackage.findFirstOrThrow({ where: { fiscalYearId: fy } });
    expect((await leerArtefacto(zipPath)).subarray(0, 2).toString('latin1')).toBe('PK');
  }, 60_000);
});
