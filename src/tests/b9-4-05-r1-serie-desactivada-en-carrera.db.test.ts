/**
 * B9-4-05-R1: `finalizar` miraba que la serie siguiera activa ANTES de abrir la
 * transacción. Entre esa comprobación y la numeración hay varias esperas (fiscalidad,
 * tipo de cambio, VERI*FACTU...): si en ese hueco otro usuario desactiva la serie, el
 * borrador se emitía igualmente en la serie ya retirada.
 *
 * La carrera se provoca a propósito: se cuela un PUT /series/:id { activa: false } en
 * una de las esperas que hay entre la comprobación y la transacción (planRegistro).
 *
 * Por la ruta HTTP real. Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, jest } from '@jest/globals';
import { prisma } from '../config/database';
import * as registro from '../services/verifactu/registro.service';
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

/** Mientras `finalizar` espera a planRegistro (ya pasada su comprobación de serie), hace lo que se le diga. */
function colarEnElHueco(accion: () => Promise<void>) {
  const real = registro.planRegistro;
  let hecho = false;
  return jest.spyOn(registro, 'planRegistro').mockImplementation(async (...args: Parameters<typeof real>) => {
    if (!hecho) {
      hecho = true;
      await accion();
    }
    return real(...args);
  });
}

describeBd('B9-4-05-R1: la serie se desactiva mientras se está finalizando el borrador', () => {
  beforeAll(async () => {
    e = await empresaDePrueba('b9-4-05-r1');
  }, 120_000);

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    await e.limpiar();
  }, 120_000);

  it('control: si en el hueco no pasa nada, el borrador se emite en su serie', async () => {
    await serieNueva('YA');
    const id = await borradorEn('YA');
    const espia = colarEnElHueco(async () => undefined);

    const r = await e.pide('post', `/income-invoices/${id}/finalizar`, {});

    expect(espia).toHaveBeenCalled();
    expect(r.status).toBe(200);
    expect(r.body.data.invoice.numeroCompleto).toMatch(/^YA-/);
  });

  it('si la serie se desactiva en el hueco, no se emite: 400, sigue en borrador sin número y la serie no gasta número', async () => {
    const serieId = await serieNueva('YB');
    const id = await borradorEn('YB');
    let desactivada = 0;
    const espia = colarEnElHueco(async () => {
      desactivada = (await e.pide('put', `/series/${serieId}`, { activa: false })).status;
    });

    const r = await e.pide('post', `/income-invoices/${id}/finalizar`, {});

    expect(espia).toHaveBeenCalled();
    expect(desactivada).toBe(200);
    expect(r.status).toBe(400);
    expect(JSON.stringify(r.body)).toContain('desactivada');
    const queda = await prisma.incomeInvoice.findUnique({ where: { id } });
    expect(queda).toMatchObject({ estadoDocumento: 'BORRADOR', numero: null });
    const serie = await prisma.invoiceSeries.findUnique({ where: { id: serieId } });
    expect(serie).toMatchObject({ activa: false, ultimoNumero: 0 });
  });
});
