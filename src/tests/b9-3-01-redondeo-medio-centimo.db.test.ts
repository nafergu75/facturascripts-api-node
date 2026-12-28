/**
 * B9-3-01: en ventas, el IVA, la retención y la base de una línea pierden un céntimo en
 * los empates de medio céntimo. El cálculo (calcularLineasDoc, src/domain/importesFactura.ts)
 * redondea en coma flotante: 21,50 × 21 / 100 da 4,5149999... y sale 4,51, cuando
 * 21,50 al 21 % son 4,515 → 4,52. La plantilla A (cuotaDeBase, en enteros) sí da 4,52.
 *
 * D2 (decidido): se corrige. El redondeo trabaja ahora sobre el valor ya limpio del
 * error binario y los empates suben, igual en el servidor y en la vista previa de la
 * pantalla. Las facturas ya emitidas no se recalculan. Un borrador guardado antes del
 * cambio conserva sus importes si se emite sin tocar las líneas (en la moneda de la
 * empresa y sin cambio de fiscalidad); si se guardan sus líneas otra vez, se recalcula.
 *
 * Los borradores se guardan en un `it` aparte (201 y lo que no es empate) y cada caso
 * lleva solo la comparación del céntimo.
 *
 * Por la ruta HTTP real. Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { prisma } from '../config/database';
import { aplicarEnvases } from '../services/income-invoices.service';
import { BD_DE_PRUEBAS, empresaDePrueba, type EmpresaDePrueba } from './b9-ayuda-ventas';

const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

let e: EmpresaDePrueba;

type Importes = { base: number; iva: number; retencion: number; total: number };
type Linea = { cantidad: number; precioUnitario: number; tipoIva: number; tipoRetencion?: number };

/** Guarda un borrador de una línea por la ruta y devuelve los importes grabados. */
const importesDe = (l: Linea): Promise<Importes> => importesDeLineas([l]);

/** Guarda un borrador con esas líneas por la ruta y devuelve los importes grabados. */
async function importesDeLineas(lineas: Linea[]): Promise<Importes> {
  const r = await e.pide('post', '/income-invoices', { customer: { id: e.clienteId }, borrador: true, lineas: lineas.map((l) => ({ descripcion: 'Servicio', ...l })) });
  expect(r.status).toBe(201);
  const f = await prisma.incomeInvoice.findUniqueOrThrow({ where: { id: r.body.data.invoice.id } });
  return { base: Number(f.baseTotal), iva: Number(f.ivaTotal), retencion: Number(f.retencionTotal), total: Number(f.totalFactura) };
}

/** Los cuatro empates, guardados en el control. */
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
    // El precio de tres decimales se acepta y la base queda en céntimos.
    expect([2.13, 2.14]).toContain(guardado.base2135.base);
  });

  // Desde aquí, cada caso lleva SOLO la comparación del céntimo (síncrona).
  // `guardado.x!`: si el control de arriba no llegó a guardarlo, el control ya está en rojo.

  it('IVA: 21,50 al 21 % son 4,515 → 4,52 (total 26,02)', () => {
    expect([guardado.iva2150!.iva, guardado.iva2150!.total]).toEqual([4.52, 26.02]);
  });

  it('IVA: 1.430,50 al 21 % son 300,405 → 300,41', () => {
    expect(guardado.iva143050!.iva).toBe(300.41);
  });

  it('retención: 33,30 al 15 % son 4,995 → 5,00', () => {
    expect(guardado.retencion3330!.retencion).toBe(5);
  });

  it('base de línea: 1 × 2,135 son 2,14', () => {
    expect(guardado.base2135!.base).toBe(2.14);
  });

  // A-1: con D2, el positivo subía en el empate y su espejo negativo no (-4,515 daba -4,51):
  // una línea y su descuento en negativo por el mismo importe dejaban un céntimo de IVA.
  // Ahora la mitad va lejos de cero también en las facturas normales y se anulan.
  it('A-1: 100,00 + 21,50 − 21,50 al 21 % se guarda con IVA 21,00 y total 121,00', async () => {
    const f = await importesDeLineas([
      { cantidad: 1, precioUnitario: 100, tipoIva: 21 },
      { cantidad: 1, precioUnitario: 21.5, tipoIva: 21 },
      { cantidad: 1, precioUnitario: -21.5, tipoIva: 21 },
    ]);
    expect(f).toEqual({ base: 100, iva: 21, retencion: 0, total: 121 });
  });

  it('A-1: 21,50 − 21,50 al 21 % se guarda con 0 / 0 / 0', async () => {
    const f = await importesDeLineas([
      { cantidad: 1, precioUnitario: 21.5, tipoIva: 21 },
      { cantidad: -1, precioUnitario: 21.5, tipoIva: 21 },
    ]);
    expect(f).toEqual({ base: 0, iva: 0, retencion: 0, total: 0 });
  });

  it('A-1: plantilla A, el IEEPNR de +0,1 kg y de −0,1 kg se anulan (0,05 y −0,05) en una factura normal', () => {
    const l = (signo: 1 | -1) => ({ descripcion: 'Envase', cantidad: signo * 10, precioUnitario: 1, tipoIva: 21, kgPlastico: signo * 0.1 });
    const { lineas } = aplicarEnvases([l(1), l(-1)], { plantilla: 'A', repercute: true, tipo: 0.45, moneda: 'EUR', simetrico: false });
    expect(lineas.map((x) => x.ieepnrImporte)).toEqual([0.05, -0.05]);
  });
});
