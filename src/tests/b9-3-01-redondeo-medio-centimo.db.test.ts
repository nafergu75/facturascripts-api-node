/**
 * B9-3-01: en ventas, el IVA, la retención y la base de una línea pierden un céntimo en
 * los empates de medio céntimo. El cálculo (calcularLineasDoc, src/domain/importesFactura.ts)
 * redondea en coma flotante: 21,50 × 21 / 100 da 4,5149999... y sale 4,51, cuando
 * 21,50 al 21 % son 4,515 → 4,52. La plantilla A (cuotaDeBase, en enteros) sí da 4,52.
 *
 * PENDIENTE DE DECISIÓN DEL PROPIETARIO (por eso `it.failing`): corregirlo cambia un
 * céntimo en lo que se calcula para borradores ya guardados (se recalculan al emitirlos),
 * en las rectificativas de facturas emitidas con el redondeo de hoy y en la vista previa
 * del frontend, que tendría que usar la misma regla. Cuando se decida y se corrija, estas
 * pruebas dejarán de fallar y Jest avisará: entonces se cambia `it.failing` por `it`.
 *
 * Por la ruta HTTP real. Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { prisma } from '../config/database';
import { BD_DE_PRUEBAS, empresaDePrueba, type EmpresaDePrueba } from './b9-ayuda-ventas';

const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

let e: EmpresaDePrueba;

/** Guarda un borrador de una línea por la ruta y devuelve los importes grabados. */
async function importesDe(l: { cantidad: number; precioUnitario: number; tipoIva: number; tipoRetencion?: number }) {
  const r = await e.pide('post', '/income-invoices', { customer: { id: e.clienteId }, borrador: true, lineas: [{ descripcion: 'Servicio', ...l }] });
  expect(r.status).toBe(201);
  const f = await prisma.incomeInvoice.findUniqueOrThrow({ where: { id: r.body.data.invoice.id } });
  return { base: Number(f.baseTotal), iva: Number(f.ivaTotal), retencion: Number(f.retencionTotal), total: Number(f.totalFactura) };
}

describeBd('B9-3-01: redondeo de medio céntimo en ventas', () => {
  beforeAll(async () => {
    e = await empresaDePrueba('b9-3-01');
  }, 120_000);

  afterAll(async () => {
    await e.limpiar();
  }, 120_000);

  it('control: sin empate de medio céntimo, 100,00 al 21 % son 21,00', async () => {
    expect(await importesDe({ cantidad: 1, precioUnitario: 100, tipoIva: 21 })).toMatchObject({ base: 100, iva: 21, total: 121 });
  });

  it.failing('IVA: 21,50 al 21 % son 4,515 → 4,52 (total 26,02)', async () => {
    expect(await importesDe({ cantidad: 1, precioUnitario: 21.5, tipoIva: 21 })).toMatchObject({ base: 21.5, iva: 4.52, total: 26.02 });
  });

  it.failing('IVA: 1.430,50 al 21 % son 300,405 → 300,41', async () => {
    expect(await importesDe({ cantidad: 1, precioUnitario: 1430.5, tipoIva: 21 })).toMatchObject({ iva: 300.41 });
  });

  it.failing('retención: 33,30 al 15 % son 4,995 → 5,00', async () => {
    expect(await importesDe({ cantidad: 1, precioUnitario: 33.3, tipoIva: 21, tipoRetencion: 15 })).toMatchObject({ retencion: 5 });
  });

  it.failing('base de línea: 1 × 2,135 son 2,14', async () => {
    expect(await importesDe({ cantidad: 1, precioUnitario: 2.135, tipoIva: 21 })).toMatchObject({ base: 2.14 });
  });
});
