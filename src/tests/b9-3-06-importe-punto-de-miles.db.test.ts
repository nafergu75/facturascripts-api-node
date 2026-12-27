/**
 * B9-3-06: un importe que llega como TEXTO con punto de miles («1.210») se leía con
 * Number() y quedaba mil veces menor: el cobro de una factura de 1.210,00 € se apuntaba
 * por 1,21 € (con su asiento), y un bien de «10.000» se daba de alta con coste 10,00.
 * El esquema de entrada de cobros admite a propósito el importe como texto «1.210,50».
 *
 * Por el camino real (rutas HTTP con el esquema de entrada). Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { incomeInvoicesService } from '../services/income-invoices.service';
import { BD_DE_PRUEBAS, empresaDePrueba, linea, type EmpresaDePrueba } from './b9-ayuda-ventas';

const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

let e: EmpresaDePrueba;

/** Factura emitida de 1.000 + 21 % = 1.210,00 €. */
const factura = () => incomeInvoicesService.crearIngreso({ companyId: e.id, customer: { id: e.clienteId }, lineas: [linea(1000)] });
const cobrar = (id: string, importe: unknown) => e.pide('post', `/income-invoices/${id}/cobros`, { importe, caja: true });
/** Importes de los cobros vivos de la factura, por su listado (GET .../cobros). */
const cobrado = async (id: string): Promise<number[]> => {
  const r = await e.pide('get', `/income-invoices/${id}/cobros`);
  const lista: Array<{ importe: number; anulado?: boolean }> = r.body.data.cobros ?? r.body.data;
  return lista.filter((c) => !c.anulado).map((c) => Number(c.importe));
};

describeBd('B9-3-06: importes en texto con punto de miles', () => {
  beforeAll(async () => {
    e = await empresaDePrueba('b9-3-06', { planContable: true });
  }, 120_000);

  afterAll(async () => {
    await e.limpiar();
  }, 120_000);

  it('control: el cobro con el importe como número se apunta por ese importe', async () => {
    const f = await factura();
    const r = await cobrar(f.id, 1210);
    expect(r.status).toBe(201);
    expect(await cobrado(f.id)).toEqual([1210]);
  });

  it('control: un importe en texto con punto decimal («100.50») sigue siendo 100,50', async () => {
    const f = await factura();
    const r = await cobrar(f.id, '100.50');
    expect(r.status).toBe(201);
    expect(await cobrado(f.id)).toEqual([100.5]);
  });

  it('cobro con importe «1.210»: son mil doscientos diez euros, no 1,21', async () => {
    const f = await factura();
    const r = await cobrar(f.id, '1.210');
    expect(r.status).toBe(201);
    expect(await cobrado(f.id)).toEqual([1210]);
  });

  it('cobro con importe «1.210,00» (el formato que anuncia el esquema): 1.210,00 €', async () => {
    const f = await factura();
    const r = await cobrar(f.id, '1.210,00');
    expect(r.status).toBe(201);
    expect(await cobrado(f.id)).toEqual([1210]);
  });

  it('inmovilizado con coste «10.000»: el bien cuesta diez mil euros, no 10', async () => {
    const hoy = new Date().toISOString().slice(0, 10);
    const r = await e.pide('post', '/inmovilizado', { descripcion: 'Torno de prueba', subcuentaBien: '2130000000', fechaAlta: hoy, coste: '10.000', valorResidual: '1.000', coeficiente: 10 });
    expect(r.status).toBe(201);
    expect(Number(r.body.data.coste)).toBe(10000);
    expect(Number(r.body.data.valorResidual)).toBe(1000);
  });

  // B9-3-06-R1: un grupo de miles nunca empieza por cero. «0.500» son cincuenta céntimos
  // escritos con tres decimales, no quinientos euros.
  it('cobro con importe «0.500»: son 0,50 €, no 500', async () => {
    const f = await factura();
    const r = await cobrar(f.id, '0.500');
    expect(r.status).toBe(201);
    expect(await cobrado(f.id)).toEqual([0.5]);
  });

  it('inmovilizado con valor residual «0.500»: 0,50 €, no 500; «1.000» sigue siendo mil', async () => {
    const hoy = new Date().toISOString().slice(0, 10);
    const r = await e.pide('post', '/inmovilizado', { descripcion: 'Fresadora de prueba', subcuentaBien: '2130000000', fechaAlta: hoy, coste: '10.000', valorResidual: '0.500', coeficiente: 10 });
    expect(r.status).toBe(201);
    expect(Number(r.body.data.coste)).toBe(10000);
    expect(Number(r.body.data.valorResidual)).toBe(0.5);
  });
});
