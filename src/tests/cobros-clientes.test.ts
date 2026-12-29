/**
 * Resumen de cobros de clientes del panel (calculo puro, sin BD): pendiente y
 * vencido, cobros parciales, cobradas del año, rectificativas y proximas.
 */
import { describe, it, expect } from '@jest/globals';
import { cobrosDeVentas, resumirCobrosClientes, type FacturaVentaCobro } from '../services/cobrosClientes.service';
import { anioEspana, hoyEspana } from '../utils/fechas';

const HOY = '2026-10-07';

let secuencia = 0;
function factura(datos: Partial<FacturaVentaCobro> & { totalFactura: number }): FacturaVentaCobro {
  secuencia++;
  return {
    id: `f${secuencia}`,
    numeroCompleto: `A-${secuencia}`,
    cliente: 'Cliente SL',
    fechaEmision: '2026-03-01',
    fechaVencimiento: '2099-12-31',
    estado: 'PENDING',
    facturaOriginalId: null,
    ...datos,
  };
}

const resumir = (facturas: FacturaVentaCobro[], cobrado: Record<string, number> = {}, anio = 2026, cobradoEnElAnio = 0) =>
  resumirCobrosClientes(facturas, new Map(Object.entries(cobrado)), { anio, hoy: HOY, cobradoEnElAnio });

describe('pendiente de cobro', () => {
  it('suma lo que queda de cada factura, descontando los cobros parciales', () => {
    const a = factura({ totalFactura: 1210 });
    const b = factura({ totalFactura: 605 });
    const r = resumir([a, b], { [b.id]: 205 });
    expect(r.pendientes).toEqual({ numero: 2, importe: 1610 });
    expect(r.parcialmenteCobradas).toEqual({ numero: 1, importe: 400 });
    expect(r.proximas.find((f) => f.id === b.id)).toMatchObject({ total: 605, cobrado: 205, pendiente: 400 });
  });

  it('una deuda de otro año sigue pendiente aunque se mire este año', () => {
    const vieja = factura({ totalFactura: 121, fechaEmision: '2024-05-01', fechaVencimiento: '2024-06-01' });
    expect(resumir([vieja], {}, 2026).pendientes).toEqual({ numero: 1, importe: 121 });
    expect(resumir([vieja], {}, 2025).pendientes).toEqual({ numero: 1, importe: 121 });
  });

  it('ACCOUNTED (antiguo) cuenta como pendiente; PAID sin cobros, como cobrada', () => {
    const contabilizada = factura({ totalFactura: 100, estado: 'ACCOUNTED' });
    const aMano = factura({ totalFactura: 50, estado: 'PAID' });
    const r = resumir([contabilizada, aMano]);
    expect(r.pendientes).toEqual({ numero: 1, importe: 100 });
    expect(r.cobradas).toEqual({ numero: 1, importe: 50 });
  });

  it('suma en centimos: sin decimales arrastrados', () => {
    const r = resumir([factura({ totalFactura: 0.1 }), factura({ totalFactura: 0.2 })]);
    expect(r.pendientes.importe).toBe(0.3);
  });
});

describe('vencidas', () => {
  it('vencimiento anterior a hoy, con los dias de retraso', () => {
    const vencida = factura({ totalFactura: 242, fechaVencimiento: '2026-09-27' });
    const venceHoy = factura({ totalFactura: 121, fechaVencimiento: HOY });
    const r = resumir([vencida, venceHoy]);
    expect(r.vencidas).toEqual({ numero: 1, importe: 242 });
    expect(r.proximas.find((f) => f.id === vencida.id)).toMatchObject({ vencida: true, diasRetraso: 10 });
    expect(r.proximas.find((f) => f.id === venceHoy.id)).toMatchObject({ vencida: false, diasRetraso: 0 });
  });

  it('el retraso cruza el cambio de año y el de hora', () => {
    const f = factura({ totalFactura: 10, fechaEmision: '2025-11-20', fechaVencimiento: '2025-12-20' });
    expect(resumir([f]).proximas[0].diasRetraso).toBe(291);
  });
});

