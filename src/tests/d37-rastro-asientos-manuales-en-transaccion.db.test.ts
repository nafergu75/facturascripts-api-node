/**
 * D37 (asientos manuales): el rastro de crear, cambiar y anular un asiento manual se
 * graba DENTRO de la transacción de la operación. Antes se escribía después y aparte:
 * si esa escritura fallaba, el asiento quedaba creado, cambiado o anulado sin rastro.
 *
 *  A) si el rastro no se puede grabar, la operación se deshace entera;
 *  B) en el caso normal queda UNA sola fila por operación, con la acción y el detalle de siempre.
 *
 * Por la ruta HTTP real. Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, jest } from '@jest/globals';
import { prisma } from '../config/database';
import * as auditoria from '../services/auditoria.service';
import { cambiarEstadoPeriodo } from '../services/periodos.service';
import { BD_DE_PRUEBAS, empresaDePrueba, type EmpresaDePrueba, type Respuesta } from './b9-ayuda-ventas';

const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

let e: EmpresaDePrueba;
let userId: string;

const BASE = '/accounting/journal-entries';
const L = (cuenta: string, debe: number, haber: number) => ({ cuenta, debe, haber });
const cuerpo = (fecha: string, lineas: unknown[], descripcion = 'Ajuste de prueba') => ({ fecha, descripcion, lineas });
const ALTA = cuerpo('2026-07-10', [L('629', 50, 0), L('572', 0, 50)]);
const CAMBIO = cuerpo('2026-07-11', [L('621', 80, 0), L('572', 0, 80)], 'Alquiler de julio');

const crear = (c: object = ALTA): Promise<Respuesta> => e.pide('post', BASE, c);
const editar = (id: string): Promise<Respuesta> => e.pide('put', `${BASE}/${id}`, CAMBIO);
const anular = (id: string, extra: object = {}): Promise<Respuesta> => e.pide('post', `${BASE}/${id}/anular`, { motivo: 'Duplicado', ...extra });

async function creado(c: object = ALTA): Promise<string> {
  const r = await crear(c);
  expect(r.status).toBe(201);
  return r.body.journalEntryId;
}
async function contabilizado(c: object = ALTA): Promise<string> {
  const id = await creado(c);
  expect((await e.pide('post', `${BASE}/${id}/approve`, {})).status).toBe(200);
  return id;
}

const ACCIONES = ['CREAR_ASIENTO_MANUAL', 'EDITAR_ASIENTO_MANUAL', 'ANULAR_ASIENTO_MANUAL'];
/** Todo lo que una operación deshecha no puede mover: asientos, sus líneas y el rastro. */
async function foto() {
  const [asientos, rastro] = await Promise.all([
    prisma.journalEntry.findMany({
      where: { companyId: e.id },
      select: { id: true, estado: true, invoiceType: true, fecha: true, descripcion: true, lineas: { select: { accountCode: true, debe: true, haber: true }, orderBy: { accountCode: 'asc' } } },
      orderBy: { id: 'asc' },
    }),
    prisma.auditLog.count({ where: { companyId: e.id, action: { in: ACCIONES } } }),
  ]);
  // Por JSON: los importes llegan como objetos y así se comparan por su valor.
  return JSON.parse(JSON.stringify({ asientos, rastro }));
}
const filas = (action: string, resourceId: string) => prisma.auditLog.findMany({ where: { companyId: e.id, action, resourceId } });

