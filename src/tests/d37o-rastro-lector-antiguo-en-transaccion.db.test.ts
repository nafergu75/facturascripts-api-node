/**
 * D37 (R5, lector antiguo de ventas, /income-reader): subir un documento desde el móvil o la web,
 * recibirlos por correo, verificarlo, rechazarlo y cambiar la dirección del lector graban su rastro
 * DENTRO de la transacción de la operación. Antes lo escribía el controlador, después y aparte: si esa
 * escritura fallaba, la operación quedaba hecha sin rastro de quién la hizo.
 *
 *  A) si el rastro no se puede grabar: 500, no cambia nada, no queda el fichero y no se lanza la lectura;
 *  B) en el caso normal queda UNA fila, con la acción y el detalle de siempre.
 *
 * Por la ruta HTTP real. Los documentos son XML: se leen sin llamar a ninguna IA. Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, jest } from '@jest/globals';
import { prisma } from '../config/database';
import * as auditoria from '../services/auditoria.service';
import * as almacen from '../utils/storage';
import { BD_DE_PRUEBAS, empresaDePrueba, type EmpresaDePrueba, type Respuesta } from './b9-ayuda-ventas';

const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

const MARCA = `d37o${Date.now()}`;
const LECTOR = `${MARCA}@test.local`;
const XML = Buffer.from('<?xml version="1.0"?><Facturae><Invoice><InvoiceNumber>7</InvoiceNumber><IssueDate>2026-03-10</IssueDate><InvoiceTotal>121.00</InvoiceTotal></Invoice></Facturae>').toString('base64');

let e: EmpresaDePrueba;
let userId = '';

const filas = (action: string) => prisma.auditLog.findMany({ where: { companyId: e.id, action }, orderBy: { timestamp: 'asc' } });
const documentos = () => prisma.incomeReaderDocument.findMany({ where: { companyId: e.id }, orderBy: { uploadedAt: 'asc' } });
const ficheros = async () => (await almacen.listObjects('income-documents/')).map((o) => o.key).filter((k) => k.includes(MARCA)).sort();
/** Todo lo que una operación deshecha no puede mover. */
const foto = async () => ({
  documentos: await documentos(),
  config: await prisma.readerEmailConfig.findMany({ where: { companyId: e.id } }),
  facturas: await prisma.incomeInvoice.count({ where: { companyId: e.id } }),
  rastro: await prisma.auditLog.count({ where: { companyId: e.id } }),
  ficheros: await ficheros(),
});
/** La lectura en segundo plano ha terminado con todos (si no, escribiría sobre una empresa ya borrada). */
async function lecturasTerminadas(): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (!(await documentos()).some((d) => ['UPLOADED', 'PROCESSING'].includes(d.status))) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('la lectura en segundo plano no ha terminado');
}

/** Con el rastro de esa acción roto: 500 y no ha cambiado nada. */
async function seDeshace(accion: string, operacion: () => Promise<Respuesta>): Promise<void> {
  const antes = await foto();
  const dentro = auditoria.registrarAuditoriaEnTransaccion;
  const espias = [
    jest.spyOn(auditoria, 'registrarAuditoriaEnTransaccion').mockImplementation(async (tx, linea) => {
      if (linea.action === accion) throw new Error('corte al grabar el rastro');
      return dentro(tx, linea);
    }),
    // La de fuera de la transacción se traga el fallo: no graba nada y sigue.
    jest.spyOn(auditoria, 'registrarAuditoria').mockResolvedValue(undefined),
  ];
  const r = await operacion();
  espias.forEach((s) => s.mockRestore());
  expect(r.status).toBe(500);
  expect(await foto()).toEqual(antes);
}