describe('cobradas del año', () => {
  it('solo las emitidas en el año elegido y cobradas enteras', () => {
    const cobrada = factura({ totalFactura: 242, estado: 'PAID' });
    const delAnioPasado = factura({ totalFactura: 60.5, estado: 'PAID', fechaEmision: '2025-12-01' });
    const parcial = factura({ totalFactura: 605 });
    const r = resumir([cobrada, delAnioPasado, parcial], { [cobrada.id]: 242, [delAnioPasado.id]: 60.5, [parcial.id]: 100 }, 2026, 402.5);
    expect(r.cobradas).toEqual({ numero: 1, importe: 242 });
    expect(r.cobradoEnElAnio).toBe(402.5);
    expect(resumir([cobrada, delAnioPasado], { [cobrada.id]: 242, [delAnioPasado.id]: 60.5 }, 2025).cobradas).toEqual({ numero: 1, importe: 60.5 });
  });

  it('una factura a cero no es ni pendiente ni cobrada', () => {
    const r = resumir([factura({ totalFactura: 0 })]);
    expect(r.pendientes.numero).toBe(0);
    expect(r.cobradas.numero).toBe(0);
  });
});

describe('rectificativas', () => {
  it('una rectificativa en negativo no es un cobro pendiente: resta de su factura original', () => {
    const original = factura({ totalFactura: 1210 });
    const rect = factura({ totalFactura: -121, facturaOriginalId: original.id, numeroCompleto: 'R-1' });
    const r = resumir([original, rect]);
    expect(r.pendientes).toEqual({ numero: 1, importe: 1089 });
    expect(r.proximas.map((f) => f.id)).toEqual([original.id]);
  });

  it('si la anula entera, la original deja de estar pendiente y no cuenta como cobrada', () => {
    const original = factura({ totalFactura: 363 });
    const rect = factura({ totalFactura: -363, facturaOriginalId: original.id });
    const r = resumir([original, rect]);
    expect(r.pendientes.numero).toBe(0);
    expect(r.cobradas.numero).toBe(0);
  });

  it('con cobros parciales, lo pendiente no baja de cero', () => {
    const original = factura({ totalFactura: 1210 });
    const rect = factura({ totalFactura: -1210, facturaOriginalId: original.id });
    expect(resumir([original, rect], { [original.id]: 500 }).pendientes.numero).toBe(0);
  });

  it('sobre una factura ya cobrada no es pendiente (el abono se debe al cliente); si la anula entera, tampoco es cobrada', () => {
    const original = factura({ totalFactura: 1210, estado: 'PAID' });
    const otra = factura({ totalFactura: 100 });
    const rect = factura({ totalFactura: -1210, facturaOriginalId: original.id });
    const r = resumir([original, otra, rect], { [original.id]: 1210 });
    expect(r.pendientes).toEqual({ numero: 1, importe: 100 });
    expect(r.cobradas).toEqual({ numero: 0, importe: 0 });
  });

  it('cobrada y luego rectificada en parte: cobrada por lo neto', () => {
    const original = factura({ totalFactura: 1000, estado: 'PAID' });
    const rect = factura({ totalFactura: -200, facturaOriginalId: original.id });
    const r = resumir([original, rect], { [original.id]: 1000 });
    expect(r.pendientes.numero).toBe(0);
    expect(r.cobradas).toEqual({ numero: 1, importe: 800 });
  });

  it('rectificada en parte y cobrado el resto: cobrada por lo neto', () => {
    const original = factura({ totalFactura: 1000 });
    const rect = factura({ totalFactura: -200, facturaOriginalId: original.id });
    const r = resumir([original, rect], { [original.id]: 800 });
    expect(r.pendientes).toEqual({ numero: 0, importe: 0 });
    expect(r.parcialmenteCobradas.numero).toBe(0);
    expect(r.cobradas).toEqual({ numero: 1, importe: 800 });
  });

  it('con un cobro parcial y una rectificativa, la fila cuadra: total - cobrado - abonado = pendiente', () => {
    const original = factura({ totalFactura: 1000 });
    const rect = factura({ totalFactura: -200, facturaOriginalId: original.id });
    const r = resumir([original, rect], { [original.id]: 300 });
    expect(r.proximas).toHaveLength(1);
    expect(r.proximas[0]).toMatchObject({ total: 1000, cobrado: 300, abonado: 200, pendiente: 500 });
    expect(resumir([factura({ totalFactura: 50 })]).proximas[0].abonado).toBe(0);
  });

  it('una rectificativa sin factura original no resta de nadie', () => {
    const otra = factura({ totalFactura: 100 });
    const suelta = factura({ totalFactura: -50 });
    expect(resumir([otra, suelta]).pendientes).toEqual({ numero: 1, importe: 100 });
  });

  it('una rectificativa en positivo se cobra como una factura mas', () => {
    const original = factura({ totalFactura: 100, estado: 'PAID' });
    const masImporte = factura({ totalFactura: 21, facturaOriginalId: original.id, tipoRectificativa: 'I' });
    expect(resumir([original, masImporte], { [original.id]: 100 }).pendientes).toEqual({ numero: 1, importe: 21 });
  });
});

