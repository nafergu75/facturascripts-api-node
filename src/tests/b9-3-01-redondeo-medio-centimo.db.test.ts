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
 * B9-3-01-R1: con `it.failing` cualquier excepción cuenta como «falla como se esperaba».
 * Por eso los borradores se guardan en un `it` normal (201 y lo que no es empate) y cada
 * `it.failing` lleva solo la comparación del céntimo: si un día el alta devolviera 400 o
 * 500, la prueba se pondría en rojo en vez de seguir en verde sin medir nada.
 *
 * Por la ruta HTTP real. Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { prisma } from '../config/database';
import { BD_DE_PRUEBAS, empresaDePrueba, type EmpresaDePrueba } from './b9-ayuda-ventas';

const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

let e: EmpresaDePrueba;

type Importes = { base: number; iva: number; retencion: number; total: number };
type Linea = { cantidad: number; precioUnitario: number; tipoIva: number; tipoRetencion?: number };

/** Guarda un borrador de una línea por la ruta y devuelve los importes grabados. */
async function importesDe(l: Linea): Promise<Importes> {
  const r = await e.pide('post', '/income-invoices', { customer: { id: e.clienteId }, borrador: true, lineas: [{ descripcion: 'Servicio', ...l }] });
  expect(r.status).toBe(201);
  const f = await prisma.incomeInvoice.findUniqueOrThrow({ where: { id: r.body.data.invoice.id } });
  return { base: Number(f.baseTotal), iva: Number(f.ivaTotal), retencion: Number(f.retencionTotal), total: Number(f.totalFactura) };
}

/** Los cuatro empates, guardados fuera de los `it.failing`. */
const guardado: { iva2150?: Importes; iva143050?: Importes; retencion3330?: Importes; base2135?: Importes } = {};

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

  it('control: los cuatro borradores con empate se guardan (201) y lo que no es empate sale bien', async () => {
    guardado.iva2150 = await importesDe({ cantidad: 1, precioUnitario: 21.5, tipoIva: 21 });
    guardado.iva143050 = await importesDe({ cantidad: 1, precioUnitario: 1430.5, tipoIva: 21 });
    guardado.retencion3330 = await importesDe({ cantidad: 1, precioUnitario: 33.3, tipoIva: 21, tipoRetencion: 15 });
    guardado.base2135 = await importesDe({ cantidad: 1, precioUnitario: 2.135, tipoIva: 21 });

    expect(guardado.iva2150).toMatchObject({ base: 21.5, retencion: 0 });
    expect(guardado.iva143050).toMatchObject({ base: 1430.5, retencion: 0 });
    // 33,30 al 21 % son 6,993 → 6,99: no es empate. La retención del 15 % se ha aplicado (no es 0).
    expect(guardado.retencion3330).toMatchObject({ base: 33.3, iva: 6.99 });
    expect(guardado.retencion3330.retencion).toBeGreaterThan(4.9);
    // El precio de tres decimales se acepta y la base queda en céntimos, a un lado u otro del empate.
    expect([2.13, 2.14]).toContain(guardado.base2135.base);
  });

  // Desde aquí, cada `it.failing` lleva SOLO la comparación del céntimo (síncrona).
  // `guardado.x!`: si el control de arriba no llegó a guardarlo, el control ya está en rojo.

  it.failing('IVA: 21,50 al 21 % son 4,515 → 4,52 (total 26,02)', () => {
    expect([guardado.iva2150!.iva, guardado.iva2150!.total]).toEqual([4.52, 26.02]);
  });

  it.failing('IVA: 1.430,50 al 21 % son 300,405 → 300,41', () => {
    expect(guardado.iva143050!.iva).toBe(300.41);
  });

  it.failing('retención: 33,30 al 15 % son 4,995 → 5,00', () => {
    expect(guardado.retencion3330!.retencion).toBe(5);
  });

  it.failing('base de línea: 1 × 2,135 son 2,14', () => {
    expect(guardado.base2135!.base).toBe(2.14);
  });
});
