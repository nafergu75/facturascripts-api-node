/**
 * D37 (retención de abonos): el rastro de pasar a la 4709 lo que no cabe en el 111 y de anular
 * ese traspaso se graba DENTRO de la transacción del asiento. Antes se escribía después y
 * aparte: si esa escritura fallaba, el asiento quedaba hecho o anulado sin rastro.
 *
 * Por la ruta HTTP real. Los casos van en orden: cada uno parte de lo que dejó el anterior.
 * Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, jest } from '@jest/globals';
import { prisma } from '../config/database';
import { crearAsientoConApuntes } from '../services/asientos.service';
import { registrarGasto } from '../services/expense-invoices.service';
import { cambiarBloqueoMes } from '../services/periodos.service';
import { proveedoresService } from '../services/proveedores.service';
import { BD_DE_PRUEBAS } from './b9-ayuda-ventas';
import { colarAntesDeLaTransaccion, Y } from './b9-2-02-r3-ayuda';
import { empresaConAdmin, filas, foto, limpiarEmpresas, rastroCaido, type EmpresaConAdmin } from './d37h-ayuda';

const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

describeBd('D37: el rastro del traspaso a la 4709 va en la transacción de la operación', () => {
  let x: EmpresaConAdmin;
  const traspasar = () => x.c.post(`/companies/${x.E}/tax-models/111/traspaso-4709`, { ejercicio: Y, periodo: '2T' });
  const anular = () => x.c.post(`/companies/${x.E}/tax-models/111/traspaso-4709/anular`, { ejercicio: Y, periodo: '2T' });
  const vivo = async () => (await prisma.journalEntry.findFirstOrThrow({ where: { companyId: x.E, invoiceType: 'TRASPASO_4709', estado: 'POSTED' } })).id;

  /** Con la fila de rastro de esa acción caída, la operación da error de servidor y no mueve nada. */
  async function seDeshaceEntera(accion: string, operacion: () => Promise<{ status: number }>) {
    const antes = await foto(x.E);
    rastroCaido(accion);
    const r = await operacion();
    jest.restoreAllMocks();
    expect(await foto(x.E)).toEqual(antes);
    expect(r.status).toBeGreaterThanOrEqual(500);
  }

  /** Al 111 del 2T le sobran 90 de retención de abonos: 60 de una factura y -150 del abono de la del 1T, ya pagada en su 111. */
  beforeAll(async () => {
    x = await empresaConAdmin('d37h-4709');
    const sup = (await proveedoresService.create(x.E, { nombreFiscal: 'Asesoría de Mentira SL', nifCif: 'B20000006', cp: '46001' })).id;
    const prof = (numero: string, fecha: string, precio: number, extra: Record<string, unknown> = {}) => ({
      proveedor: { id: sup },
      numeroFacturaProveedor: numero,
      fechaEmision: fecha,
      tipoGasto: 'SERVICIO_PROFESIONAL',
      lineas: [{ descripcion: 'Asesoría', cantidad: 1, precioUnitario: precio, tipoIva: 21, tipoRetencion: 15 }],
      ...extra,
    });
    const o = await registrarGasto(x.E, prof('P-1', `${Y}-01-10`, 1000), { contabilizar: 'POSTED' });
    await crearAsientoConApuntes(x.E, {
      fecha: `${Y}-04-15`,
      concepto: `Pago modelo 111 1T/${Y}`,
      apuntes: [
        { subcuenta: '4751', concepto: 'HP acreedora por retenciones', debe: 150, haber: 0 },
        { subcuenta: '572', concepto: 'Bancos', debe: 0, haber: 150 },
      ],
      origen: 'TESORERIA',
      exigirCuadre: true,
    });
    await registrarGasto(x.E, prof('P-2', `${Y}-05-05`, 400), { contabilizar: 'POSTED' });
    await registrarGasto(x.E, prof('P-1R', `${Y}-05-10`, -1000, { rectificativa: { tipo: 'I', causa: 'ANULACION_PRECIO', originales: [{ id: o.factura.id }] } }), { contabilizar: 'POSTED' });
  }, 120_000);

  afterEach(() => {
    jest.restoreAllMocks();
  });
  afterAll(limpiarEmpresas, 120_000);

  it('traspasar: si el rastro no se puede grabar, no queda el asiento', () => seDeshaceEntera('TRASPASO_4709', traspasar), 60_000);

  it('traspasar: en el caso normal, una sola fila con el detalle de siempre; repetido (409), ninguna más', async () => {
    const r = await traspasar();
    expect(r.status).toBe(201);
    expect((await traspasar()).status).toBe(409);
    const f = await filas(x.E, 'TRASPASO_4709');
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ userId: x.admin, resourceType: 'JournalEntry', resourceId: r.body.data.asiento.asientoId });
    expect(f[0].meta).toEqual({ modelo: '111', ejercicio: Y, periodo: '2T', importe: 90, cuenta4751: r.body.data.cuenta4751 });
  }, 60_000);

  it('anular: si el rastro no se puede grabar, el traspaso sigue en pie', () => seDeshaceEntera('ANULAR_TRASPASO_4709', anular), 60_000);

  it('anular: en el caso normal, una sola fila', async () => {
    const id = await vivo();
    expect((await anular()).status).toBe(200);
    const f = await filas(x.E, 'ANULAR_TRASPASO_4709');
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ userId: x.admin, resourceType: 'JournalEntry', resourceId: id });
    expect(f[0].meta).toEqual({ modelo: '111', ejercicio: Y, periodo: '2T', importe: 90 });
  }, 60_000);

  it('anular dos veces a la vez: la que llega tarde no anula nada y no deja otra fila', async () => {
    expect((await traspasar()).status).toBe(201);
    const id = await vivo();
    const colada = colarAntesDeLaTransaccion(anular);
    const tarde = await anular();
    expect((colada.resultado as { status: number }).status).toBe(200);
    expect(tarde.body.data).toEqual({ revertido: null, contraasiento: null });
    expect((await filas(x.E, 'ANULAR_TRASPASO_4709')).filter((f) => f.resourceId === id)).toHaveLength(1);
  }, 60_000);

  it('anular con el mes bloqueado (contraasiento): si el rastro no se puede grabar, no queda ni el contraasiento', async () => {
    expect((await traspasar()).status).toBe(201);
    const id = await vivo();
    await cambiarBloqueoMes(x.E, Y, 6, 'bloqueado');
    await seDeshaceEntera('ANULAR_TRASPASO_4709', anular);
    const r = await anular();
    expect(r.status).toBe(200);
    expect(r.body.data.contraasiento).toBeTruthy();
    expect((await filas(x.E, 'ANULAR_TRASPASO_4709')).filter((f) => f.resourceId === id)).toHaveLength(1);
  }, 60_000);
});