describe('rectificativas por sustitucion (S)', () => {
  it('la sustituta ocupa el lugar de la original: no se suman las dos', () => {
    const original = factura({ totalFactura: 1000 });
    const sustituta = factura({ totalFactura: 1100, facturaOriginalId: original.id, tipoRectificativa: 'S' });
    const r = resumir([original, sustituta]);
    expect(r.pendientes).toEqual({ numero: 1, importe: 1100 });
    expect(r.proximas.map((f) => f.id)).toEqual([sustituta.id]);
  });

  it('lo cobrado a la original se descuenta de la sustituta', () => {
    const original = factura({ totalFactura: 1000 });
    const sustituta = factura({ totalFactura: 1100, facturaOriginalId: original.id, tipoRectificativa: 'S' });
    const r = resumir([original, sustituta], { [original.id]: 300 });
    expect(r.pendientes).toEqual({ numero: 1, importe: 800 });
    expect(r.proximas[0]).toMatchObject({ id: sustituta.id, total: 1100, cobrado: 300, abonado: 0, pendiente: 800 });
    expect(r.parcialmenteCobradas.numero).toBe(1);
  });

  it('una original cobrada a mano cuenta como cobrada para la sustituta', () => {
    const original = factura({ totalFactura: 1000, estado: 'PAID' });
    const sustituta = factura({ totalFactura: 1100, facturaOriginalId: original.id, tipoRectificativa: 'S' });
    expect(resumir([original, sustituta]).pendientes).toEqual({ numero: 1, importe: 100 });
  });

  it('si lo cobrado a la original ya la cubre, la cobrada es la sustituta (la original no cuenta)', () => {
    const original = factura({ totalFactura: 1000 });
    const sustituta = factura({ totalFactura: 900, facturaOriginalId: original.id, tipoRectificativa: 'S' });
    const r = resumir([original, sustituta], { [original.id]: 1000 });
    expect(r.pendientes.numero).toBe(0);
    expect(r.cobradas).toEqual({ numero: 1, importe: 900 });
  });

  it('en una cadena de sustituciones solo cuenta la ultima', () => {
    const f1 = factura({ totalFactura: 1000 });
    const s1 = factura({ totalFactura: 1100, facturaOriginalId: f1.id, tipoRectificativa: 'S', fechaEmision: '2026-03-02' });
    const s2 = factura({ totalFactura: 1200, facturaOriginalId: s1.id, tipoRectificativa: 'S', fechaEmision: '2026-03-03' });
    const r = resumir([f1, s1, s2], { [f1.id]: 200 });
    expect(r.pendientes).toEqual({ numero: 1, importe: 1000 });
    expect(r.proximas[0]).toMatchObject({ id: s2.id, cobrado: 200 });
  });
});

