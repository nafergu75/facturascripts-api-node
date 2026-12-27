/**
 * B9-2-02-R3, al pasar a la 4709 la retención de abonos que no cabe en el 111 y al anular ese
 * traspaso. traspasarExcesoA4709 comprobaba la fecha FUERA de su transacción y grababa el
 * asiento en firme sin volver a mirarla; anularTraspaso4709 decidía fuera si el mes seguía
 * abierto y dentro dejaba el asiento en REVERSED. Si entre medias otro usuario bloqueaba el
 * mes, el traspaso (o su anulación) cambiaba un mes que ya no admite apuntes.
 *
 * El orden se fuerza sin reloj: el bloqueo del mes, entero, se cuela justo antes de que la
 * operación abra su transacción. El ejercicio es siempre el año pasado. NIF inventados.
 *
 * Necesita MySQL.
 */
import { describe, it, expect, afterAll, afterEach, jest } from '@jest/globals';
import { prisma } from '../config/database';
import { anularTraspaso4709, traspasarExcesoA4709 } from '../services/aeatRetenciones/traspaso4709';
import { crearAsientoConApuntes } from '../services/asientos.service';
import { registrarGasto } from '../services/expense-invoices.service';
import { cambiarBloqueoMes } from '../services/periodos.service';
import { proveedoresService } from '../services/proveedores.service';
import { borrarEmpresasDePrueba, colarAntesDeLaTransaccion, empresaNueva, error, Y } from './b9-2-02-r3-ayuda';

const prof = (sup: string, numero: string, fecha: string, precio: number, extra: Record<string, unknown> = {}) => ({
  proveedor: { id: sup },
  numeroFacturaProveedor: numero,
  fechaEmision: fecha,
  tipoGasto: 'SERVICIO_PROFESIONAL',
  lineas: [{ descripcion: 'Asesoría', cantidad: 1, precioUnitario: precio, tipoIva: 21, tipoRetencion: 15 }],
  ...extra,
});

/**
 * Empresa en la que al 111 del 2T del año pasado le sobran 90 de retención de abonos: en el 1T
 * una factura con 150 de retención, ya pagada en su 111; en el 2T otra con 60 y el abono entero
 * de la primera (-150).
 */
async function empresaConExceso() {
  const E = await empresaNueva('b9-2-02-r3-4709');
  const sup = (await proveedoresService.create(E, { nombreFiscal: 'Asesoría de Mentira SL', nifCif: 'B20000006', cp: '46001' })).id;
  const o = await registrarGasto(E, prof(sup, 'P-1', `${Y}-01-10`, 1000), { contabilizar: 'POSTED' });
  await crearAsientoConApuntes(E, {
    fecha: `${Y}-04-15`,
    concepto: `Pago modelo 111 1T/${Y}`,
    apuntes: [
      { subcuenta: '4751', concepto: 'HP acreedora por retenciones', debe: 150, haber: 0 },
      { subcuenta: '572', concepto: 'Bancos', debe: 0, haber: 150 },
    ],
    origen: 'TESORERIA',
    exigirCuadre: true,
  });
  await registrarGasto(E, prof(sup, 'P-2', `${Y}-05-05`, 400), { contabilizar: 'POSTED' });
  await registrarGasto(E, prof(sup, 'P-1R', `${Y}-05-10`, -1000, { rectificativa: { tipo: 'I', causa: 'ANULACION_PRECIO', originales: [{ id: o.factura.id }] } }), { contabilizar: 'POSTED' });
  return E;
}

const traspasos = (E: string, estados: string[]) => prisma.journalEntry.count({ where: { companyId: E, invoiceType: { startsWith: 'TRASPASO_4709' }, estado: { in: estados } } });

describe('B9-2-02-R3: pasar la retención de abonos a la 4709 o anular el traspaso mientras se bloquea el mes', () => {
  afterAll(borrarEmpresasDePrueba, 60_000);
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('sin carrera, el traspaso se hace a fin de trimestre y se anula como siempre', async () => {
    const E = await empresaConExceso();
    const r = await traspasarExcesoA4709(E, '111', Y, '2T');
    expect(r).toMatchObject({ importe: 90, asiento: { fecha: `${Y}-06-30` } });
    expect(await traspasos(E, ['POSTED'])).toBe(1);
    const a = await anularTraspaso4709(E, '111', Y, '2T');
    expect(a.contraasiento).toBeNull();
    expect(await traspasos(E, ['POSTED'])).toBe(0);
    expect(await traspasos(E, ['REVERSED'])).toBe(1);
  });

  it('traspaso: si bloquean el mes entre la comprobación y la transacción, no entra en el mes bloqueado', async () => {
    const E = await empresaConExceso();
    const colada = colarAntesDeLaTransaccion(() => cambiarBloqueoMes(E, Y, 6, 'bloqueado'));

    const e = await error(traspasarExcesoA4709(E, '111', Y, '2T'));

    expect(colada.colado).toBe(true);
    expect(await traspasos(E, ['POSTED'])).toBe(0);
    expect(e?.statusCode).toBe(400);
  });

  it('anulación: si bloquean el mes entre la comprobación y la transacción, el asiento del mes bloqueado no cambia', async () => {
    const E = await empresaConExceso();
    await traspasarExcesoA4709(E, '111', Y, '2T');
    const colada = colarAntesDeLaTransaccion(() => cambiarBloqueoMes(E, Y, 6, 'bloqueado'));

    const e = await error(anularTraspaso4709(E, '111', Y, '2T'));

    expect(colada.colado).toBe(true);
    expect(await traspasos(E, ['POSTED'])).toBe(1);
    expect(await traspasos(E, ['REVERSED'])).toBe(0);
    expect(e?.statusCode).toBe(400);
  });
});