describeBd('D37: el rastro del lector antiguo de ventas va en la transacción de la operación', () => {
  beforeAll(async () => {
    e = await empresaDePrueba('d37o-lector');
    userId = (await prisma.membership.findFirstOrThrow({ where: { companyId: e.id }, select: { userId: true } })).userId;
  }, 120_000);
  afterEach(() => {
    jest.restoreAllMocks();
  });
  afterAll(async () => {
    await lecturasTerminadas();
    for (const d of await documentos()) await almacen.deleteObject(d.storagePath);
    await e.limpiar();
  }, 120_000);

  it.each([
    ['mobile-upload', 'SUBIR_DOCUMENTO_LECTOR_MOVIL', 'MOBILE_CAMERA'],
    ['web-upload', 'SUBIR_DOCUMENTO_LECTOR_WEB', 'WEB_UPLOAD'],
  ])('subir un documento (%s)', async (ruta, accion, sourceType) => {
    const subir = () => e.pide('post', `/income-reader/${ruta}`, { nombreArchivo: `${MARCA}-${ruta}.xml`, mimeType: 'application/xml', contenidoBase64: XML });
    await seDeshace(accion, subir);

    const r = await subir();
    expect(r.status).toBe(201);
    expect(r.body.data.document).toMatchObject({ sourceType, status: 'UPLOADED', originalFileName: `${MARCA}-${ruta}.xml` });
    const f = await filas(accion);
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ userId, resourceType: 'INCOME_READER_DOCUMENT', resourceId: r.body.data.document.id });
    expect(f[0].meta).toEqual({ fileName: `${MARCA}-${ruta}.xml`, mimeType: 'application/xml' });
    // Y la lectura se lanza como siempre, con el documento ya guardado.
    await lecturasTerminadas();
    expect((await prisma.incomeReaderDocument.findUniqueOrThrow({ where: { id: r.body.data.document.id } })).status).toBe('READY_FOR_VERIFICATION');
  }, 60_000);

  it('cambiar la dirección del lector', async () => {
    await seDeshace('UPDATE_LECTOR_CONFIG', () => e.pide('post', '/income-reader/config', { readerEmail: 'otra@test.local', isActive: false }));
    const r = await e.pide('post', '/income-reader/config', { readerEmail: LECTOR });
    expect(r.status).toBe(201);
    expect(r.body.data.config).toEqual({ readerEmail: LECTOR, isActive: true });
    const f = await filas('UPDATE_LECTOR_CONFIG');
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ userId, resourceType: 'READER_EMAIL_CONFIG', resourceId: e.id });
    expect(f[0].meta).toEqual({ activo: true, campos: ['readerEmail'] });
    // Con la configuración ya puesta, el cambio tampoco queda sin rastro.
    await seDeshace('UPDATE_LECTOR_CONFIG', () => e.pide('post', '/income-reader/config', { readerEmail: 'otra@test.local', isActive: false }));
  }, 60_000);

  describe('documentos recibidos por correo', () => {
    beforeAll(async () => {
      const datos = { readerEmail: LECTOR, isReaderEmailActive: true };
      await prisma.readerEmailConfig.upsert({ where: { companyId: e.id }, update: datos, create: { companyId: e.id, ...datos } });
    });
    const recibir = (nombres: string[]) =>
      e.pide('post', '/income-reader/email-hook', {
        readerEmail: LECTOR,
        remitente: 'quien-sea@test.local',
        adjuntos: nombres.map((nombre) => ({ buffer: XML, nombre: `${MARCA}-${nombre}.xml`, mimetype: 'application/xml' })),
      });

    it('sin rastro no queda ninguno; con él, todos y una sola fila con sus ids', async () => {
      await seDeshace('PROCESAR_DOCUMENTOS_EMAIL', () => recibir(['a', 'b']));
      const r = await recibir(['a', 'b']);
      expect(r.status).toBe(201);
      expect(r.body.data.cantidad).toBe(2);
      const f = await filas('PROCESAR_DOCUMENTOS_EMAIL');
      expect(f).toHaveLength(1);
      expect(f[0]).toMatchObject({ userId, resourceType: 'INCOME_READER_DOCUMENT', resourceId: null });
      expect(f[0].meta).toEqual({ origen: 'email-hook', cantidad: 2, remitente: 'quien-sea@test.local', documentIds: r.body.data.documents.map((d: { id: string }) => d.id) });
      await lecturasTerminadas();
    }, 60_000);

    it('un adjunto que no se puede guardar no impide que entren los demás', async () => {
      const subir = almacen.putObject;
      jest.spyOn(almacen, 'putObject').mockImplementation(async (clave, ...resto) => {
        if (clave.includes('-malo')) throw new Error('almacén caído');
        return subir(clave, ...resto);
      });
      const r = await recibir(['malo', 'bueno']);
      expect(r.status).toBe(201);
      expect(r.body.data.documents.map((d: { originalFileName: string }) => d.originalFileName)).toEqual([`${MARCA}-bueno.xml`]);
      expect((await filas('PROCESAR_DOCUMENTOS_EMAIL')).at(-1)?.meta).toMatchObject({ cantidad: 1 });
      await lecturasTerminadas();
    }, 60_000);

    it('uno con un dato que no cabe en la base tampoco, y no deja su fichero', async () => {
      const antes = await ficheros();
      const r = await e.pide('post', '/income-reader/email-hook', {
        readerEmail: LECTOR,
        remitente: 'quien-sea@test.local',
        adjuntos: [
          { buffer: XML, nombre: `${MARCA}-largo.xml`, mimetype: 'x'.repeat(300) },
          { buffer: XML, nombre: `${MARCA}-corto.xml`, mimetype: 'application/xml' },
        ],
      });
      expect(r.status).toBe(201);
      expect(r.body.data.documents.map((d: { originalFileName: string }) => d.originalFileName)).toEqual([`${MARCA}-corto.xml`]);
      expect((await filas('PROCESAR_DOCUMENTOS_EMAIL')).at(-1)?.meta).toMatchObject({ cantidad: 1, documentIds: [r.body.data.documents[0].id] });
      const nuevos = (await ficheros()).filter((f) => !antes.includes(f));
      expect(nuevos).toHaveLength(1);
      expect(nuevos[0]).toContain('-corto.xml');
      await lecturasTerminadas();
    }, 60_000);

    // LEC-1: no es que no quepa, es que la base no lo admite.
    it.each([
      ['el nombre lleva un carácter partido', { nombre: `${MARCA}-partido-\ud800.xml`, mimetype: 'application/xml' }],
      ['el tipo lleva un carácter partido', { nombre: `${MARCA}-partido.xml`, mimetype: 'application/xml\ud800' }],
    ])('uno que por su propio contenido no se puede guardar tampoco (%s)', async (_caso, malo) => {
      const antes = await foto();
      const r = await e.pide('post', '/income-reader/email-hook', {
        readerEmail: LECTOR,
        remitente: 'quien-sea@test.local',
        adjuntos: [
          { buffer: XML, ...malo },
          { buffer: XML, nombre: `${MARCA}-normal.xml`, mimetype: 'application/xml' },
        ],
      });
      expect(r.status).toBe(201);
      expect(r.body.data.documents.map((d: { originalFileName: string }) => d.originalFileName)).toEqual([`${MARCA}-normal.xml`]);
      expect((await filas('PROCESAR_DOCUMENTOS_EMAIL')).at(-1)?.meta).toMatchObject({ cantidad: 1, documentIds: [r.body.data.documents[0].id] });
      const despues = await foto();
      expect([despues.documentos.length, despues.ficheros.length, despues.rastro]).toEqual([antes.documentos.length + 1, antes.ficheros.length + 1, antes.rastro + 1]);
      await lecturasTerminadas();
    }, 60_000);

    it('si lo que falla es la base, no queda ninguno', async () => {
      await lecturasTerminadas();
      const antes = await foto();
      const abrir = prisma.$transaction.bind(prisma) as (fn: (tx: unknown) => Promise<unknown>, o?: unknown) => Promise<unknown>;
      let altas = 0;
      const espia = jest.spyOn(prisma, '$transaction').mockImplementation(((fn: (tx: unknown) => Promise<unknown>, o?: unknown) =>
        abrir((tx) => {
          const real = tx as { incomeReaderDocument: { create: (a: unknown) => Promise<unknown> } };
          const create = async (a: unknown) => {
            if (++altas === 2) throw Object.assign(new Error('se ha cortado la conexión'), { code: 'P1017' });
            return real.incomeReaderDocument.create(a);
          };
          return fn(new Proxy(real, { get: (t, k) => (k === 'incomeReaderDocument' ? { create } : Reflect.get(t, k)) }));
        }, o)) as never);
      const r = await recibir(['uno', 'dos']);
      espia.mockRestore();
      expect(altas).toBe(2);
      expect(r.status).toBeGreaterThanOrEqual(500);
      expect(await foto()).toEqual(antes);
    }, 60_000);
  });

  const documento = (numero: string) =>
    prisma.incomeReaderDocument.create({
      data: {
        companyId: e.id,
        sourceType: 'WEB_UPLOAD',
        originalFileName: 'antigua.pdf',
        mimeType: 'application/pdf',
        fileSize: 10,
        storagePath: `storage/income-documents/${MARCA}-no-existe.pdf`,
        status: 'READY_FOR_VERIFICATION',
        parsedData: { numero, fecha: '2026-03-10', nifReceptor: 'B20000006', nombreReceptor: 'Cliente de Mentira SL', lineas: [{ descripcion: 'Servicio', cantidad: 1, precioUnitario: 100, tipoIva: 21 }] },
      },
    });

  it('verificar: sin su rastro no queda ni la factura; con él, la factura, el documento verificado y una fila', async () => {
    const { id } = await documento('V-2026-0011');
    const verificar = () => e.pide('post', `/income-reader/${id}/verify`, {});
    await seDeshace('VERIFICAR_DOCUMENTO_LECTOR', verificar);

    const r = await verificar();
    expect(r.status).toBe(201);
    const doc = await prisma.incomeReaderDocument.findUniqueOrThrow({ where: { id } });
    expect(doc).toMatchObject({ status: 'VERIFIED', linkedInvoiceId: expect.any(String) });
    expect(r.body.data).toMatchObject({ id, status: 'VERIFIED', linkedInvoiceId: doc.linkedInvoiceId });
    const f = await filas('VERIFICAR_DOCUMENTO_LECTOR');
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ userId, resourceType: 'INCOME_READER_DOCUMENT', resourceId: id });
    expect(f[0].meta).toEqual({ linkedInvoiceId: doc.linkedInvoiceId });
    expect(await filas('CREAR_FACTURA_INGRESO')).toHaveLength(1);
  }, 60_000);

  it('rechazar', async () => {
    const { id } = await documento('V-2026-0012');
    const rechazar = () => e.pide('post', `/income-reader/${id}/reject`, { motivo: 'Repetida' });
    await seDeshace('RECHAZAR_DOCUMENTO_LECTOR', rechazar);
    const r = await rechazar();
    expect(r.status).toBe(200);
    expect(r.body.data.document).toMatchObject({ id, status: 'REJECTED', rejectionReason: 'Repetida' });
    const f = await filas('RECHAZAR_DOCUMENTO_LECTOR');
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ userId, resourceType: 'INCOME_READER_DOCUMENT', resourceId: id });
    expect(f[0].meta).toEqual({ motivo: 'Repetida' });
  }, 60_000);
});