describe('cobros con fecha posterior a hoy', () => {
  it('no restan de lo pendiente hasta su fecha, aunque la factura figure como cobrada', () => {
    const remesa = factura({ totalFactura: 1000, estado: 'PAID', fechaVencimiento: '2026-11-30' });
    const r = resumirCobrosClientes([remesa], new Map([[remesa.id, 1000]]), {
      anio: 2026,
      hoy: HOY,
      cobradoEnElAnio: 0,
      cobradoHastaHoy: new Map(),
    });
    expect(r.pendientes).toEqual({ numero: 1, importe: 1000 });
    expect(r.proximas[0]).toMatchObject({ cobrado: 0, pendiente: 1000 });
    expect(r.cobradas.numero).toBe(0);
  });

  it('una cobrada a mano (sin ningun cobro) sigue contando como cobrada', () => {
    const aMano = factura({ totalFactura: 50, estado: 'PAID' });
    const r = resumirCobrosClientes([aMano], new Map(), { anio: 2026, hoy: HOY, cobradoEnElAnio: 0, cobradoHastaHoy: new Map() });
    expect(r.pendientes.numero).toBe(0);
    expect(r.cobradas).toEqual({ numero: 1, importe: 50 });
  });

  it('un cobro con fecha de hoy o anterior si resta', () => {
    const f = factura({ totalFactura: 1000 });
    const r = resumirCobrosClientes([f], new Map([[f.id, 1000]]), {
      anio: 2026,
      hoy: HOY,
      cobradoEnElAnio: 0,
      cobradoHastaHoy: new Map([[f.id, 400]]),
    });
    expect(r.proximas[0]).toMatchObject({ cobrado: 400, pendiente: 600 });
  });
});

describe('hoy en hora peninsular', () => {
  it('entre las 00:00 y las 02:00 de verano ya es el dia siguiente', () => {
    expect(hoyEspana(new Date('2026-10-14T23:00:00Z'))).toBe('2026-10-15'); // 01:00 del 15/10 en Madrid
    expect(hoyEspana(new Date('2026-10-14T21:59:00Z'))).toBe('2026-10-14');
  });

  it('el año cambia a medianoche peninsular, no a la de UTC', () => {
    expect(hoyEspana(new Date('2026-12-31T23:30:00Z'))).toBe('2027-01-01'); // 00:30 del 01/01 en Madrid
    expect(anioEspana(new Date('2026-12-31T23:30:00Z'))).toBe(2027);
    expect(anioEspana(new Date('2026-12-31T22:59:00Z'))).toBe(2026);
  });
});

describe('proximas', () => {
  it('hasta 8, primero las que vencen antes (las vencidas, las primeras)', () => {
    const facturas = Array.from({ length: 10 }, (_, i) =>
      factura({ totalFactura: 10 + i, fechaVencimiento: `2026-${String(12 - i).padStart(2, '0')}-01` }),
    );
    const r = resumir(facturas);
    expect(r.pendientes.numero).toBe(10);
    expect(r.proximas).toHaveLength(8);
    expect(r.proximas.map((f) => f.fechaVencimiento)).toEqual([...r.proximas.map((f) => f.fechaVencimiento)].sort());
    expect(r.proximas[0]).toMatchObject({ fechaVencimiento: '2026-03-01', vencida: true });
  });

  it('documenta el criterio en la respuesta', () => {
    const r = resumir([]);
    expect(r.criterio.pendientes).toMatch(/cualquier año/);
    expect(r.criterio.rectificativas).toMatch(/resta/);
    expect(r).toMatchObject({ anio: 2026, hoy: HOY, proximas: [] });
  });
});

