/**
 * B9-4-05: finalizar un borrador emitía en una serie que se había desactivado después
 * de guardarlo. Al crear y al cambiar de serie sí se mira que esté activa (resolverSerie),
 * pero `finalizar` solo comprobaba el formato de la serie y numeraba: la factura salía en
 * una serie que la empresa había retirado.
 *
 * Por la ruta HTTP real. Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { prisma } from '../config/database';
import { BD_DE_PRUEBAS, empresaDePrueba, linea, type EmpresaDePrueba } from './b9-ayuda-ventas';

const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

let e: EmpresaDePrueba;

async function serieNueva(codigo: string): Promise<string> {
  const r = await e.pide('post', '/series', { codigo, descripcion: `Serie ${codigo} de prueba`, tipoDocumento: 'FACTURA' });
  expect(r.status).toBe(201);
  const fila = await prisma.invoiceSeries.findUnique({ where: { companyId_codigo: { companyId: e.id, codigo } } });
  return fila!.id;
}

async function borradorEn(serie: string): Promise<string> {
  const r = await e.pide('post', '/income-invoices', { customer: { id: e.clienteId }, borrador: true, serie, lineas: [linea(100)] });
  expect(r.status).toBe(201);
  return r.body.data.invoice.id;
}

describeBd('B9-4-05: finalizar un borrador cuya serie se ha desactivado', () => {
  beforeAll(async () => {
    e = await empresaDePrueba('b9-4-05');
  }, 120_000);

  afterAll(async () => {
    await e.limpiar();
  }, 120_000);

  it('control: con la serie activa el borrador se emite en ella', async () => {
    await serieNueva('XA');
    const id = await borradorEn('XA');
    const r = await e.pide('post', `/income-invoices/${id}/finalizar`, {});
    expect(r.status).toBe(200);
    expect(r.body.data.invoice.numeroCompleto).toMatch(/^XA-/);
  });

  it('con la serie desactivada después de guardar el borrador, no se emite: 400 y sigue en borrador sin número', async () => {
    const serieId = await serieNueva('XB');
    const id = await borradorEn('XB');
    expect((await e.pide('put', `/series/${serieId}`, { activa: false })).status).toBe(200);

    const r = await e.pide('post', `/income-invoices/${id}/finalizar`, {});

    expect(r.status).toBe(400);
    expect(JSON.stringify(r.body)).toContain('desactivada');
    const queda = await prisma.incomeInvoice.findUnique({ where: { id } });
    expect(queda).toMatchObject({ estadoDocumento: 'BORRADOR', numero: null });
    const serie = await prisma.invoiceSeries.findUnique({ where: { id: serieId } });
    expect(serie?.ultimoNumero).toBe(0);
  });

  it('al cambiar el borrador a una serie activa, se emite en ella', async () => {
    const serieId = await serieNueva('XC');
    await serieNueva('XD');
    const id = await borradorEn('XC');
    expect((await e.pide('put', `/series/${serieId}`, { activa: false })).status).toBe(200);
    expect((await e.pide('post', `/income-invoices/${id}/finalizar`, {})).status).toBe(400);

    expect((await e.pide('put', `/income-invoices/${id}`, { serie: 'XD' })).status).toBe(200);
    const r = await e.pide('post', `/income-invoices/${id}/finalizar`, {});
    expect(r.status).toBe(200);
    expect(r.body.data.invoice.numeroCompleto).toMatch(/^XD-/);
  });
});
