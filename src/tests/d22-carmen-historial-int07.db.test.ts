/**
 * D22: el saldo contable de un cliente (INT-07 de Carmen) guarda sus movimientos, y uno puede ser
 * de un asiento de nómina. Si quien lo preguntó pierde el permiso de Nóminas, al volver a abrir
 * la conversación esa respuesta sale oculta, como ya pasa con INT-18 e INT-23. Necesita MySQL.
 * Datos inventados.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { randomBytes } from 'crypto';
import { prisma } from '../config/database';
import { construirContexto } from '../services/carmen/contexto';
import { saldoContableTercero } from '../services/carmen/intenciones/contabilidad';
import { crearSesion, guardarTurno, mensajesDeSesion, TEXTO_OCULTO } from '../services/carmen/sesiones';
import { olvidarIndices } from '../services/carmen/terceros';
import type { CuerpoRespuesta } from '../services/carmen/tipos';
import type { AuthUser } from '../types/express';

function hostDeLaBd(): string {
  try {
    return new URL(process.env.DATABASE_URL ?? '').hostname;
  } catch {
    return '';
  }
}
const BD_DE_PRUEBAS = process.env.CI === 'true' || ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(hostDeLaBd());
const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

const SUFIJO = `${Date.now()}${randomBytes(3).toString('hex')}`;
const E = `d22-int07-${SUFIJO}`;
const HOY = '2026-10-07';
/** La misma persona, con los permisos que tenga en ese momento. */
const con = (...permisos: string[]) => {
  const user: AuthUser = { userId: `u-${SUFIJO}`, roles: ['x'], companies: [E], rolesPorEmpresa: { [E]: ['x'] }, permisosPorEmpresa: { [E]: permisos } };
  return construirContexto(user, E, HOY);
};
const CONTABLE = con('contabilidad:read', 'nominas:read');
const LECTOR = con('contabilidad:read');
let clienteId: string;

/** Pregunta el saldo, guarda la respuesta como lo hace Carmen y devuelve la conversación. */
async function preguntar(ctx: ReturnType<typeof con>): Promise<string> {
  const r = await saldoContableTercero(ctx, { terceroId: clienteId, rol: 'cliente' });
  if (r.sinPermiso) throw new Error('sin permiso');
  const sesion = await crearSesion(ctx, 'Saldo del cliente');
  await guardarTurno(ctx, sesion.id, '¿Qué saldo tiene?', { ...r, origen: 'datos', intencion: 'INT-07' } as CuerpoRespuesta, null);
  return sesion.id;
}
const respuestaDe = async (ctx: ReturnType<typeof con>, sesion: string) => (await mensajesDeSesion(ctx, sesion)).mensajes.find((m) => m.role === 'assistant')!;

describeBd('D22: el historial de INT-07 al perder el permiso de Nóminas', () => {
  beforeAll(async () => {
    await prisma.company.create({ data: { id: E, name: `D22 INT-07 ${SUFIJO}`, fsBaseUrl: '', fsApiKeyEnc: '' } });
    clienteId = (await prisma.customer.create({ data: { companyId: E, nombreFiscal: 'Cliente Inventado SL', nifCif: 'B63000004', subcuenta430: '4300001' } })).id;
    // Al trabajador se le descuenta de la nómina lo que debía el cliente.
    const lineas = [['6400000', 1873.45, 0], ['4650001', 0, 1573.45], ['4300001', 0, 300]] as const;
    await prisma.journalEntry.create({
      data: {
        companyId: E,
        fecha: new Date('2026-03-31T00:00:00.000Z'),
        numeroAsiento: 'NOM-1',
        descripcion: 'Nómina 03/2026 - Fulano de Tal',
        origen: 'NOMINA',
        invoiceType: 'NOMINA',
        estado: 'POSTED',
        lineas: { create: lineas.map(([accountCode, debe, haber]) => ({ accountCode, debe, haber, accountName: accountCode, companyId: E })) },
      },
    });
    olvidarIndices();
  });

  afterAll(async () => {
    await prisma.chatMessage.deleteMany({ where: { companyId: E } });
    await prisma.chatSession.deleteMany({ where: { companyId: E } });
    await prisma.journalEntry.deleteMany({ where: { companyId: E } });
    await prisma.customer.deleteMany({ where: { companyId: E } });
    await prisma.company.deleteMany({ where: { id: E } });
  });

  it('la respuesta con el asiento de la nómina se oculta sin el permiso y se ve con él', async () => {
    const sesion = await preguntar(CONTABLE);
    const vista = await respuestaDe(CONTABLE, sesion);
    expect(vista.oculto).toBe(false);
    expect(JSON.stringify(vista.datos)).toMatch(/Fulano de Tal/);

    const sin = await respuestaDe(LECTOR, sesion);
    expect(JSON.stringify(sin)).not.toMatch(/Fulano/);
    expect(sin).toMatchObject({ oculto: true, content: TEXTO_OCULTO, datos: null });
  });

  it('la que se dio sin el permiso ya iba agrupada: se sigue viendo', async () => {
    const guardada = await respuestaDe(LECTOR, await preguntar(LECTOR));
    expect(guardada.oculto).toBe(false);
    expect(JSON.stringify(guardada.datos)).toMatch(/300/);
    expect(JSON.stringify(guardada.datos)).not.toMatch(/Fulano/);
  });
});