describe('rectificativas con enlaces (varias originales, sustituta, periodo)', () => {
  it('un abono de varias facturas resta de cada una su parte', () => {
    const a = factura({ totalFactura: 1210 });
    const b = factura({ totalFactura: 605 });
    const abono = factura({ totalFactura: -181.5, tipoRectificativa: 'I', partes: [{ originalId: a.id, total: -121 }, { originalId: b.id, total: -60.5 }] });
    const r = resumir([a, b, abono]);
    expect(r.proximas.find((f) => f.id === a.id)).toMatchObject({ abonado: 121, pendiente: 1089 });
    expect(r.proximas.find((f) => f.id === b.id)).toMatchObject({ abonado: 60.5, pendiente: 544.5 });
    expect(r.pendientes).toEqual({ numero: 2, importe: 1633.5 });
  });

  it('lo devuelto al cliente ya no resta: cada parte en proporción a lo que queda del abono', () => {
    const a = factura({ totalFactura: 1000 });
    const b = factura({ totalFactura: 1000 });
    const abono = factura({ totalFactura: -200, tipoRectificativa: 'I', partes: [{ originalId: a.id, total: -100 }, { originalId: b.id, total: -100 }] });
    // Se le devolvieron 100 al cliente (cobro en negativo del abono).
    const r = resumir([a, b, abono], { [abono.id]: -100 });
    expect(r.proximas.find((f) => f.id === a.id)?.pendiente).toBe(950);
    expect(r.proximas.find((f) => f.id === b.id)?.pendiente).toBe(950);
  });

  it('tras una sustitución, el abono de la original resta de la sustituta', () => {
    const original = factura({ totalFactura: 1210 });
    const sustituta = factura({ totalFactura: 968, facturaOriginalId: original.id, tipoRectificativa: 'S', partes: [{ originalId: original.id, total: -242 }] });
    const abono = factura({ totalFactura: -121, tipoRectificativa: 'I', partes: [{ originalId: original.id, total: -121 }] });
    const r = resumir([original, sustituta, abono]);
    expect(r.pendientes).toEqual({ numero: 1, importe: 847 });
    expect(r.proximas[0]).toMatchObject({ id: sustituta.id, abonado: 121 });
  });

  it('el abono de un periodo (rappel) o de una factura de fuera no resta de ninguna factura', () => {
    const a = factura({ totalFactura: 1000 });
    const rappel = factura({ totalFactura: -50, tipoRectificativa: 'I', partes: [{ originalId: null, total: -50 }] });
    const deFuera = factura({ totalFactura: -30, tipoRectificativa: 'I', partes: [{ originalId: null, total: -30 }] });
    expect(resumir([a, rappel, deFuera]).pendientes).toEqual({ numero: 1, importe: 1000 });
  });
});

describe('sustituta que nace cobrada (PAID sin cobros propios)', () => {
  const O = () => factura({ totalFactura: 1210, estado: 'PAID' });
  const S = (o: FacturaVentaCobro, total = 1210) => factura({ totalFactura: total, estado: 'PAID', tipoRectificativa: 'S', facturaOriginalId: o.id });
  const mapa = (d: Record<string, number>) => new Map(Object.entries(d));

  it('si el cobro de la original tiene fecha futura, hoy sigue pendiente', () => {
    const o = O();
    const s = S(o);
    expect(cobrosDeVentas([o, s], mapa({ [o.id]: 1210 }), new Map()).get(s.id)).toMatchObject({ cobrado: 0, pendiente: 121000 });
  });

  it('cadena de sustituciones: el cobro de la primera cuenta una vez', () => {
    const o = O();
    const s1 = S(o);
    const s2 = S(s1, 968);
    expect(cobrosDeVentas([o, s1, s2], mapa({ [o.id]: 1210 })).get(s2.id)).toMatchObject({ cobrado: 121000, pendiente: 0 });
  });

  it('marcada cobrada a mano de verdad (la original, a medias): cobrada entera, sin sumar de más', () => {
    const o = { ...O(), estado: 'PENDING' };
    const s = S(o, 968);
    expect(cobrosDeVentas([o, s], mapa({ [o.id]: 500 })).get(s.id)).toMatchObject({ cobrado: 96800, pendiente: 0 });
  });
});
