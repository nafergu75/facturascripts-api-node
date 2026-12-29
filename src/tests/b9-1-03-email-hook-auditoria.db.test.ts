/**
 * B9-1-03: POST /income-reader/email-hook lo ejecuta un usuario con sesión y ventas:write,
 * pero la auditoría se firmaba como 'system-email-hook' y sin los documentos creados:
 * no quedaba rastro de quién los había subido (el remitente es texto libre del cuerpo).
 *
 * Por el camino real: la app entera con el token del usuario. Necesita MySQL.
 * El caso con adjuntos los manda en XML: la lectura en segundo plano no llama a ninguna IA.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from '@jest/globals';
import { prisma } from '../config/database';
import { deleteObject } from '../utils/storage';
import { BD_DE_PRUEBAS, empresaDePrueba, type EmpresaDePrueba } from './b9-ayuda-ventas';

const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

const LECTOR = 'lector-b9-1-03@test.local';
let e: EmpresaDePrueba;
let usuarioId = '';

const ultimaAuditoria = () => prisma.auditLog.findFirst({ where: { companyId: e.id, action: 'PROCESAR_DOCUMENTOS_EMAIL' }, orderBy: { timestamp: 'desc' } });

describeBd('B9-1-03: auditoría del email-hook del lector', () => {
  beforeAll(async () => {
    e = await empresaDePrueba('b9-1-03');
    await prisma.readerEmailConfig.create({ data: { companyId: e.id, readerEmail: LECTOR } });
    usuarioId = (await prisma.membership.findFirstOrThrow({ where: { companyId: e.id } })).userId;
  }, 120_000);

  afterEach(async () => {
    await prisma.auditLog.deleteMany({ where: { companyId: e.id, action: 'PROCESAR_DOCUMENTOS_EMAIL' } });
  });

  afterAll(async () => {
    await e.limpiar();
  }, 120_000);

  it('la auditoría la firma el usuario que hace la petición, no «system-email-hook»', async () => {
    const r = await e.pide('post', '/income-reader/email-hook', { readerEmail: LECTOR, remitente: 'quien-sea@test.local', adjuntos: [] });
    expect(r.status).toBe(201);

    const a = await ultimaAuditoria();
    expect(a).not.toBeNull();
    expect(a?.userId).toBe(usuarioId);
    expect(a?.meta).toMatchObject({ origen: 'email-hook', cantidad: 0, remitente: 'quien-sea@test.local' });
  });

  it('y deja anotados los documentos que ha creado', async () => {
    const r = await e.pide('post', '/income-reader/email-hook', {
      readerEmail: LECTOR,
      remitente: 'quien-sea@test.local',
      adjuntos: ['a', 'b'].map((n) => ({ buffer: Buffer.from('<Facturae><InvoiceNumber>1</InvoiceNumber></Facturae>').toString('base64'), nombre: `b9-1-03-${n}.xml`, mimetype: 'application/xml' })),
    });
    expect(r.status).toBe(201);
    expect(r.body.data.cantidad).toBe(2);

    const a = await ultimaAuditoria();
    expect(a?.userId).toBe(usuarioId);
    const ids = r.body.data.documents.map((d: { id: string }) => d.id);
    expect(a?.meta).toMatchObject({ cantidad: 2, documentIds: ids });

    // Que la lectura termine antes de borrar la empresa, y sin dejar los ficheros.
    const guardados = () => prisma.incomeReaderDocument.findMany({ where: { id: { in: ids } } });
    for (let i = 0; i < 100 && (await guardados()).some((d) => ['UPLOADED', 'PROCESSING'].includes(d.status)); i++) await new Promise((ok) => setTimeout(ok, 50));
    const docs = await guardados();
    expect(docs).toHaveLength(2);
    for (const d of docs) await deleteObject(d.storagePath);
  });
});
