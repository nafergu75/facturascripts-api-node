/**
 * D37 (ACE-3): la misma operación enviada dos veces a la vez. El estado se comprobaba antes de abrir
 * la transacción y dentro se guardaba solo por id: pasaban las dos y quedaban dos filas de rastro por
 * una sola operación (y, en la diligencia, un PDF suelto). Ahora se guarda solo si sigue como se leyó:
 * la que llega tarde recibe un 409 y no deja ni rastro ni fichero.
 *
 * Subir la diligencia, anotar la presentación o el rechazo del expediente, devolver el año a la app y
 * dar de baja un bien. Por la ruta real. Necesita MySQL. Datos inventados.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, jest } from '@jest/globals';
import { prisma } from '../config/database';
import { BD_DE_PRUEBAS, prepararEntorno, type Entorno } from './d37k-ayuda';
import { aLaVez } from './d37n-ayuda';

const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

let x: Entorno;
const estados = (rs: Array<{ status: number }>) => rs.map((r) => r.status).sort();
const PDF = Buffer.from('%PDF-1.4\n%%EOF\n').toString('base64');

describeBd('D37: la misma operación dos veces a la vez se hace una sola vez', () => {
  /** Ejercicio cerrado con su Diario y un expediente, los dos en el estado pedido. */
  async function expediente(anio: number, estado: string, estadoLibro: string) {
    const fy = await prisma.fiscalYear.create({ data: { companyId: x.E, label: String(anio), fechaInicio: `${anio}-01-01`, fechaFin: `${anio}-12-31`, estado: 'CLOSED', closingDate: `${anio}-12-31` } });
    const libro = await prisma.legalBook.create({ data: { companyId: x.E, fiscalYearId: fy.id, type: 'DIARIO', filePath: 'inventado.pdf', hash: 'x', status: estadoLibro } });
    const paquete = await prisma.legalizationPackage.create({ data: { companyId: x.E, fiscalYearId: fy.id, zipPath: 'inventado.zip', hash: 'x', size: 1, status: estado } });
    return {
      id: paquete.id,
      paquete: () => prisma.legalizationPackage.findUniqueOrThrow({ where: { id: paquete.id } }),
      libro: async () => (await prisma.legalBook.findUniqueOrThrow({ where: { id: libro.id } })).status,
    };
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

  it('diligencia: una se guarda, la otra recibe un 409 y no deja ni su fila ni su PDF', async () => {
    const e = await expediente(2024, 'FILED', 'FILED');
    const antes = await x.ficheros();
    const subir = () => x.c.post(`/legalization-packages/${e.id}/diligence`, { contenidoBase64: PDF });
    const rs = await aLaVez(subir, subir);
    expect(await x.rastro('UPLOAD_DILIGENCE')).toHaveLength(1);
    expect(estados(rs)).toEqual([200, 409]);
    const p = await e.paquete();
    expect([p.status, await e.libro()]).toEqual(['ACCEPTED', 'ACCEPTED']);
    expect((await x.ficheros()).filter((f) => !antes.includes(f)).map((f) => `storage/${f}`)).toEqual([p.diligencePath]);
  }, 60_000);

  it('presentación: vale la primera, con sus datos, y la otra recibe un 409 sin fila', async () => {
    const e = await expediente(2023, 'CREATED', 'PACKAGE_READY');
    const presentar = (n: string) => () => x.c.patch(`/legalization-packages/${e.id}`, { status: 'FILED', filedAt: '2024-03-01', registryEntryNumber: n });
    const rs = await aLaVez(presentar('PRUEBA-1'), presentar('PRUEBA-2'));
    const filas = await x.rastro('FILE_LEGALIZATION_PACKAGE');
    expect(filas).toHaveLength(1);
    expect(estados(rs)).toEqual([200, 409]);
    const p = await e.paquete();
    expect([p.status, await e.libro()]).toEqual(['FILED', 'FILED']);
    expect(rs.find((r) => r.status === 200)!.body.data.registryEntryNumber).toBe(p.registryEntryNumber);
    expect(filas[0].meta).toEqual({ registryEntryNumber: p.registryEntryNumber });
  }, 60_000);

  it('rechazo y diligencia a la vez: solo entra uno, y los libros siguen a su expediente', async () => {
    const e = await expediente(2022, 'FILED', 'FILED');
    const antes = { rechazos: (await x.rastro('FILE_LEGALIZATION_PACKAGE')).length, diligencias: (await x.rastro('UPLOAD_DILIGENCE')).length, ficheros: (await x.ficheros()).length };
    const rs = await aLaVez(
      () => x.c.patch(`/legalization-packages/${e.id}`, { status: 'REJECTED' }),
      () => x.c.post(`/legalization-packages/${e.id}/diligence`, { contenidoBase64: PDF }),
    );
    expect(estados(rs)).toEqual([200, 409]);
    const aceptado = (await e.paquete()).status === 'ACCEPTED';
    expect(await e.libro()).toBe(aceptado ? 'ACCEPTED' : 'GENERATED');
    expect(await x.rastro('FILE_LEGALIZATION_PACKAGE')).toHaveLength(antes.rechazos + (aceptado ? 0 : 1));
    expect(await x.rastro('UPLOAD_DILIGENCE')).toHaveLength(antes.diligencias + (aceptado ? 1 : 0));
    expect(await x.ficheros()).toHaveLength(antes.ficheros + (aceptado ? 1 : 0));
  }, 60_000);

  it('devolver el año a la app: una sola fila y la otra recibe el 409 de siempre', async () => {
    const fy = await prisma.fiscalYear.create({ data: { companyId: x.E, label: '2026', fechaInicio: '2026-01-01', fechaFin: '2026-12-31', llevanza: 'EXTERNA' } });
    const volver = () => x.c.post(`/companies/${x.E}/arranque/2027/ejercicios/llevanza`, {});
    const rs = await aLaVez(volver, volver);
    expect(await x.rastro('ARRANQUE_LLEVANZA')).toHaveLength(1);
    expect(estados(rs)).toEqual([200, 409]);
    expect(rs.find((r) => r.status === 409)!.body.message).toBe('2026 ya se lleva en la app.');
    expect((await prisma.fiscalYear.findUniqueOrThrow({ where: { id: fy.id } })).llevanza).toBe('APP');
  }, 60_000);

  describe('baja de un bien', () => {
    const bien = () =>
      prisma.activoFijo.create({
        data: { companyId: x.E, descripcion: 'Torno de mentira', subcuentaBien: '2130001', subcuentaAmortAcum: '2813001', subcuentaDotacion: '6810001', fechaAlta: '2026-01-01', fechaInicioAmortizacion: '2026-01-01', coste: 100, coeficiente: 10 },
      });
    const baja = (id: string, fechaBaja: string) => () => x.c.post(`/companies/${x.E}/inmovilizado/${id}/baja`, { fechaBaja });
    const filas = async (id: string) => (await x.rastro('INMOVILIZADO_BAJA')).filter((f) => f.resourceId === id);

    it('dos a la vez con fechas distintas: vale una, con su fila; la otra recibe un 409', async () => {
      const { id } = await bien();
      const rs = await aLaVez(baja(id, '2026-03-10'), baja(id, '2026-04-10'));
      const rastro = await filas(id);
      expect(rastro).toHaveLength(1);
      expect(estados(rs)).toEqual([200, 409]);
      const a = await prisma.activoFijo.findUniqueOrThrow({ where: { id } });
      expect(a.activo).toBe(false);
      expect(rastro[0].meta).toEqual({ fecha: a.fechaBaja });
      expect(rs.find((r) => r.status === 200)!.body.data).toMatchObject({ id, activo: false, fechaBaja: a.fechaBaja });
    }, 60_000);

    it('repetirla con la misma fecha no cambia nada ni deja otra fila; corregir la fecha sí se puede, con la suya', async () => {
      const { id } = await bien();
      expect((await baja(id, '2026-03-10')()).status).toBe(200);
      const r = await baja(id, '2026-03-10')();
      expect([r.status, r.body.data.fechaBaja, r.body.data.activo]).toEqual([200, '2026-03-10', false]);
      expect(await filas(id)).toHaveLength(1);
      expect((await baja(id, '2026-04-10')()).status).toBe(200);
      expect((await filas(id)).map((f) => f.meta)).toEqual([{ fecha: '2026-03-10' }, { fecha: '2026-04-10' }]);
    }, 60_000);
  });
});