describeBd('D37: el rastro de los asientos manuales va en la transacción de la operación', () => {
  beforeAll(async () => {
    e = await empresaDePrueba('d37-man', { planContable: true });
    userId = (await prisma.membership.findFirstOrThrow({ where: { companyId: e.id }, select: { userId: true } })).userId;
  }, 120_000);

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    await e.limpiar();
  }, 120_000);

  describe('A) si el rastro no se puede grabar, la operación se deshace', () => {
    const rastroRoto = () => jest.spyOn(auditoria, 'registrarAuditoriaEnTransaccion').mockRejectedValue(new Error('corte al grabar el rastro'));

    async function seDeshace(preparar: () => Promise<string | null>, operacion: (id: string) => Promise<Respuesta>): Promise<void> {
      const id = await preparar();
      const antes = await foto();
      const espia = rastroRoto();
      const r = await operacion(id ?? '');
      expect(espia).toHaveBeenCalled();
      expect(r.status).toBeGreaterThanOrEqual(500);
      espia.mockRestore();
      expect(await foto()).toEqual(antes);
    }

    it('crear: no queda el asiento', () => seDeshace(async () => null, () => crear()));
    it('cambiar un borrador: fecha, concepto y líneas siguen como estaban', () => seDeshace(creado, editar));
    it('anular un borrador: sigue en borrador', () => seDeshace(creado, anular));
    it('anular uno contabilizado con el mes abierto: sigue contabilizado', () => seDeshace(contabilizado, anular));
  });

  describe('B) en el caso normal, una sola fila con la acción y el detalle de siempre', () => {
    it('crear', async () => {
      const r = await crear();
      expect(r.status).toBe(201);
      const f = await filas('CREAR_ASIENTO_MANUAL', r.body.journalEntryId);
      expect(f).toHaveLength(1);
      expect(f[0]).toMatchObject({
        userId,
        resourceType: 'JournalEntry',
        meta: { numeroAsiento: r.body.numeroAsiento, fecha: '2026-07-10', descripcion: 'Ajuste de prueba', lineas: [{ cuenta: '629', debe: 50, haber: 0 }, { cuenta: '572', debe: 0, haber: 50 }] },
      });
    });

    it('cambiar un borrador', async () => {
      const id = await creado();
      expect((await editar(id)).status).toBe(200);
      const f = await filas('EDITAR_ASIENTO_MANUAL', id);
      expect(f).toHaveLength(1);
      expect(f[0]).toMatchObject({
        userId,
        resourceType: 'JournalEntry',
        meta: {
          antes: { fecha: '2026-07-10', descripcion: 'Ajuste de prueba' },
          despues: { fecha: '2026-07-11', descripcion: 'Alquiler de julio', lineas: [{ cuenta: '621', debe: 80, haber: 0 }, { cuenta: '572', debe: 0, haber: 80 }] },
        },
      });
      expect((f[0].meta as { antes: { lineas: unknown[] } }).antes.lineas).toHaveLength(2);
    });

    it('anular un borrador y uno contabilizado con el mes abierto', async () => {
      const borrador = await creado();
      expect((await anular(borrador)).status).toBe(200);
      const fb = await filas('ANULAR_ASIENTO_MANUAL', borrador);
      expect(fb).toHaveLength(1);
      expect(fb[0]).toMatchObject({ userId, resourceType: 'JournalEntry', meta: { estadoAnterior: 'DRAFT', motivo: 'Duplicado', contraasiento: null } });

      const firme = await contabilizado();
      expect((await anular(firme)).status).toBe(200);
      const ff = await filas('ANULAR_ASIENTO_MANUAL', firme);
      expect(ff).toHaveLength(1);
      expect(ff[0]).toMatchObject({ userId, meta: { estadoAnterior: 'POSTED', motivo: 'Duplicado', contraasiento: null } });
    });

    it('anular uno contabilizado con el mes bloqueado: la fila lleva el contraasiento', async () => {
      const id = await contabilizado(cuerpo('2026-05-10', [L('629', 30, 0), L('572', 0, 30)]));
      await cambiarEstadoPeriodo(e.id, 2026, 5, 'bloqueado');
      const r = await anular(id, { fecha: '2026-08-01' });
      expect(r.status).toBe(200);
      expect(r.body.contraasiento).toMatchObject({ id: expect.any(String) });
      const f = await filas('ANULAR_ASIENTO_MANUAL', id);
      expect(f).toHaveLength(1);
      expect(f[0]).toMatchObject({ userId, meta: { estadoAnterior: 'POSTED', contraasiento: { id: r.body.contraasiento.id, numero: r.body.contraasiento.numero } } });
      expect(await prisma.auditLog.count({ where: { companyId: e.id, action: 'REVERTIR_ASIENTO', resourceId: id } })).toBe(1);
    });
  });
});
