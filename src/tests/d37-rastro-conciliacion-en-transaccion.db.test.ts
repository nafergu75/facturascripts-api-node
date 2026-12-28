/**
 * D37 (conciliación bancaria): el rastro de conciliar un movimiento contra una cuenta o con
 * un asiento ya apuntado, y el de deshacer cualquiera de las dos, se graba DENTRO de la
 * transacción de la operación. Si el rastro no se puede grabar, el movimiento se queda como
 * estaba (y no queda asiento nuevo); si se hace, deja exactamente una fila con la acción y
 * el detalle de siempre.
 *
 * Antes las cuatro lo apuntaban después de confirmar la operación, y un fallo al escribirlo
 * se callaba. Conciliar con una factura ya iba dentro (B9-5-02) y no se toca aquí.
 *
 * App REAL (token con su sesión, empresa de la ruta y authorize). Necesita MySQL. Los casos
 * van en orden: cada uno parte de lo que dejó el anterior.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, jest } from '@jest/globals';
import { prisma } from '../config/database';
import { crearAsientoConApuntes } from '../services/asientos.service';
import * as auditoria from '../services/auditoria.service';
import { BD_DE_PRUEBAS, empresaDePrueba, type EmpresaDePrueba } from './b9-ayuda-ventas';

const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

// IBAN de ejemplo de los manuales (no es la cuenta de nadie).
const IBAN = 'ES9121000418450200051332';

let e: EmpresaDePrueba;
let idUsuario = '';
let bancoId = '';
let subBanco = '';

function rastroCaido() {
  return jest.spyOn(auditoria, 'registrarAuditoriaEnTransaccion').mockRejectedValue(new Error('rastro caído') as never);
}
const rastro = (accion: string, movId: string) =>
  prisma.auditLog.findMany({ where: { companyId: e.id, action: accion, resourceType: 'BankMovement', resourceId: movId }, orderBy: { timestamp: 'asc' } });
const movimiento = async (fecha: string, importe: number, concepto: string) =>
  (await prisma.bankMovement.create({ data: { companyId: e.id, cuentaBancariaId: bancoId, fecha, importe, concepto, origen: 'csv' } })).id;
const mov = (id: string) => prisma.bankMovement.findUniqueOrThrow({ where: { id }, select: { conciliado: true, referencia: true } });
const asientosDe = (movId: string) => prisma.journalEntry.findMany({ where: { companyId: e.id, invoiceId: movId }, select: { estado: true, numeroAsiento: true } });
const conciliar = (movId: string, tipoOrigen: string, origenId: string) => e.pide('post', `/treasury/movements/${movId}/reconcile`, { tipoOrigen, origenId });
const deshacer = (movId: string) => e.pide('post', `/treasury/movements/${movId}/unreconcile`, {});

describeBd('D37: el rastro de la conciliación bancaria va dentro de la transacción de la operación', () => {
  let comision = '';
  let traspaso = '';
  let asientoId = '';

  beforeAll(async () => {
    e = await empresaDePrueba('d37-conc', { planContable: true });
    idUsuario = (await prisma.membership.findFirstOrThrow({ where: { companyId: e.id }, select: { userId: true } })).userId;
    const alta = await e.pide('post', '/treasury/bank-accounts', { iban: IBAN, bancoNombre: 'Banco Inventado' });
    expect(alta.status).toBe(201);
    bancoId = String(alta.body.data.id);
    subBanco = String(alta.body.data.subcuentaCodigo);
    comision = await movimiento('2026-03-10', -18.15, 'COMISION MANTENIMIENTO');
    traspaso = await movimiento('2026-03-12', -250, 'TRASPASO');
    // El traspaso ya está apuntado a mano: mueve la 572 del banco por el mismo importe.
    const r = await crearAsientoConApuntes(e.id, {
      fecha: '2026-03-12',
      concepto: 'Traspaso ya apuntado',
      origen: 'AJUSTE_MANUAL',
      apuntes: [
        { subcuenta: '555', debe: 250, haber: 0, concepto: 'Contrapartida' },
        { subcuenta: subBanco, debe: 0, haber: 250, concepto: 'Banco' },
      ],
    });
    asientoId = String(r.asiento.idasiento);
  }, 120_000);

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    await e.limpiar();
  }, 120_000);

  describe('contra una cuenta', () => {
    it('si el rastro no se puede grabar, el movimiento no se concilia ni queda asiento', async () => {
      const espia = rastroCaido();
      const r = await conciliar(comision, 'cuenta', '626');
      expect(espia).toHaveBeenCalled();
      expect(r.status).toBeGreaterThanOrEqual(500);
      expect(await mov(comision)).toEqual({ conciliado: false, referencia: null });
      expect(await asientosDe(comision)).toHaveLength(0);
      expect(await rastro('CONCILIAR_CON_CUENTA', comision)).toHaveLength(0);
    }, 60_000);

    it('con el rastro en pie se concilia y deja una sola fila', async () => {
      const r = await conciliar(comision, 'cuenta', '626');
      expect(r.status).toBe(201);
      expect(await mov(comision)).toEqual({ conciliado: true, referencia: 'subcuenta:626' });
      const [asiento] = await asientosDe(comision);
      const filas = await rastro('CONCILIAR_CON_CUENTA', comision);
      expect(filas).toHaveLength(1);
      expect(filas[0].userId).toBe(idUsuario);
      expect(filas[0].meta).toEqual({ subcuenta: '626', importe: -18.15, asiento: asiento.numeroAsiento });
    }, 60_000);

    it('si el rastro no se puede grabar, la conciliación no se deshace', async () => {
      const espia = rastroCaido();
      const r = await deshacer(comision);
      expect(espia).toHaveBeenCalled();
      expect(r.status).toBeGreaterThanOrEqual(500);
      expect(await mov(comision)).toEqual({ conciliado: true, referencia: 'subcuenta:626' });
      expect((await asientosDe(comision)).map((a) => a.estado)).toEqual(['POSTED']);
      expect(await rastro('DESHACER_CONCILIACION_CUENTA', comision)).toHaveLength(0);
    }, 60_000);

    it('con el rastro en pie se deshace y deja una sola fila', async () => {
      const [asiento] = await asientosDe(comision);
      const r = await deshacer(comision);
      expect(r.status).toBe(200);
      expect(await mov(comision)).toEqual({ conciliado: false, referencia: null });
      const filas = await rastro('DESHACER_CONCILIACION_CUENTA', comision);
      expect(filas).toHaveLength(1);
      expect(filas[0].userId).toBe(idUsuario);
      expect(filas[0].meta).toMatchObject({ referencia: 'subcuenta:626', asiento: asiento.numeroAsiento, asientoRevertido: r.body.data.asientoRevertido, contraasiento: null });
    }, 60_000);
  });

  describe('con un asiento ya apuntado', () => {
    it('si el rastro no se puede grabar, el movimiento no se enlaza', async () => {
      const espia = rastroCaido();
      const r = await conciliar(traspaso, 'asiento', asientoId);
      expect(espia).toHaveBeenCalled();
      expect(r.status).toBeGreaterThanOrEqual(500);
      expect(await mov(traspaso)).toEqual({ conciliado: false, referencia: null });
      expect(await rastro('CONCILIAR_CON_ASIENTO', traspaso)).toHaveLength(0);
    }, 60_000);

    it('con el rastro en pie se enlaza y deja una sola fila', async () => {
      const r = await conciliar(traspaso, 'asiento', asientoId);
      expect(r.status).toBe(201);
      expect(await mov(traspaso)).toEqual({ conciliado: true, referencia: `asiento:${asientoId}` });
      const filas = await rastro('CONCILIAR_CON_ASIENTO', traspaso);
      expect(filas).toHaveLength(1);
      expect(filas[0].userId).toBe(idUsuario);
      expect(filas[0].meta).toEqual({ asiento: r.body.data.asiento.numero, asientoId });
    }, 60_000);

    it('si el rastro no se puede grabar, el movimiento no se suelta', async () => {
      const espia = rastroCaido();
      const r = await deshacer(traspaso);
      expect(espia).toHaveBeenCalled();
      expect(r.status).toBeGreaterThanOrEqual(500);
      expect(await mov(traspaso)).toEqual({ conciliado: true, referencia: `asiento:${asientoId}` });
      expect(await rastro('DESHACER_CONCILIACION_ASIENTO', traspaso)).toHaveLength(0);
    }, 60_000);

    it('con el rastro en pie se suelta y deja una sola fila', async () => {
      const r = await deshacer(traspaso);
      expect(r.status).toBe(200);
      expect(await mov(traspaso)).toEqual({ conciliado: false, referencia: null });
      const filas = await rastro('DESHACER_CONCILIACION_ASIENTO', traspaso);
      expect(filas).toHaveLength(1);
      expect(filas[0].userId).toBe(idUsuario);
      expect(filas[0].meta).toEqual({ referencia: `asiento:${asientoId}` });
    }, 60_000);
  });
});
