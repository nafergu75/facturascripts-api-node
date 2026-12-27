/**
 * B9-4-06: una serie histórica del lector (la de otro programa: desactivada, con sus
 * facturas leídas) se puede reactivar con PUT /series/:id { activa: true }. El alta del
 * lector sube `ultimoNumero` pero no `ultimaFecha`, y la numeración solo controla el orden
 * de fechas si `ultimaFecha` tiene valor: la primera factura que emitía la app en esa serie
 * podía llevar una fecha ANTERIOR a la de la última factura del otro programa.
 *
 * Las fechas salen del día en que se lanza la prueba. Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { prisma } from '../config/database';
import { incomeInvoicesService } from '../services/income-invoices.service';
import { hoyEspana, sumarDiasISO } from '../utils/fechas';
import { BD_DE_PRUEBAS, empresaDePrueba, linea, type EmpresaDePrueba } from './b9-ayuda-ventas';

const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

const HOY = hoyEspana();
const AYER = sumarDiasISO(HOY, -1);
const ANTEAYER = sumarDiasISO(HOY, -2);

let e: EmpresaDePrueba;

/** Factura de otro programa registrada con el lector: crea la serie histórica si no existe. */
const leida = (serie: string, numero: number, fechaEmision: string) =>
  incomeInvoicesService.crearIngreso({ companyId: e.id, customer: { id: e.clienteId }, serie, numero, fechaEmision, lineas: [linea(100)] }, { origen: 'lector' });

const serieDe = (codigo: string) => prisma.invoiceSeries.findUniqueOrThrow({ where: { companyId_codigo: { companyId: e.id, codigo } } });

describeBd('B9-4-06: reactivar una serie histórica del lector', () => {
  beforeAll(async () => {
    e = await empresaDePrueba('b9-4-06');
  }, 120_000);

  afterAll(async () => {
    await e.limpiar();
  }, 120_000);

  it('al reactivarla, la app no emite con fecha anterior a la de la última factura del otro programa', async () => {
    // Leídas en desorden: la de número más alto (12) es de hoy.
    await leida('H26', 12, HOY);
    await leida('H26', 11, ANTEAYER);
    const antes = await serieDe('H26');
    expect(antes).toMatchObject({ activa: false, ultimoNumero: 12 });

    expect((await e.pide('put', `/series/${antes.id}`, { activa: true })).status).toBe(200);
    expect(await serieDe('H26')).toMatchObject({ activa: true, ultimoNumero: 12, ultimaFecha: HOY });

    // La 13 con fecha de ayer iría antes que la 12 (de hoy): no se emite.
    const mal = await e.pide('post', '/income-invoices', { customer: { id: e.clienteId }, serie: 'H26', fechaEmision: AYER, lineas: [linea(100)] });
    expect(mal.status).toBe(400);
    expect(JSON.stringify(mal.body)).toContain('no puede ser anterior a la de la última factura de la serie H26');
    expect(await prisma.incomeInvoice.count({ where: { companyId: e.id, serie: 'H26' } })).toBe(2);

    // Con la fecha en orden sigue la numeración del otro programa.
    const bien = await e.pide('post', '/income-invoices', { customer: { id: e.clienteId }, serie: 'H26', fechaEmision: HOY, lineas: [linea(100)] });
    expect(bien.status).toBe(201);
    expect(bien.body.data.invoice.numeroCompleto).toBe('H26-13');
  });

  it('control: reactivar una serie de la app que se había desactivado no le toca ni el contador ni la fecha', async () => {
    const alta = await e.pide('post', '/series', { codigo: 'XE', descripcion: 'Serie XE de prueba', tipoDocumento: 'FACTURA' });
    expect(alta.status).toBe(201);
    const f = await e.pide('post', '/income-invoices', { customer: { id: e.clienteId }, serie: 'XE', fechaEmision: AYER, lineas: [linea(100)] });
    expect(f.status).toBe(201);
    const s = await serieDe('XE');
    expect((await e.pide('put', `/series/${s.id}`, { activa: false })).status).toBe(200);
    expect((await e.pide('put', `/series/${s.id}`, { activa: true })).status).toBe(200);
    expect(await serieDe('XE')).toMatchObject({ activa: true, ultimoNumero: 1, ultimaFecha: AYER });
  });
});
