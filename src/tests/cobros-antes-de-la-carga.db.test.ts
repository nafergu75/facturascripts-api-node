/**
 * Facturas de la app del año que llevo la gestoria (2025, apertura del 1-1-2026) que se cobraron o
 * pagaron en la app en 2026 ANTES de traer la carga: su pendiente entra entero (la gestoria no sabe
 * nada de 2026), pero lo ya cobrado o pagado en la factura cuenta en el. No se cobra ni se paga dos
 * veces y el mayor cuadra. Necesita MySQL.
 */
import { describe, it, expect, beforeAll, jest } from '@jest/globals';
import { prisma } from '../config/database';
import { incomeInvoicesService } from '../services/income-invoices.service';
import { anularCobroFactura, listarCobros, registrarCobroFactura } from '../services/cobrosPagos.service';
import { cobrosDelCliente } from '../services/fichaCliente.service';
import { pendientesSegunFacturas } from '../services/informesContables.service';
import { anularLiquidacion, detallePartida, liquidarPartida, listarPartidas, partidasConMovimientos, recalcularEstadoPartidas, resumenPendiente } from '../services/arranque/partidas.service';
import { aFavorDeAbonos } from '../services/rectificativasVenta.service';
import { propuestasDeMovimiento } from '../services/conciliacionAsiento.service';
import { anularCompensacion, aplicarAbono } from '../services/compensacionesGasto.service';
import { registrarGasto } from '../services/expense-invoices.service';
import { AccountingEngineController } from '../controllers/accounting-engine.controller';
import { asegurarPlanContableEmpresa } from '../services/chart-of-accounts.service';
import { hoyEspana } from '../utils/fechas';
import { AJUSTES_A, CLIENTES_A, ficherosEmpresaA, PROVEEDORES_A } from './fixtures/arranque/generar';
import { empresaDePrueba, traerCarga } from './fixtures/arranque/importar';

const E = `antes-carga-${Date.now()}`;
let carga = '';
let n = 0;

const linea = (precioUnitario: number, cantidad = 1) => ({ descripcion: 'Servicio', cantidad, precioUnitario, tipoIva: 21 });
/** NIF de sociedad valido (B + 7 cifras + control). */
const nif = (i: number) => {
  const d = String(7_100_000 + i);
  const suma = [...d].reduce((s, x, k) => s + (k % 2 ? Number(x) : [...String(Number(x) * 2)].reduce((a, y) => a + Number(y), 0)), 0);
  return `B${d}${(10 - (suma % 10)) % 10}`;
};
/** Los asientos de la app de 2025, retirados: es lo que hace la carga al traer ese año de la gestoria. */
const retirar2025 = () =>
  prisma.journalEntry.updateMany({ where: { companyId: E, estado: 'POSTED', fecha: { lt: new Date('2026-01-01T00:00:00Z') } }, data: { estado: 'SUSTITUIDO' } });
const en2025 = async <T>(hacer: () => Promise<T>): Promise<T> => {
  await prisma.fiscalYear.updateMany({ where: { companyId: E }, data: { llevanza: 'APP' } });
  try {
    return await hacer();
  } finally {
    await prisma.fiscalYear.updateMany({ where: { companyId: E }, data: { llevanza: 'EXTERNA' } });
    await retirar2025();
  }
};
const cent = (x: unknown) => Math.round(Number(x ?? 0) * 100);

// ------------------------------- Ventas

const nuevoCliente = async () => {
  n += 1;
  return (await prisma.customer.create({ data: { companyId: E, nombreFiscal: `Cliente ${n} SL`, nifCif: nif(n), subcuenta430: `4300003${String(n).padStart(3, '0')}` } })).id;
};
const emitir = async (customerId: string, base = 1000) =>
  (await en2025(() => incomeInvoicesService.crearIngreso({ companyId: E, customer: { id: customerId }, fechaEmision: '2025-06-02', fechaVencimiento: '2099-12-31', lineas: [linea(base)] }))).id;
const cobrar = (id: string, fecha = '2026-01-15', importe?: number) => registrarCobroFactura(E, 'INGRESO', id, { fecha, caja: true, ...(importe !== undefined ? { importe } : {}) });
/** La carga, que llega despues: trae lo que quedaba a 31-12. */
const llegaPendiente = async (customerId: string, importePendiente: number, incomeInvoiceId?: string, numero = '') => {
  const c = await prisma.customer.findUniqueOrThrow({ where: { id: customerId } });
  const p = await prisma.partidaPendiente.create({
    data: { companyId: E, cargaId: carga, tipo: 'COBRO', subcuenta: c.subcuenta430!, customerId, numeroDocumento: `F-${c.subcuenta430}-${importePendiente}-${incomeInvoiceId ?? numero}`, fechaDocumento: '2025-06-02', importePendiente, incomeInvoiceId },
  });
  return p.id;
};
const contabilizar = async ({ id }: { id: string }) => {
  const { journalEntryId } = await new AccountingEngineController().contabilizarFacturaIngreso(E, id, 'AUTO');
  await prisma.journalEntry.update({ where: { id: journalEntryId }, data: { estado: 'POSTED' } });
  return id;
};
const abonar = async (id: string, base = 100) => contabilizar(await incomeInvoicesService.crearRectificativa(E, id, { motivo: 'Descuento', lineas: [linea(base, -1)] }));
/** Un abono de varias facturas, con lo que rebaja (sin IVA) de cada una; con importes negativos, una que las sube. */
const abonarVarias = async (customerId: string, ids: string[], bases: number[], motivo = 'DESCUENTO') =>
  contabilizar(
    await incomeInvoicesService.crearIngreso({
      companyId: E, customer: { id: customerId }, lineas: [linea(-bases.reduce((s, b) => s + b, 0))],
      rectificativa: { forma: 'I', motivo, explicacion: 'Descuento', originales: ids.map((id, i) => ({ id, base: -bases[i], cuota: Math.round(-bases[i] * 21) / 100 })) },
    } as unknown as Parameters<typeof incomeInvoicesService.crearIngreso>[0]),
  );
const sustituir = async (id: string, base: number) => contabilizar(await incomeInvoicesService.crearRectificativa(E, id, { motivo: 'Precio mal', tipoRectificativa: 'S', lineas: [linea(base)] }));
const fechar = async (id: string, fecha: string) => {
  await prisma.journalEntry.updateMany({ where: { companyId: E, invoiceId: id }, data: { fecha: new Date(`${fecha}T00:00:00Z`) } });
  await prisma.incomeInvoice.update({ where: { id }, data: { fechaEmision: fecha } });
  await retirar2025();
  return id;
};
/** Rectificativa de 2025 que sube la factura 121 euros. */
const sube25 = async (id: string) => fechar(await contabilizar(await incomeInvoicesService.crearRectificativa(E, id, { motivo: 'Precio', lineas: [linea(100)] })), '2025-12-01');
const anular = async (invoiceId: string, tipo: 'INGRESO' | 'GASTO' = 'INGRESO') => {
  const pago = await prisma.invoicePayment.findFirstOrThrow({ where: { companyId: E, invoiceType: tipo, invoiceId, estado: 'ACTIVO' }, orderBy: { fecha: 'asc' } });
  return anularCobroFactura(E, tipo, invoiceId, pago.id, { fecha: hoyEspana() });
};
const queda = async (id: string) => (await detallePartida(E, id, ['COBRO', 'PAGO'])).pendiente;
const pagarPartida = (id: string, importe?: number) => liquidarPartida(E, id, { caja: true, ...(importe !== undefined ? { importe } : {}) }, 'u');
const ficha = async (c: string) => {
  const { totales, aFavor } = await cobrosDelCliente(E, c);
  return { pendiente: totales.pendiente, aFavor };
};
/** Mayor del cliente o del proveedor: el saldo contable (apertura mas asientos de 2026) y lo pendiente segun las facturas. */
const mayor = async (tercero: string, tipo: 'clientes' | 'proveedores' = 'clientes', hasta = hoyEspana()) => {
  const venta = tipo === 'clientes';
  const cuenta = venta
    ? (await prisma.customer.findUniqueOrThrow({ where: { id: tercero } })).subcuenta430!
    : (await prisma.supplier.findUniqueOrThrow({ where: { id: tercero } })).subcuenta400!;
  const apertura = (await prisma.partidaPendiente.findMany({ where: { companyId: E, ...(venta ? { customerId: tercero } : { supplierId: tercero }) } })).reduce((s, p) => s + cent(p.importePendiente), 0);
  const lineas = await prisma.journalEntryLine.findMany({
    where: { companyId: E, accountCode: cuenta, entry: { estado: 'POSTED', fecha: { gte: new Date('2026-01-01T00:00:00Z'), lte: new Date(`${hasta}T00:00:00Z`) } } },
    select: { debe: true, haber: true },
  });
  const saldo = lineas.reduce((s, l) => s + (venta ? 1 : -1) * (cent(l.debe) - cent(l.haber)), apertura) / 100;
  const pendiente = (await pendientesSegunFacturas(E, tipo, hasta, { conPartidas: true })).filter((f) => f.terceroId === tercero).reduce((s, f) => s + cent(f.importePendiente), 0) / 100;
  return { saldo, pendiente };
};

/** Con que facturas se propone casar un movimiento del banco. */
let banco = '';
const propuestas = async (importe: number) => {
  banco ||= (await prisma.bankAccount.create({ data: { companyId: E, iban: 'ES9121000418450200051332', bancoNombre: 'Banco', subcuentaCodigo: '5720001', activa: true } as never })).id;
  const mv = await prisma.bankMovement.create({ data: { companyId: E, cuentaBancariaId: banco, fecha: hoyEspana(), concepto: 'TRANSFERENCIA', importe, conciliado: false, origen: 'MANUAL' } as never });
  return (await propuestasDeMovimiento(E, mv.id)).facturas.map((x) => x.id);
};

beforeAll(async () => {
  await prisma.company.create({ data: { id: E, name: 'Antes de la Carga SL', fsBaseUrl: 'http://localhost', fsApiKeyEnc: 'k' } });
  await prisma.legalConfig.create({ data: { companyId: E, denominacion: 'Antes de la Carga SL', nif: 'B40000005' } });
  await prisma.ajustesFiscales.create({ data: { companyId: E, inicioEnApp: '2026-01-01' } });
  await asegurarPlanContableEmpresa(E);
  await prisma.fiscalYear.create({ data: { companyId: E, label: '2025', fechaInicio: '2025-01-01', fechaFin: '2025-12-31', llevanza: 'EXTERNA' } });
  carga = (await prisma.cargaArranque.create({ data: { companyId: E, ejercicio: 2026, version: 1, tipo: 'PROVISIONAL', estado: 'CONFIRMADA', ficheros: [], resumen: { confirmacion: { corte: '2025-12-31' } }, createdBy: 'test' } })).id;
}, 60_000);

describe('una venta de 2025 cobrada en la app antes de la carga', () => {
  it('cobrada entera: su pendiente ya está saldado y no se cobra otra vez', async () => {
    const c = await nuevoCliente();
    const f = await emitir(c);
    await cobrar(f);
    const p = await llegaPendiente(c, 1210, f);
    expect(await detallePartida(E, p, ['COBRO'])).toMatchObject({ importeInicial: 1210, liquidado: 1210, enFactura: 1210, compensado: 0, pendiente: 0, liquidaciones: [] });
    await expect(pagarPartida(p)).rejects.toMatchObject({ statusCode: 409 });
    expect(await listarCobros(E, 'INGRESO', f)).toMatchObject({ importePendiente: 0, estado: 'PAID' });
    expect(await ficha(c)).toEqual({ pendiente: 0, aFavor: 0 });
    expect(await mayor(c)).toEqual({ saldo: 0, pendiente: 0 });
    // Antes del cobro se debía entera.
    expect(await mayor(c, 'clientes', '2026-01-10')).toEqual({ saldo: 1210, pendiente: 1210 });
    // Es un cobro de la factura, no del pendiente: no impide repetir ni deshacer la carga.
    expect((await partidasConMovimientos(prisma, E, [p])).size).toBe(0);
  });

  it('cobrada en parte: solo se cobra lo que falta, y al anular el cobro vuelve a deberse', async () => {
    const c = await nuevoCliente();
    const f = await emitir(c);
    await cobrar(f, '2026-01-15', 500);
    const p = await llegaPendiente(c, 1210, f);
    expect(await queda(p)).toBe(710);
    await expect(pagarPartida(p, 1210)).rejects.toMatchObject({ statusCode: 400 });
    await pagarPartida(p, 700);
    expect(await mayor(c)).toEqual({ saldo: 10, pendiente: 10 });
    await pagarPartida(p);
    expect(await detallePartida(E, p, ['COBRO'])).toMatchObject({ pendiente: 0, estado: 'LIQUIDADA' });
    await anular(f);
    expect(await detallePartida(E, p, ['COBRO'])).toMatchObject({ pendiente: 500, estado: 'PARCIAL', enFactura: 0 });
    expect(await ficha(c)).toEqual({ pendiente: 500, aFavor: 0 });
    expect(await mayor(c)).toEqual({ saldo: 500, pendiente: 500 });
    // Se cobra en el pendiente: la factura no lo deja.
    await expect(cobrar(f, hoyEspana())).rejects.toMatchObject({ statusCode: 409 });
    await pagarPartida(p);
    expect(await mayor(c)).toEqual({ saldo: 0, pendiente: 0 });
  });

  it('con un cobro de 2025 que el banco devuelve después: se debe solo ese recibo', async () => {
    const c = await nuevoCliente();
    const f = await emitir(c);
    await en2025(() => cobrar(f, '2025-06-03', 500));
    await cobrar(f, '2026-01-15', 710);
    const p = await llegaPendiente(c, 710, f);
    expect(await queda(p)).toBe(0);
    expect(await mayor(c)).toEqual({ saldo: 0, pendiente: 0 });
    await anular(f);
    const r = await listarCobros(E, 'INGRESO', f);
    expect(r.importePendiente).toBe(500);
    expect((await queda(p)) + r.enPendienteDeGestoria!.cobrableAqui).toBe(500);
    expect(await mayor(c)).toEqual({ saldo: 500, pendiente: 500 });
  });

  it('un recibo de 2025 devuelto y cobrado otra vez antes de la carga no salda el resto', async () => {
    const c = await nuevoCliente();
    const f = await emitir(c);
    await en2025(() => cobrar(f, '2025-06-03', 500));
    await anular(f);
    await cobrar(f, hoyEspana(), 500);
    const p = await llegaPendiente(c, 710, f);
    expect(await queda(p)).toBe(710);
    expect(await mayor(c)).toEqual({ saldo: 710, pendiente: 710 });
  });

  it('un cobro de 2025 que la gestoría no contó, anulado y repetido en 2026: no se debe nada', async () => {
    const c = await nuevoCliente();
    const f = await emitir(c);
    await en2025(() => cobrar(f, '2025-06-03'));
    await anular(f);
    await cobrar(f, hoyEspana());
    const p = await llegaPendiente(c, 1210, f);
    expect(await queda(p)).toBe(0);
    expect(await ficha(c)).toEqual({ pendiente: 0, aFavor: 0 });
  });

  it('con un abono de 2026: lo que ya no cabe en el pendiente queda a favor del cliente', async () => {
    const c = await nuevoCliente();
    const f = await emitir(c);
    await cobrar(f);
    const a = await abonar(f);
    const p = await llegaPendiente(c, 1210, f);
    expect(await queda(p)).toBe(0);
    expect((await aFavorDeAbonos(prisma, E, [a])).get(a)).toBe(121);
    expect(await ficha(c)).toEqual({ pendiente: 0, aFavor: 121 });
    expect(await mayor(c)).toEqual({ saldo: -121, pendiente: -121 });
    await cobrar(a, hoyEspana());
    expect(await mayor(c)).toEqual({ saldo: 0, pendiente: 0 });
  });

  it('sustituida en 2026: por más, se debe la diferencia; por menos, sobra', async () => {
    const c = await nuevoCliente();
    const f = await emitir(c);
    await cobrar(f);
    const s = await sustituir(f, 1300);
    const p = await llegaPendiente(c, 1210, f);
    expect(await queda(p)).toBe(0);
    expect(await listarCobros(E, 'INGRESO', s)).toMatchObject({ importePendiente: 363, enPendienteDeGestoria: { importe: 0, cobrableAqui: 363 } });
    expect(await mayor(c)).toEqual({ saldo: 363, pendiente: 363 });
    await cobrar(s, hoyEspana());
    expect(await queda(p)).toBe(0);
    expect(await mayor(c)).toEqual({ saldo: 0, pendiente: 0 });

    const d = await nuevoCliente();
    const g = await emitir(d);
    await cobrar(g);
    await sustituir(g, 900);
    const q = await llegaPendiente(d, 1210, g);
    expect(await queda(q)).toBe(0);
    expect(await mayor(d)).toEqual({ saldo: -121, pendiente: -121 });
  });

  it('cobrada en la sustituta de 2026: lo que sube es suyo y lo demás salda el pendiente', async () => {
    const c = await nuevoCliente();
    const f = await emitir(c);
    const s = await sustituir(f, 1300);
    await cobrar(s, hoyEspana(), 563);
    const p = await llegaPendiente(c, 1210, f);
    expect(await queda(p)).toBe(1010);
    expect(await listarCobros(E, 'INGRESO', s)).toMatchObject({ importePendiente: 1010, enPendienteDeGestoria: { importe: 1010, cobrableAqui: 0 } });
    expect(await mayor(c)).toEqual({ saldo: 1010, pendiente: 1010 });
    await pagarPartida(p);
    expect(await mayor(c)).toEqual({ saldo: 0, pendiente: 0 });
  });

  it('un abono de 2025 ya devuelto en enero no se devuelve otra vez, a su nombre o al de la factura', async () => {
    for (const aNombreDe of ['abono', 'factura']) {
      const c = await nuevoCliente();
      const f = await emitir(c);
      await en2025(() => cobrar(f, '2025-06-03'));
      const a = await fechar(await abonar(f), '2025-12-01');
      await cobrar(a, '2026-01-15', 50);
      const p = await llegaPendiente(c, -121, aNombreDe === 'abono' ? a : f);
      expect(await queda(p)).toBe(-71);
      expect(await mayor(c)).toEqual({ saldo: -71, pendiente: -71 });
      await expect(pagarPartida(p, -121)).rejects.toMatchObject({ statusCode: 400 });
      await pagarPartida(p);
      expect(await mayor(c)).toEqual({ saldo: 0, pendiente: 0 });
      expect((await aFavorDeAbonos(prisma, E, [a])).get(a)).toBe(0);
    }
  });

  it('dos abonos de 2025, uno a nombre de la factura y otro con su pendiente: cada uno por su lado', async () => {
    const c = await nuevoCliente();
    const f = await emitir(c);
    await en2025(() => cobrar(f, '2025-06-03'));
    await fechar(await abonar(f), '2025-11-01');
    const a2 = await fechar(await abonar(f), '2025-12-01');
    await cobrar(a2, '2026-01-15');
    const antes = await resumenPendiente(E);
    const p = await llegaPendiente(c, -121, f);
    const p2 = await llegaPendiente(c, -121, a2);
    await prisma.$transaction((tx) => recalcularEstadoPartidas(tx, E, [p, p2]));
    const { partidas } = await listarPartidas(E, { tipos: ['COBRO'], tercero: c });
    expect(partidas.map((x) => [x.id, x.pendiente])).toEqual(expect.arrayContaining([[p, -121], [p2, 0]]));
    expect([await queda(p), await queda(p2)]).toEqual([-121, 0]);
    expect(Math.round(((await resumenPendiente(E)).cobros.pendiente - antes.cobros.pendiente) * 100)).toBe(-12_100);
    expect(await mayor(c)).toEqual({ saldo: -121, pendiente: -121 });
    // El segundo ya está devuelto; el primero, todavía no.
    await expect(pagarPartida(p2)).rejects.toMatchObject({ statusCode: 409 });
    await pagarPartida(p);
    expect(await mayor(c)).toEqual({ saldo: 0, pendiente: 0 });
  });

  it('un abono de 2025 de dos facturas devuelto en enero: baja lo que haya a favor, en la que esté', async () => {
    // Lo que rebaja a cada una y lo que la gestoría dejó en cada una (cobrada la primera, y la segunda o no).
    for (const { bases, pendientes, cobradas } of [
      { bases: [100, 100], pendientes: [-121, 1089], cobradas: 1 },
      { bases: [60, 40], pendientes: [-121, null], cobradas: 2 },
      { bases: [60, 40], pendientes: [-72.6, -48.4], cobradas: 2 },
    ]) {
      const c = await nuevoCliente();
      const fs = [await emitir(c), await emitir(c)];
      for (const f of fs.slice(0, cobradas)) await en2025(() => cobrar(f, '2025-06-03'));
      const a = await fechar(await abonarVarias(c, fs, bases), '2025-12-01');
      await cobrar(a, '2026-01-15', 121);
      const ps: string[] = [];
      for (const [i, x] of pendientes.entries()) if (x !== null) ps.push(await llegaPendiente(c, x, fs[i]));
      const esperado = pendientes.filter((x) => x !== null).map((x) => Math.max(0, x!));
      expect(await Promise.all(ps.map(queda))).toEqual(esperado);
      const { partidas } = await listarPartidas(E, { tipos: ['COBRO'], tercero: c });
      expect(ps.map((id) => partidas.find((x) => x.id === id)!.pendiente)).toEqual(esperado);
      const saldo = esperado.reduce((s, x) => s + x, 0);
      expect(await mayor(c)).toEqual({ saldo, pendiente: saldo });
      await expect(pagarPartida(ps[0])).rejects.toMatchObject({ statusCode: 409 });
      // No queda nada por devolver del abono; si se anula la devolución, vuelve a deberse en las mismas.
      await expect(cobrar(a, hoyEspana())).rejects.toMatchObject({ statusCode: 400 });
      const estados = async () => (await prisma.partidaPendiente.findMany({ where: { id: { in: ps } }, orderBy: { numeroDocumento: 'asc' } })).map((p) => [cent(p.importePendiente), p.estado]);
      await prisma.partidaPendiente.updateMany({ where: { id: { in: ps } }, data: { estado: 'LIQUIDADA' } });
      await anular(a);
      expect((await estados()).every(([, estado]) => estado === 'PENDIENTE')).toBe(true);
    }
  });

  it('devuelto en enero solo en parte: el resto se devuelve una vez, en la factura que toque', async () => {
    const c = await nuevoCliente();
    const fs = [await emitir(c), await emitir(c)];
    for (const f of fs) await en2025(() => cobrar(f, '2025-06-03'));
    const a = await fechar(await abonarVarias(c, fs, [100, 100]), '2025-12-01');
    await cobrar(a, '2026-01-15', 150);
    const ps = [await llegaPendiente(c, -121, fs[0]), await llegaPendiente(c, -121, fs[1])];
    // Lo mismo de una en una que las dos a la vez.
    const deUnaEnUna = [await queda(ps[0]), await queda(ps[1])];
    const { partidas } = await listarPartidas(E, { tipos: ['COBRO'], tercero: c });
    expect(ps.map((id) => partidas.find((x) => x.id === id)!.pendiente)).toEqual(deUnaEnUna);
    expect(deUnaEnUna[0] + deUnaEnUna[1]).toBe(-92);
    expect(await mayor(c)).toEqual({ saldo: -92, pendiente: -92 });
  });

  it('una rectificativa de 2025 que sube, a nombre de la factura: su cobro de enero también cuenta', async () => {
    const c = await nuevoCliente();
    const f = await emitir(c);
    const r = await fechar(await contabilizar(await incomeInvoicesService.crearRectificativa(E, f, { motivo: 'Precio', lineas: [linea(100)] })), '2025-12-01');
    await cobrar(f);
    await cobrar(r);
    const p = await llegaPendiente(c, 1331, f);
    expect(await queda(p)).toBe(0);
    expect(await mayor(c)).toEqual({ saldo: 0, pendiente: 0 });
    await expect(pagarPartida(p)).rejects.toMatchObject({ statusCode: 409 });
    await prisma.$transaction((tx) => recalcularEstadoPartidas(tx, E, [p]));
    await anular(r);
    expect(await queda(p)).toBe(121);
    expect((await prisma.partidaPendiente.findUniqueOrThrow({ where: { id: p } })).estado).toBe('PARCIAL');
  });

  it('esa rectificativa no se cobra además en ella, y cobrado el pendiente no se debe nada', async () => {
    for (const { cobradoFuera, parcial } of [{ cobradoFuera: 0, parcial: 1300 }, { cobradoFuera: 500, parcial: 800 }]) {
      const c = await nuevoCliente();
      const f = await emitir(c);
      const r = await sube25(f);
      const inicial = 1331 - cobradoFuera;
      const p = await llegaPendiente(c, inicial, f);
      expect(await ficha(c)).toEqual({ pendiente: inicial, aFavor: 0 });
      await expect(cobrar(r, hoyEspana())).rejects.toMatchObject({ statusCode: 409, details: { partidaId: p } });
      await pagarPartida(p, parcial);
      expect(await ficha(c)).toEqual({ pendiente: inicial - parcial, aFavor: 0 });
      expect(await mayor(c)).toEqual({ saldo: inicial - parcial, pendiente: inicial - parcial });
      await pagarPartida(p);
      expect(await ficha(c)).toEqual({ pendiente: 0, aFavor: 0 });
      expect(await mayor(c)).toEqual({ saldo: 0, pendiente: 0 });
      await expect(cobrar(r, hoyEspana())).rejects.toMatchObject({ statusCode: 409 });
      await expect(cobrar(f, hoyEspana())).rejects.toMatchObject({ statusCode: 409 });
    }
  });

  it('una que sube dos facturas, con pendiente en las dos o solo en una: tampoco', async () => {
    for (const pendientes of [[1331, 1331], [1452, null], [null, 1331]]) {
      const c = await nuevoCliente();
      const fs = [await emitir(c), await emitir(c)];
      for (const [i, x] of pendientes.entries()) if (x === null) await en2025(() => cobrar(fs[i], '2025-06-03'));
      const r = await fechar(await abonarVarias(c, fs, [-100, -100], 'CAMBIO_PRECIO'), '2025-12-01');
      const ps: string[] = [];
      for (const [i, x] of pendientes.entries()) if (x !== null) ps.push(await llegaPendiente(c, x, fs[i]));
      let debe = pendientes.reduce<number>((s, x) => s + (x ?? 0), 0);
      expect(await ficha(c)).toEqual({ pendiente: debe, aFavor: 0 });
      for (const p of ps) {
        await expect(cobrar(r, hoyEspana())).rejects.toMatchObject({ statusCode: 409 });
        debe -= await queda(p);
        await pagarPartida(p);
        expect(await ficha(c)).toEqual({ pendiente: debe, aFavor: 0 });
        expect(await mayor(c)).toEqual({ saldo: debe, pendiente: debe });
      }
      expect(debe).toBe(0);
      expect((await listarCobros(E, 'INGRESO', r)).importePendiente).toBe(0);
    }
  });

  it('la rectificativa cobrada en 2025 cuyo recibo se devuelve después se cobra otra vez en ella', async () => {
    const c = await nuevoCliente();
    const f = await emitir(c);
    const r = await sube25(f);
    await en2025(() => cobrar(r, '2025-12-10'));
    const p = await llegaPendiente(c, 1210, f);
    expect(await ficha(c)).toEqual({ pendiente: 1210, aFavor: 0 });
    await anular(r);
    expect(await ficha(c)).toEqual({ pendiente: 1331, aFavor: 0 });
    expect((await mayor(c)).saldo).toBe(1331);
    await cobrar(r, hoyEspana());
    expect(await queda(p)).toBe(1210);
    expect(await ficha(c)).toEqual({ pendiente: 1210, aFavor: 0 });
    expect((await mayor(c)).saldo).toBe(1210);
  });

  it('un recibo de 2025 devuelto, con una rectificativa que sube en el mismo pendiente: se debe lo que dice el mayor', async () => {
    // Devuelto y cobrado otra vez antes de la carga.
    const c = await nuevoCliente();
    const f = await emitir(c);
    await en2025(() => cobrar(f, '2025-06-03', 500));
    await sube25(f);
    await anular(f);
    await cobrar(f, hoyEspana(), 500);
    expect(await queda(await llegaPendiente(c, 831, f))).toBe(831);
    expect(await mayor(c)).toEqual({ saldo: 831, pendiente: 831 });
    expect(await ficha(c)).toEqual({ pendiente: 831, aFavor: 0 });
    // Devuelto después de la carga.
    const d = await nuevoCliente();
    const g = await emitir(d);
    await en2025(() => cobrar(g, '2025-06-03', 1000));
    await sube25(g);
    const q = await llegaPendiente(d, 331, g);
    expect(await ficha(d)).toEqual({ pendiente: 331, aFavor: 0 });
    await anular(g);
    expect(await mayor(d)).toEqual({ saldo: 1331, pendiente: 1331 });
    expect(await ficha(d)).toEqual({ pendiente: 1331, aFavor: 0 });
    // El recibo se cobra en la factura y lo demás, en el pendiente.
    expect((await listarCobros(E, 'INGRESO', g)).enPendienteDeGestoria).toMatchObject({ importe: 331, cobrableAqui: 1000 });
    await cobrar(g, hoyEspana(), 1000);
    expect(await queda(q)).toBe(331);
    await pagarPartida(q);
    expect(await mayor(d)).toEqual({ saldo: 0, pendiente: 0 });
    expect(await ficha(d)).toEqual({ pendiente: 0, aFavor: 0 });
  });

  it('cobrado el pendiente y devuelto después el recibo de 2025: se vuelve a cobrar entero en la factura', async () => {
    for (const parte of [undefined, 50]) {
      const c = await nuevoCliente();
      const f = await emitir(c);
      await en2025(() => cobrar(f, '2025-06-03'));
      const r = await sube25(f);
      const p = await llegaPendiente(c, 121, f);
      await pagarPartida(p, parte);
      await anular(f);
      const debe = 1331 - (parte ?? 121);
      expect(await mayor(c)).toEqual({ saldo: debe, pendiente: debe });
      expect(await ficha(c)).toEqual({ pendiente: debe, aFavor: 0 });
      await cobrar(f, hoyEspana(), 1210);
      if (parte) await pagarPartida(p);
      await expect(cobrar(r, hoyEspana())).rejects.toBeDefined();
      expect(await mayor(c)).toEqual({ saldo: 0, pendiente: 0 });
      expect(await ficha(c)).toEqual({ pendiente: 0, aFavor: 0 });
    }
  });

  it('sube dos facturas, cada parte en su pendiente: cobrado uno y devuelto el recibo de la otra, se cobra entero', async () => {
    const c = await nuevoCliente();
    const [f1, f2] = [await emitir(c), await emitir(c)];
    await en2025(() => cobrar(f1, '2025-06-03', 500));
    await fechar(await abonarVarias(c, [f1, f2], [-100, -100], 'CAMBIO_PRECIO'), '2025-12-01');
    const p = await llegaPendiente(c, 831, f1);
    await pagarPartida(await llegaPendiente(c, 1331, f2));
    await anular(f1);
    expect((await listarCobros(E, 'INGRESO', f1)).enPendienteDeGestoria).toMatchObject({ importe: 831, cobrableAqui: 500 });
    await cobrar(f1, hoyEspana(), 500);
    await pagarPartida(p);
    expect(await mayor(c)).toEqual({ saldo: 0, pendiente: 0 });
    expect(await ficha(c)).toEqual({ pendiente: 0, aFavor: 0 });
  });

  it('sube dos facturas y la gestoría la dejó entera en una: la ficha dice lo que el mayor', async () => {
    for (const [enero, orden] of [[false, 1], [true, 1], [true, -1]] as const) {
      const c = await nuevoCliente();
      const fs = [await emitir(c), await emitir(c)].sort((x, y) => (x < y ? -orden : orden));
      const r = await fechar(await abonarVarias(c, fs, [-100, -100], 'CAMBIO_PRECIO'), '2025-12-01');
      if (enero) await cobrar(r, '2026-01-15');
      const ps = [await llegaPendiente(c, 1452, fs[0]), await llegaPendiente(c, 1210, fs[1])];
      const debe = enero ? 2420 : 2662;
      expect(await mayor(c)).toEqual({ saldo: debe, pendiente: debe });
      expect(await ficha(c)).toEqual({ pendiente: debe, aFavor: 0 });
      for (const p of ps) {
        await pagarPartida(p);
        expect(await ficha(c)).toEqual({ pendiente: p === ps[0] ? 1210 : 0, aFavor: 0 });
      }
      expect(await mayor(c)).toEqual({ saldo: 0, pendiente: 0 });
    }
  });

  it('la que está en el pendiente de su factura no se propone para conciliar, salvo su recibo devuelto', async () => {
    const c = await nuevoCliente();
    const f = await emitir(c);
    const r = await sube25(f);
    const p = await llegaPendiente(c, 1331, f);
    expect(await propuestas(121)).not.toContain(r);
    await pagarPartida(p);
    expect(await propuestas(121)).not.toContain(r);
    const g = await emitir(c);
    const s = await sube25(g);
    await en2025(() => cobrar(s, '2025-12-10'));
    await llegaPendiente(c, 1210, g);
    await anular(s);
    expect(await propuestas(121)).toContain(s);
  });

  it('las propuestas de conciliación no preguntan a la base por cada rectificativa', async () => {
    const consultas = async () => {
      const espias = [jest.spyOn(prisma.incomeInvoice, 'findFirst'), jest.spyOn(prisma.incomeInvoice, 'findMany'), jest.spyOn(prisma.partidaPendiente, 'findMany')];
      await propuestas(121);
      const n = espias.reduce((s, e) => s + e.mock.calls.length, 0);
      for (const e of espias) e.mockRestore();
      return n;
    };
    const c = await nuevoCliente();
    const mas = async () => {
      const f = await emitir(c);
      await sube25(f);
      await llegaPendiente(c, 1331, f);
    };
    await mas();
    const antes = await consultas();
    expect(antes).toBeGreaterThan(0);
    for (let k = 0; k < 3; k++) await mas();
    expect(await consultas()).toBe(antes);
  });

  it('la que sube, cobrada en 2025 sin que la gestoría lo contara y devuelta: no se cobra dos veces', async () => {
    for (const repetida of [true, false]) {
      const c = await nuevoCliente();
      const f = await emitir(c);
      const r = await sube25(f);
      await en2025(() => cobrar(r, '2025-12-10'));
      const p = await llegaPendiente(c, 1331, f);
      expect(await ficha(c)).toEqual({ pendiente: 1331, aFavor: 0 });
      await anular(r);
      if (repetida) await prisma.partidaPendiente.update({ where: { id: p }, data: { estado: 'ANULADA' } });
      if (repetida) await cobrar(r, hoyEspana());
      if (repetida) await prisma.partidaPendiente.update({ where: { id: p }, data: { estado: 'PENDIENTE' } });
      await expect(cobrar(r, hoyEspana())).rejects.toBeDefined();
      expect(await queda(p)).toBe(repetida ? 1210 : 1331);
      expect(await ficha(c)).toEqual({ pendiente: repetida ? 1210 : 1331, aFavor: 0 });
      await pagarPartida(p);
      expect(await ficha(c)).toEqual({ pendiente: 0, aFavor: 0 });
    }
  });

  it('sustituida en 2025, con un cobro de la original que la gestoría no contó: devuelto y cobrado en la sustituta, no se debe', async () => {
    for (const aNombreDe of ['original', 'sustituta']) {
      const c = await nuevoCliente();
      const f = await emitir(c);
      await en2025(() => cobrar(f, '2025-06-03', 500));
      const s = await fechar(await sustituir(f, 900), '2025-12-01');
      await anular(f);
      await cobrar(s, hoyEspana());
      const p = await llegaPendiente(c, 1089, aNombreDe === 'original' ? f : s);
      expect(await queda(p)).toBe(0);
      expect(await ficha(c)).toEqual({ pendiente: 0, aFavor: 0 });
    }
  });

  it('un recibo de una sustituta de 2025 devuelto después, con el resto cobrado en enero: casa con el mayor', async () => {
    const c = await nuevoCliente();
    const f = await emitir(c);
    const s = await fechar(await sustituir(f, 900), '2025-06-20');
    await en2025(() => cobrar(s, '2025-07-03', 500));
    await cobrar(s, '2026-01-15', 589);
    await llegaPendiente(c, 589, s);
    expect(await mayor(c)).toEqual({ saldo: 0, pendiente: 0 });
    await anular(s);
    expect(await mayor(c)).toEqual({ saldo: 500, pendiente: 500 });
  });

  it('un abono contra dos pendientes de fuera de la app: la ficha y la lista dicen lo mismo, y se cobra todo', async () => {
    const c = await nuevoCliente();
    const ps = [await llegaPendiente(c, 1210, undefined, 'F-1'), await llegaPendiente(c, 1210, undefined, 'F-2')].sort();
    const { liquidacion } = await liquidarPartida(E, ps[0], { caja: true, fecha: '2026-02-01' }, 'u');
    const a = await contabilizar(
      await incomeInvoicesService.crearIngreso({
        companyId: E, customer: { id: c }, lineas: [linea(-200)],
        rectificativa: { ticket: false, forma: 'I', motivo: 'DESCUENTO', explicacion: 'Descuento', originales: ps.map((partidaId) => ({ partidaId, base: -100, cuota: -21 })) },
      } as unknown as Parameters<typeof incomeInvoicesService.crearIngreso>[0]),
    );
    await cobrar(a, hoyEspana());
    await anularLiquidacion(E, liquidacion.id, { fecha: hoyEspana() }, 'u');
    const deUnaEnUna = await Promise.all(ps.map(queda));
    const { partidas } = await listarPartidas(E, { tipos: ['COBRO'], tercero: c });
    expect(ps.map((id) => partidas.find((x) => x.id === id)!.pendiente)).toEqual(deUnaEnUna);
    expect(deUnaEnUna[0] + deUnaEnUna[1]).toBe(2299);
    expect(await mayor(c)).toEqual({ saldo: 2299, pendiente: 2299 });
    for (const p of ps) await pagarPartida(p);
    expect(await mayor(c)).toEqual({ saldo: 0, pendiente: 0 });
  });

  it('las listas y los totales de lo pendiente lo descuentan', async () => {
    const antes = await resumenPendiente(E);
    const c = await nuevoCliente();
    const f = await emitir(c);
    await cobrar(f, '2026-01-15', 210);
    await llegaPendiente(c, 1210, f);
    const { partidas } = await listarPartidas(E, { tipos: ['COBRO'], tercero: c });
    expect(partidas).toMatchObject([{ pendiente: 1000, liquidado: 210, enFactura: 210 }]);
    const ahora = await resumenPendiente(E);
    expect(Math.round((ahora.cobros.pendiente - antes.cobros.pendiente) * 100)).toBe(100_000);
  });

  it('un abono de dos facturas, una con una rectificativa que sube en su pendiente: devuelto lo que sobra, no se devuelve otra vez', async () => {
    const c = await nuevoCliente();
    const [f1, f2] = [await emitir(c), await emitir(c)];
    await en2025(() => cobrar(f2, '2025-07-01'));
    await sube25(f2);
    await cobrar(f1);
    const p1 = await llegaPendiente(c, 1210, f1);
    const p2 = await llegaPendiente(c, 121, f2);
    const a = await abonarVarias(c, [f1, f2], [100, 100]);
    expect([await queda(p1), await queda(p2)]).toEqual([0, 0]);
    expect((await aFavorDeAbonos(prisma, E, [a])).get(a)).toBe(121);
    await cobrar(a, hoyEspana());
    // Sale 60.5
    expect((await aFavorDeAbonos(prisma, E, [a])).get(a)).toBe(0);
    await expect(cobrar(a, hoyEspana())).rejects.toMatchObject({ statusCode: 400 });
    expect(await mayor(c)).toEqual({ saldo: 0, pendiente: 0 });
  });

  it('dos rectificativas que suben, una de dos facturas y otra de una: devuelto un recibo, se debe y se cobra todo, se creara antes la que se creara', async () => {
    for (const alReves of [false, true]) {
      const c = await nuevoCliente();
      const [f1, f2] = [await emitir(c), await emitir(c)];
      await en2025(() => cobrar(f1, '2025-07-01'));
      const crear = [
        async () => fechar(await abonarVarias(c, [f1, f2], [-100, -100], 'CAMBIO_PRECIO'), '2025-12-01'),
        () => sube25(f2),
      ];
      if (alReves) crear.reverse();
      for (const hacer of crear) await hacer();
      const ps = [await llegaPendiente(c, 242, f1), await llegaPendiente(c, 1331, f2)];
      await anular(f1);
      // Con alReves = false sale 2662 y 1089
      expect(await ficha(c)).toEqual({ pendiente: 2783, aFavor: 0 });
      expect((await listarCobros(E, 'INGRESO', f1)).enPendienteDeGestoria?.cobrableAqui).toBe(1210);
      for (const p of ps) await pagarPartida(p);
      await cobrar(f1, hoyEspana());
      expect(await mayor(c)).toEqual({ saldo: 0, pendiente: 0 });
    }
  });

  it('un abono contra una factura de la app y un pendiente de fuera: el detalle y la lista dicen lo mismo, y se cobra todo', async () => {
    for (const alReves of [false, true]) {
      const c = await nuevoCliente();
      const f = await emitir(c);
      const ps = [await llegaPendiente(c, 1210, f), await llegaPendiente(c, 1210, undefined, 'F-2')];
      const { liquidacion } = await liquidarPartida(E, ps[0], { caja: true, fecha: '2026-02-01' }, 'u');
      const originales: unknown[] = [{ id: f, base: -100, cuota: -21 }, { partidaId: ps[1], base: -100, cuota: -21 }];
      if (alReves) originales.reverse();
      const a = await contabilizar(
        await incomeInvoicesService.crearIngreso({
          companyId: E, customer: { id: c }, lineas: [linea(-200)],
          rectificativa: { ticket: false, forma: 'I', motivo: 'DESCUENTO', explicacion: 'Descuento', originales },
        } as unknown as Parameters<typeof incomeInvoicesService.crearIngreso>[0]),
      );
      await cobrar(a, hoyEspana());
      await anularLiquidacion(E, liquidacion.id, { fecha: hoyEspana() }, 'u');
      const deUnaEnUna = await Promise.all(ps.map(queda));
      const { partidas } = await listarPartidas(E, { tipos: ['COBRO'], tercero: c });
      // Con alReves = true, el detalle da [1089, 1089] y la lista [1210, 1089]
      expect(deUnaEnUna).toEqual(ps.map((id) => partidas.find((x) => x.id === id)!.pendiente));
      expect(deUnaEnUna[0] + deUnaEnUna[1]).toBe(2299);
      for (const p of ps) await pagarPartida(p);
      expect(await mayor(c)).toEqual({ saldo: 0, pendiente: 0 });
    }
  });

  it('una rectificativa de dos facturas entera en el pendiente de una, y en la otra un cobro que la gestoría no contó: ni de menos ni dos veces', async () => {
    const c = await nuevoCliente();
    const [f1, f2] = [await emitir(c), await emitir(c)];
    await en2025(() => cobrar(f2, '2025-07-01'));
    await fechar(await abonarVarias(c, [f1, f2], [-100, -100], 'CAMBIO_PRECIO'), '2025-12-01');
    const ps = [await llegaPendiente(c, 1452, f1), await llegaPendiente(c, 1210, f2)];
    expect(await Promise.all(ps.map(queda))).toEqual([1452, 1210]);
    // Sale 2541
    expect(await ficha(c)).toEqual({ pendiente: 2662, aFavor: 0 });
    await anular(f2);
    expect(await ficha(c)).toEqual({ pendiente: 2662, aFavor: 0 });
    // Sale 121
    expect((await listarCobros(E, 'INGRESO', f2)).enPendienteDeGestoria?.cobrableAqui).toBe(0);
  });

  it('el cobro de una rectificativa que la gestoría no contó: anulado no se debe dos veces, y devuelto el de la factura se debe entero', async () => {
    const preparar = async () => {
      const c = await nuevoCliente();
      const f = await emitir(c);
      await en2025(() => cobrar(f, '2025-07-01'));
      const r = await sube25(f);
      await en2025(() => cobrar(r, '2025-12-10'));
      const p = await llegaPendiente(c, 121, f);
      expect(await queda(p)).toBe(121);
      return { c, f, r };
    };
    const a = await preparar();
    await anular(a.r);
    // Sale 242, y 121 cobrables en la rectificativa
    expect(await ficha(a.c)).toEqual({ pendiente: 121, aFavor: 0 });
    expect((await listarCobros(E, 'INGRESO', a.r)).enPendienteDeGestoria?.cobrableAqui).toBe(0);
    const b = await preparar();
    await anular(b.f);
    // Sale 1210, y 1089 cobrables en la factura
    expect(await ficha(b.c)).toEqual({ pendiente: 1331, aFavor: 0 });
    expect((await listarCobros(E, 'INGRESO', b.f)).enPendienteDeGestoria?.cobrableAqui).toBe(1210);
  });

  it('dos rectificativas que suben lo mismo, una de dos facturas y otra de una, cada parte en su pendiente: la ficha dice todo lo que se debe', async () => {
    for (const alReves of [false, true]) {
      const c = await nuevoCliente();
      const [f1, f2] = [await emitir(c), await emitir(c)];
      const crear = [
        async () => fechar(await abonarVarias(c, [f1, f2], [-100, -100], 'CAMBIO_PRECIO'), '2025-12-01'),
        () => sube25(f1),
      ];
      if (alReves) crear.reverse();
      for (const hacer of crear) await hacer();
      const ps = [await llegaPendiente(c, 1452, f1), await llegaPendiente(c, 1331, f2)];
      // Sale 2662
      expect(await ficha(c)).toEqual({ pendiente: 2783, aFavor: 0 });
      await pagarPartida(ps[0]);
      // Sale 1210
      expect(await ficha(c)).toEqual({ pendiente: 1331, aFavor: 0 });
      await pagarPartida(ps[1]);
      expect(await ficha(c)).toEqual({ pendiente: 0, aFavor: 0 });
    }
  });

  it('el cobro sin contar de una rectificativa de dos facturas no se achaca a otra de una que sí se contó', async () => {
    for (const [devuelta, antes] of [['deUna', 'deDos'], ['deDos', 'deDos'], ['deUna', 'deUna'], ['deDos', 'deUna']]) {
      const c = await nuevoCliente();
      const [f1, f2] = [await emitir(c), await emitir(c)];
      let s = antes === 'deUna' ? await sube25(f1) : '';
      const r = await fechar(await abonarVarias(c, [f1, f2], [-100, -100], 'CAMBIO_PRECIO'), '2025-12-01');
      s ||= await sube25(f1);
      await en2025(() => cobrar(r, '2025-12-10'));
      await en2025(() => cobrar(s, '2025-12-10'));
      // La gestoría contó el cobro de s y no el de r.
      await llegaPendiente(c, 1331, f1);
      await llegaPendiente(c, 1331, f2);
      expect(await ficha(c)).toEqual({ pendiente: 2662, aFavor: 0 });
      const x = devuelta === 'deUna' ? s : r;
      await anular(x);
      // Sale 2662 con la de una y 2783 con la de dos
      expect(await ficha(c)).toEqual({ pendiente: devuelta === 'deUna' ? 2783 : 2662, aFavor: 0 });
      // Sale 0 con la de una y 121 con la de dos
      expect((await listarCobros(E, 'INGRESO', x)).enPendienteDeGestoria?.cobrableAqui).toBe(devuelta === 'deUna' ? 121 : 0);
    }
  });

  it('un abono de 2025 devuelto en enero y el recibo sin contar de la que sube devuelto por el banco: lo que se debe se puede cobrar', async () => {
    const c = await nuevoCliente();
    const f = await emitir(c);
    await cobrar(f);
    const a = await fechar(await abonar(f, 200), '2025-12-01');
    await cobrar(a, '2026-01-20');
    const r = await sube25(f);
    await en2025(() => cobrar(r, '2025-12-10'));
    // La gestoría no contó el cobro de r: 1210 - 242 + 121.
    const p = await llegaPendiente(c, 1089, f);
    await anular(r);
    expect(await queda(p)).toBe(0);
    expect(await ficha(c)).toEqual({ pendiente: 121, aFavor: 0 });
    // Sale 0
    expect((await listarCobros(E, 'INGRESO', r)).enPendienteDeGestoria?.cobrableAqui).toBe(121);
    await cobrar(r, hoyEspana());
    expect(await ficha(c)).toEqual({ pendiente: 0, aFavor: 0 });
  });

  it('un abono de 2025 devuelto al cliente en enero y el recibo de la factura, por el banco: se debe entera y se puede cobrar', async () => {
    const c = await nuevoCliente();
    const f = await emitir(c);
    await cobrar(f);
    await cobrar(await fechar(await abonar(f, 200), '2025-12-01'), '2026-01-20');
    const p = await llegaPendiente(c, 968, f);
    expect(await ficha(c)).toEqual({ pendiente: 0, aFavor: 0 });
    await anular(f);
    expect(await ficha(c)).toEqual({ pendiente: 1210, aFavor: 0 });
    await pagarPartida(p);
    expect(await ficha(c)).toEqual({ pendiente: 242, aFavor: 0 });
    expect((await listarCobros(E, 'INGRESO', f)).enPendienteDeGestoria?.cobrableAqui).toBe(242);
    await cobrar(f, hoyEspana());
    expect(await ficha(c)).toEqual({ pendiente: 0, aFavor: 0 });
    expect((await mayor(c)).saldo).toBe(0);
    await expect(cobrar(f, hoyEspana())).rejects.toBeDefined();
  });

  it('cobrada en dos recibos y la gestoría solo contó uno: devuelto el otro, se debe lo que ella dijo', async () => {
    for (const contado of [317, 893]) {
      const c = await nuevoCliente();
      const f = await emitir(c);
      await en2025(() => cobrar(f, '2025-12-10', contado));
      await en2025(() => cobrar(f, '2025-12-11', 1210 - contado));
      const p = await llegaPendiente(c, 1210 - contado, f);
      expect(await ficha(c)).toEqual({ pendiente: 1210 - contado, aFavor: 0 });
      const suelto = await prisma.invoicePayment.findFirstOrThrow({ where: { companyId: E, invoiceType: 'INGRESO', invoiceId: f, importe: 1210 - contado } });
      await anularCobroFactura(E, 'INGRESO', f, suelto.id, { fecha: hoyEspana() });
      expect(await ficha(c)).toEqual({ pendiente: 1210 - contado, aFavor: 0 });
      expect((await listarCobros(E, 'INGRESO', f)).enPendienteDeGestoria?.cobrableAqui).toBe(0);
      await pagarPartida(p);
      expect(await ficha(c)).toEqual({ pendiente: 0, aFavor: 0 });
    }
  });

  it('a tres plazos iguales, uno cobrado en la app, otro fuera y el último pendiente: devuelto el recibo de la app, se debe otra vez', async () => {
    const c = await nuevoCliente();
    const f = await emitir(c, 1500); // 1815: tres plazos de 605
    await en2025(() => cobrar(f, '2025-12-10', 605));
    const p = await llegaPendiente(c, 605, f); // el segundo plazo se cobró fuera de la app
    expect(await ficha(c)).toEqual({ pendiente: 605, aFavor: 0 });
    await anular(f);
    expect(await ficha(c)).toEqual({ pendiente: 1210, aFavor: 0 });
    expect(await mayor(c)).toEqual({ saldo: 1210, pendiente: 1210 });
    expect((await listarCobros(E, 'INGRESO', f)).enPendienteDeGestoria?.cobrableAqui).toBe(605);
    await pagarPartida(p);
    await cobrar(f, hoyEspana());
    expect(await mayor(c)).toEqual({ saldo: 0, pendiente: 0 });
  });

  it('a tres plazos iguales, el recibo de la app devuelto y cobrado otra vez antes de la carga no salda el último plazo', async () => {
    const c = await nuevoCliente();
    const f = await emitir(c, 1500);
    await en2025(() => cobrar(f, '2025-12-10', 605));
    await anular(f);
    await cobrar(f, hoyEspana(), 605);
    const p = await llegaPendiente(c, 605, f);
    expect(await queda(p)).toBe(605);
    expect(await ficha(c)).toEqual({ pendiente: 605, aFavor: 0 });
    expect(await mayor(c)).toEqual({ saldo: 605, pendiente: 605 });
  });

  it('cobrada en parte fuera y con un abono igual a lo que queda, en un cliente con un saldo a favor sin enlazar: se debe el pendiente y el abono no se devuelve', async () => {
    const c = await nuevoCliente();
    const f = await emitir(c, 4000); // 4840
    const a = await fechar(await abonar(f, 1000), '2025-12-01'); // -1210
    const p = await llegaPendiente(c, 1210, f); // 2420 cobrados fuera de la app
    await llegaPendiente(c, -50, undefined, 'anticipo'); // sin enlazar: el cliente no está cerrado
    expect(await ficha(c)).toEqual({ pendiente: 1210, aFavor: 0 });
    expect((await aFavorDeAbonos(prisma, E, [a])).get(a)).toBe(0);
    await pagarPartida(p);
    expect(await ficha(c)).toEqual({ pendiente: 0, aFavor: 0 });
    expect((await aFavorDeAbonos(prisma, E, [a])).get(a)).toBe(0);
  });

  it('una rectificativa de dos facturas entera en una: el recibo sin contar es el de la otra, aunque el devuelto valga lo mismo', async () => {
    const c = await nuevoCliente();
    const [f1, f2] = [await emitir(c), await emitir(c)];
    await en2025(() => cobrar(f1, '2025-12-10', 605));
    await en2025(() => cobrar(f2, '2025-12-10', 605));
    await fechar(await abonarVarias(c, [f1, f2], [-100, -100], 'CAMBIO_PRECIO'), '2025-12-01');
    // La gestoría no contó el recibo de la segunda y dejó la rectificativa en la primera: 605 + 242.
    await llegaPendiente(c, 847, f1);
    await llegaPendiente(c, 1210, f2);
    expect(await ficha(c)).toEqual({ pendiente: 2057, aFavor: 0 });
    await anular(f1);
    expect(await ficha(c)).toEqual({ pendiente: 2662, aFavor: 0 });
    expect(await mayor(c)).toEqual({ saldo: 2662, pendiente: 2662 });
  });

  it('dos abonos de 2025 en una factura, uno que la gestoría no descontó y el otro devuelto en enero: no queda nada a favor', async () => {
    const c = await nuevoCliente();
    const f = await emitir(c); // 1210
    await en2025(() => cobrar(f, '2025-06-03'));
    const a1 = await fechar(await abonar(f), '2025-10-01'); // -121: la gestoría no lo trae
    const a2 = await fechar(await abonar(f, 200), '2025-12-01'); // -242: es el pendiente
    await cobrar(a2); // devuelto el 15-01-2026, antes de la carga
    const p = await llegaPendiente(c, -242, f);
    expect(await queda(p)).toBe(0);
    expect((await mayor(c)).saldo).toBe(0);
    expect(await ficha(c)).toEqual({ pendiente: 0, aFavor: 0 });
    expect((await aFavorDeAbonos(prisma, E, [a1])).get(a1) ?? 0).toBe(0);
    await expect(cobrar(a1, hoyEspana())).rejects.toBeDefined();
  });

  it('el cobro sin contar de la que sube, con un abono en la misma factura: devuelto un recibo, ni se cobra dos veces ni falta nada', async () => {
    // Devuelto el de la que sube, que la gestoría no contó.
    const c = await nuevoCliente();
    const f = await emitir(c);
    await fechar(await abonar(f, 200), '2025-12-01');
    const r = await sube25(f);
    await en2025(() => cobrar(r, '2025-12-10'));
    const p = await llegaPendiente(c, 1089, f); // 1210 - 242 + 121
    expect(await ficha(c)).toEqual({ pendiente: 1089, aFavor: 0 });
    await anular(r);
    expect(await ficha(c)).toEqual({ pendiente: 1089, aFavor: 0 });
    expect((await listarCobros(E, 'INGRESO', r)).enPendienteDeGestoria?.cobrableAqui).toBe(0);
    await pagarPartida(p);
    expect(await ficha(c)).toEqual({ pendiente: 0, aFavor: 0 });
    // Devuelto el de la factura, que sí contó.
    const d = await nuevoCliente();
    const g = await emitir(d);
    await en2025(() => cobrar(g, '2025-06-03'));
    await fechar(await abonar(g, 50), '2025-12-01');
    const s = await sube25(g);
    await en2025(() => cobrar(s, '2025-12-10'));
    await llegaPendiente(d, 60.5, g); // 0 - 60,50 + 121
    await anular(g);
    expect(await ficha(d)).toEqual({ pendiente: 1270.5, aFavor: 0 });
    expect((await listarCobros(E, 'INGRESO', g)).enPendienteDeGestoria?.cobrableAqui).toBe(1210);
  });

  it('dos rectificativas que suben, una de dos facturas y otra de una, cobradas en 2025 sin que la gestoría contara ninguna: la ficha dice todo lo que se debe', async () => {
    for (const alReves of [false, true]) {
      const c = await nuevoCliente();
      const [f1, f2] = [await emitir(c), await emitir(c)];
      let s = alReves ? await sube25(f1) : '';
      const r = await fechar(await abonarVarias(c, [f1, f2], [-100, -100], 'CAMBIO_PRECIO'), '2025-12-01');
      s ||= await sube25(f1);
      await en2025(() => cobrar(r, '2025-12-10'));
      await en2025(() => cobrar(s, '2025-12-10'));
      const ps = [await llegaPendiente(c, 1452, f1), await llegaPendiente(c, 1331, f2)];
      expect(await ficha(c)).toEqual({ pendiente: 2783, aFavor: 0 });
      await anular(s);
      expect(await ficha(c)).toEqual({ pendiente: 2783, aFavor: 0 });
      expect((await listarCobros(E, 'INGRESO', s)).enPendienteDeGestoria?.cobrableAqui).toBe(0);
      await pagarPartida(ps[0]);
      expect(await ficha(c)).toEqual({ pendiente: 1331, aFavor: 0 });
      await pagarPartida(ps[1]);
      expect(await ficha(c)).toEqual({ pendiente: 0, aFavor: 0 });
    }
  });

  it('el cobro sin contar de una rectificativa de una factura no se achaca a otra de dos por el mismo total que sí se contó', async () => {
    for (const alReves of [false, true]) {
      const c = await nuevoCliente();
      const [f1, f2] = [await emitir(c), await emitir(c)];
      const crearS = async () => fechar(await abonarVarias(c, [f2], [-200], 'CAMBIO_PRECIO'), '2025-12-01');
      let s = alReves ? await crearS() : '';
      const r = await fechar(await abonarVarias(c, [f1, f2], [-100, -100], 'CAMBIO_PRECIO'), '2025-12-01');
      s ||= await crearS();
      await en2025(() => cobrar(r, '2025-12-10'));
      await en2025(() => cobrar(s, '2025-12-10'));
      // La gestoría contó el cobro de r y no el de s.
      const ps = [await llegaPendiente(c, 1210, f1), await llegaPendiente(c, 1452, f2)];
      expect(await ficha(c)).toEqual({ pendiente: 2662, aFavor: 0 });
      await anular(r);
      expect(await ficha(c)).toEqual({ pendiente: 2904, aFavor: 0 });
      expect((await listarCobros(E, 'INGRESO', r)).enPendienteDeGestoria?.cobrableAqui).toBe(242);
      for (const p of ps) await pagarPartida(p);
      await cobrar(r, hoyEspana());
      expect(await ficha(c)).toEqual({ pendiente: 0, aFavor: 0 });
    }
  });
});

describe('una compra de 2025 pagada en la app antes de la carga', () => {
  const nuevoProveedor = async () => {
    n += 1;
    return (await prisma.supplier.create({ data: { companyId: E, nombreFiscal: `Proveedor ${n} SL`, nifCif: nif(n), subcuenta400: `4000003${String(n).padStart(3, '0')}` } })).id;
  };
  const comprar = async (supplierId: string, base = 1000, extra: object = {}) => {
    n += 1;
    const datos = { proveedor: { id: supplierId }, numeroFacturaProveedor: `G-${n}`, fechaEmision: '2025-06-02', tipoGasto: 'COMPRA', lineas: [{ descripcion: 'Material', cantidad: 1, precioUnitario: base, tipoIva: 21, cuenta: '600' }], ...extra };
    return (await en2025(() => registrarGasto(E, datos as never, { contabilizar: 'POSTED' }))).factura.id;
  };
  const pagar = (id: string, fecha = '2026-01-15', importe?: number) => registrarCobroFactura(E, 'GASTO', id, { fecha, caja: true, ...(importe !== undefined ? { importe } : {}) });
  const llegaPago = async (supplierId: string, importePendiente: number, expenseInvoiceId: string | null, subcuenta?: string, numeroDocumento = `G-${expenseInvoiceId}`) => {
    const s = await prisma.supplier.findUniqueOrThrow({ where: { id: supplierId } });
    const p = await prisma.partidaPendiente.create({
      data: { companyId: E, cargaId: carga, tipo: 'PAGO', subcuenta: subcuenta ?? s.subcuenta400!, supplierId, numeroDocumento, fechaDocumento: '2025-06-02', importePendiente, expenseInvoiceId },
    });
    return p.id;
  };

  /** Como si se hubiera registrado en 2025, cuando aun no se habia presentado el 303. */
  const pasarA2025 = async (id: string) => {
    await prisma.expenseInvoice.update({ where: { id }, data: { fechaEmision: '2025-12-05', fechaRegistro: '2025-12-05' } });
    await prisma.journalEntry.updateMany({ where: { companyId: E, invoiceId: id }, data: { fecha: new Date('2025-12-05T00:00:00Z') } });
    await retirar2025();
  };
  const rectifica = (ids: string[]) => ({ tipo: 'I', causa: 'DEVOLUCION', originales: ids.map((id) => ({ id, base: -100 / ids.length, cuota: -21 / ids.length })), yaPagada: true });
  /** De una factura de fuera de la app. */
  const deOtra = () => ({ tipo: 'I', causa: 'DESCUENTO', originales: [{ numero: 'OTRA-2', fecha: '2025-06-01' }], yaPagada: true });
  /** Rectificativa que sube 100 euros mas IVA cada factura. */
  const sube = (ids: string[]) => ({ tipo: 'I', causa: 'ERROR_DERECHO', originales: ids.map((id) => ({ id, base: 100, cuota: 21 })), yaPagada: true });

  it('pagada entera o en parte: solo se paga lo que falta, y al anular el pago vuelve a deberse', async () => {
    const s = await nuevoProveedor();
    const g = await comprar(s);
    await pagar(g, '2026-01-15', 1000);
    const p = await llegaPago(s, 1210, g);
    expect(await detallePartida(E, p, ['PAGO'])).toMatchObject({ pendiente: 210, liquidado: 1000, enFactura: 1000, compensado: 0 });
    expect(await mayor(s, 'proveedores')).toEqual({ saldo: 210, pendiente: 210 });
    await expect(pagarPartida(p, 1210)).rejects.toMatchObject({ statusCode: 400 });
    await pagarPartida(p);
    expect(await detallePartida(E, p, ['PAGO'])).toMatchObject({ pendiente: 0, estado: 'LIQUIDADA' });
    await anular(g, 'GASTO');
    expect(await detallePartida(E, p, ['PAGO'])).toMatchObject({ pendiente: 1000, estado: 'PARCIAL' });
    expect(await mayor(s, 'proveedores')).toEqual({ saldo: 1000, pendiente: 1000 });
  });

  it('un pago de 2025 devuelto y repetido antes de la carga no salda el resto', async () => {
    const s = await nuevoProveedor();
    const g = await comprar(s);
    await en2025(() => pagar(g, '2025-06-03', 500));
    await anular(g, 'GASTO');
    await pagar(g, hoyEspana(), 500);
    const p = await llegaPago(s, 710, g);
    expect(await queda(p)).toBe(710);
    expect(await mayor(s, 'proveedores')).toEqual({ saldo: 710, pendiente: 710 });
  });

  it('un pago de 2025 que la gestoría no contó, devuelto y repetido: no se paga otra vez', async () => {
    const s = await nuevoProveedor();
    const g = await comprar(s);
    await en2025(() => pagar(g, '2025-06-03'));
    await anular(g, 'GASTO');
    await pagar(g, hoyEspana());
    const p = await llegaPago(s, 1210, g);
    expect(await queda(p)).toBe(0);
  });

  it('un abono del proveedor ya devuelto en enero no se cobra otra vez', async () => {
    const s = await nuevoProveedor();
    const a = await comprar(s, -100, { fechaEmision: '2026-01-05', rectificativa: { tipo: 'I', causa: 'DEVOLUCION', originales: [{ numero: 'OTRA-1', fecha: '2025-06-01' }], yaPagada: true } });
    await pasarA2025(a);
    await pagar(a, '2026-01-15', 21);
    const p = await llegaPago(s, -121, a);
    expect(await queda(p)).toBe(-100);
    expect(await mayor(s, 'proveedores')).toEqual({ saldo: -100, pendiente: -100 });
  });

  it('un abono del proveedor de 2025 que la gestoría dejó a nombre de la factura: lo devuelto en enero cuenta en ella', async () => {
    const s = await nuevoProveedor();
    const g = await comprar(s);
    await en2025(() => pagar(g, '2025-06-03'));
    const a = await comprar(s, -100, { fechaEmision: '2026-01-05', rectificativa: rectifica([g]) });
    await pasarA2025(a);
    await pagar(a, '2026-01-15', 50);
    const p = await llegaPago(s, -121, g);
    expect(await queda(p)).toBe(-71);
    expect(await mayor(s, 'proveedores')).toEqual({ saldo: -71, pendiente: -71 });
    await pagarPartida(p);
    expect(await queda(p)).toBe(0);
    await anular(a, 'GASTO');
    expect(await detallePartida(E, p, ['PAGO'])).toMatchObject({ pendiente: -50, estado: 'PARCIAL' });
  });

  it('un abono del proveedor de dos facturas, devuelto en enero: baja lo que haya a favor, en la que esté', async () => {
    const s = await nuevoProveedor();
    const gs = [await comprar(s), await comprar(s)];
    for (const g of gs) await en2025(() => pagar(g, '2025-06-03'));
    const a = await comprar(s, -100, { fechaEmision: '2026-01-05', rectificativa: rectifica(gs) });
    await pasarA2025(a);
    await pagar(a, '2026-01-15');
    const p = await llegaPago(s, -121, gs[1]);
    expect(await queda(p)).toBe(0);
    await expect(pagarPartida(p)).rejects.toMatchObject({ statusCode: 409 });
  });

  it('una rectificativa de diciembre registrada en enero no está en el pendiente de la factura: su pago no lo baja', async () => {
    const s = await nuevoProveedor();
    const g = await comprar(s);
    const r = await comprar(s, 100, { fechaEmision: '2025-12-28', fechaRegistro: '2026-01-05', rectificativa: sube([g]) });
    await pagar(r, '2026-01-15');
    const p = await llegaPago(s, 1210, g);
    expect(await queda(p)).toBe(1210);
    expect(await mayor(s, 'proveedores')).toEqual({ saldo: 1210, pendiente: 1210 });
  });

  it('al anular la aplicación de un abono vuelve a la lista la partida que lo debe, aunque sea la de otra factura', async () => {
    const s = await nuevoProveedor();
    const [g1, g2] = [await comprar(s), await comprar(s)];
    await en2025(() => pagar(g2, '2025-06-03'));
    const r = await comprar(s, 200, { fechaEmision: '2026-01-05', rectificativa: sube([g1, g2]) });
    await pasarA2025(r);
    const a = await comprar(s, -1000, { fechaEmision: '2026-01-05', rectificativa: deOtra() });
    const { id } = await aplicarAbono(E, a, { facturaId: g1, fecha: '2026-01-10' });
    await pagar(r, '2026-01-15');
    const ps = [await llegaPago(s, 1331, g1), await llegaPago(s, 121, g2)];
    await prisma.$transaction((tx) => recalcularEstadoPartidas(tx, E, ps));
    const abiertas = async () => (await listarPartidas(E, { tipos: ['PAGO'], tercero: s, estado: 'ABIERTAS' })).totales.pagos.pendiente;
    expect([await Promise.all(ps.map(queda)), await abiertas()]).toEqual([[0, 0], 0]);
    // Lo pagado en la rectificativa pasa entero a la primera: la segunda vuelve a deberse.
    await anularCompensacion(E, a, id);
    expect((await Promise.all(ps.map(queda))).reduce((x, y) => x + y, 0)).toBe(1210);
    expect(await abiertas()).toBe(1210);
  });

  it('un abono de 2025 que la gestoría dejó en la factura y se aplica a otra no se cobra además al proveedor', async () => {
    for (const antes of [true, false]) {
      const s = await nuevoProveedor();
      const [g, h] = [await comprar(s), await comprar(s)];
      await en2025(() => pagar(g, '2025-06-03'));
      const a = await comprar(s, -100, { fechaEmision: '2026-01-05', rectificativa: rectifica([g]) });
      await pasarA2025(a);
      const aplicar = () => aplicarAbono(E, a, { facturaId: h, fecha: '2026-01-10' });
      if (antes) await aplicar();
      const ps = [await llegaPago(s, -121, g), await llegaPago(s, 1210, h)];
      if (!antes) await aplicar();
      expect(await Promise.all(ps.map(queda))).toEqual([0, 1089]);
      expect(await mayor(s, 'proveedores')).toEqual({ saldo: 1089, pendiente: 1089 });
      await expect(pagarPartida(ps[0])).rejects.toMatchObject({ statusCode: 409 });
      await pagarPartida(ps[1]);
      expect(await mayor(s, 'proveedores')).toEqual({ saldo: 0, pendiente: 0 });
    }
  });

  it('ni se devuelve o se aplica otra vez el que ya se cobró en el pendiente de la factura, o ya la rebajaba', async () => {
    for (const { pagada, pendiente } of [{ pagada: true, pendiente: -121 }, { pagada: false, pendiente: 1089 }]) {
      const s = await nuevoProveedor();
      const [g, h] = [await comprar(s), await comprar(s)];
      if (pagada) await en2025(() => pagar(g, '2025-06-03'));
      const a = await comprar(s, -100, { fechaEmision: '2026-01-05', rectificativa: rectifica([g]) });
      await prisma.compensacionGasto.updateMany({ where: { companyId: E, abonoId: a }, data: { fecha: '2025-12-05' } });
      await pasarA2025(a);
      const p = await llegaPago(s, pendiente, g);
      await expect(pagar(a, hoyEspana())).rejects.toMatchObject({ statusCode: 409 });
      if (pagada) await pagarPartida(p);
      await expect(aplicarAbono(E, a, { facturaId: h })).rejects.toMatchObject({ statusCode: 409 });
      expect(await queda(p)).toBe(pagada ? 0 : 1089);
    }
  });

  it('una rectificativa de 2025 que sube, a nombre de la factura, no se paga además en ella', async () => {
    const s = await nuevoProveedor();
    const g = await comprar(s);
    const r = await comprar(s, 100, { fechaEmision: '2026-01-05', rectificativa: sube([g]) });
    await pasarA2025(r);
    const p = await llegaPago(s, 1331, g);
    expect(await propuestas(-121)).not.toContain(r);
    await expect(pagar(r, hoyEspana())).rejects.toMatchObject({ statusCode: 409, details: { partidaId: p } });
    await pagarPartida(p);
    await expect(pagar(r, hoyEspana())).rejects.toMatchObject({ statusCode: 409 });
    expect(await mayor(s, 'proveedores')).toEqual({ saldo: 0, pendiente: 0 });
  });

  it('la que sí se pagó en 2025 y el banco devolvió después se paga otra vez en ella', async () => {
    const s = await nuevoProveedor();
    const g = await comprar(s);
    const r = await comprar(s, 100, { fechaEmision: '2026-01-05', rectificativa: sube([g]) });
    await pasarA2025(r);
    await en2025(() => pagar(r, '2025-12-10'));
    const p = await llegaPago(s, 1210, g);
    await expect(pagar(r, hoyEspana())).rejects.toBeDefined();
    await anular(r, 'GASTO');
    expect(await propuestas(-121)).toContain(r);
    await pagar(r, hoyEspana());
    expect(await queda(p)).toBe(1210);
    expect((await mayor(s, 'proveedores')).saldo).toBe(1210);
    await expect(pagar(r, hoyEspana())).rejects.toBeDefined();
  });

  /** Un abono de 2025 de esas facturas, sin aplicar a ninguna en la app. */
  const abono25 = async (s: string, gs: string[]) => {
    const a = await comprar(s, -100, { fechaEmision: '2026-01-05', rectificativa: rectifica(gs) });
    await prisma.compensacionGasto.deleteMany({ where: { companyId: E, abonoId: a } });
    await pasarA2025(a);
    return a;
  };
  const sube25 = async (s: string, g: string) => {
    const r = await comprar(s, 100, { fechaEmision: '2026-01-05', rectificativa: sube([g]) });
    await pasarA2025(r);
    return r;
  };

  it('un abono devuelto en 2025 cuyo ingreso rechaza el banco, aplicado después: baja solo la factura que lo recibe', async () => {
    for (const aOtra of [true, false]) {
      const s = await nuevoProveedor();
      const [g, h] = [await comprar(s), await comprar(s)];
      const a = await abono25(s, [g]);
      await en2025(() => pagar(a, '2025-12-10'));
      const ps = [await llegaPago(s, 1210, g), await llegaPago(s, 1210, h)];
      await anular(a, 'GASTO');
      expect((await mayor(s, 'proveedores')).saldo).toBe(2299);
      await aplicarAbono(E, a, { facturaId: aOtra ? h : g });
      expect(await Promise.all(ps.map(queda))).toEqual(aOtra ? [1210, 1089] : [1089, 1210]);
      await expect(pagar(a, hoyEspana())).rejects.toBeDefined();
      for (const p of ps) await pagarPartida(p);
      expect((await mayor(s, 'proveedores')).saldo).toBe(0);
    }
  });

  it('una que sube, pagada en 2025, devuelta por el banco y saldada con un abono: el pendiente de la factura no baja', async () => {
    const s = await nuevoProveedor();
    const g = await comprar(s);
    const r = await sube25(s, g);
    await en2025(() => pagar(r, '2025-12-10'));
    const p = await llegaPago(s, 1210, g);
    await anular(r, 'GASTO');
    const b = await comprar(s, -100, { fechaEmision: '2026-01-06', rectificativa: deOtra() });
    await aplicarAbono(E, b, { facturaId: r });
    expect((await mayor(s, 'proveedores')).saldo).toBe(1210);
    expect(await queda(p)).toBe(1210);
    await expect(pagar(r, hoyEspana())).rejects.toBeDefined();
  });

  it('un abono de 2025 de una factura pagada entera en enero: se cobra al proveedor o se aplica a otra, una vez', async () => {
    for (const destino of ['devuelto', 'aplicado', 'devuelto antes']) {
      const s = await nuevoProveedor();
      const g = await comprar(s);
      await pagar(g, '2026-01-10');
      const a = await abono25(s, [g]);
      if (destino === 'devuelto antes') await pagar(a, '2026-01-15');
      const p = await llegaPago(s, 1089, g);
      const h = destino === 'aplicado' ? await comprar(s, 1000, { fechaEmision: '2026-01-20' }) : null;
      if (destino === 'devuelto') {
        expect((await mayor(s, 'proveedores')).saldo).toBe(-121);
        await pagar(a, hoyEspana());
      }
      if (h) expect((await aplicarAbono(E, a, { facturaId: h })).importe).toBe(121);
      expect((await mayor(s, 'proveedores')).saldo).toBe(h ? 1089 : 0);
      expect(await queda(p)).toBe(0);
      await expect(pagar(a, hoyEspana())).rejects.toBeDefined();
      if (h) await pagar(h, hoyEspana());
      expect((await mayor(s, 'proveedores')).saldo).toBe(0);
    }
  });

  it('una que sube, pagada entera en enero aunque la gestoría ya le había restado un abono: el proveedor debe el abono', async () => {
    const s = await nuevoProveedor();
    const gs = [await comprar(s), await comprar(s)];
    await en2025(() => pagar(gs[1], '2025-12-10'));
    const a = await abono25(s, gs);
    const r = await sube25(s, gs[1]);
    await pagar(r, '2026-01-15');
    const ps = [await llegaPago(s, 1149.5, gs[0]), await llegaPago(s, 60.5, gs[1])];
    expect(await Promise.all(ps.map(queda))).toEqual([1149.5, 0]);
    await pagarPartida(ps[0]);
    expect((await mayor(s, 'proveedores')).saldo).toBe(-60.5);
    await pagar(a, hoyEspana());
    expect((await mayor(s, 'proveedores')).saldo).toBe(0);
    await expect(pagar(a, hoyEspana())).rejects.toBeDefined();
  });

  it('un abono de 2025 devuelto en enero con la factura sin pagar: ya no la rebaja y se debe entera', async () => {
    const s = await nuevoProveedor();
    const gs = [await comprar(s), await comprar(s)];
    const a = await abono25(s, gs);
    await pagar(a, '2026-01-15');
    await pagar(gs[0], '2026-01-16');
    const ps = [await llegaPago(s, 1149.5, gs[0]), await llegaPago(s, 1149.5, gs[1])];
    expect(await Promise.all(ps.map(queda))).toEqual([0, 1210]);
    expect((await mayor(s, 'proveedores')).saldo).toBe(1210);
    await prisma.$transaction((tx) => recalcularEstadoPartidas(tx, E, ps));
    expect(await detallePartida(E, ps[1], ['PAGO'])).toMatchObject({ pendiente: 1210, estado: 'PENDIENTE' });
    await pagarPartida(ps[1]);
    expect((await mayor(s, 'proveedores')).saldo).toBe(0);
  });

  it('devuelto por el banco solo en parte: en la rectificativa se paga (o se cobra) lo devuelto, no su total', async () => {
    const s = await nuevoProveedor();
    const g = await comprar(s);
    const r = await sube25(s, g);
    await en2025(() => pagar(r, '2025-12-10', 50));
    const p = await llegaPago(s, 1281, g);
    await anular(r, 'GASTO');
    await pagarPartida(p);
    expect((await mayor(s, 'proveedores')).saldo).toBe(50);
    await expect(pagar(r, hoyEspana(), 121)).rejects.toMatchObject({ statusCode: 400 });
    await pagar(r, hoyEspana());
    expect((await mayor(s, 'proveedores')).saldo).toBe(0);

    const t = await nuevoProveedor();
    const k = await comprar(t);
    await en2025(() => pagar(k, '2025-06-03'));
    const a = await abono25(t, [k]);
    await en2025(() => pagar(a, '2025-12-10', 50));
    const q = await llegaPago(t, -71, k);
    await anular(a, 'GASTO');
    await pagarPartida(q);
    expect((await mayor(t, 'proveedores')).saldo).toBe(-50);
    await expect(pagar(a, hoyEspana(), 121)).rejects.toMatchObject({ statusCode: 400 });
    await pagar(a, hoyEspana());
    expect((await mayor(t, 'proveedores')).saldo).toBe(0);
  });

  it('una que sube, pagada en 2025 sin que la gestoría lo contara y devuelta: no se paga dos veces', async () => {
    for (const repetida of [true, false]) {
      const s = await nuevoProveedor();
      const g = await comprar(s);
      const r = await sube25(s, g);
      await en2025(() => pagar(r, '2025-12-10'));
      await anular(r, 'GASTO');
      if (repetida) await pagar(r, hoyEspana());
      const p = await llegaPago(s, 1331, g);
      expect(await queda(p)).toBe(repetida ? 1210 : 1331);
      await expect(pagar(r, hoyEspana())).rejects.toBeDefined();
    }
  });

  it('un pago de 2025 devuelto y repetido, con una rectificativa que sube en el mismo pendiente: se debe el pendiente entero', async () => {
    const s = await nuevoProveedor();
    const g = await comprar(s);
    await en2025(() => pagar(g, '2025-06-03', 500));
    const r = await comprar(s, 100, { fechaEmision: '2026-01-05', rectificativa: sube([g]) });
    await pasarA2025(r);
    await anular(g, 'GASTO');
    await pagar(g, hoyEspana(), 500);
    expect(await queda(await llegaPago(s, 831, g))).toBe(831);
  });

  it('en dos subcuentas: un abono aplicado baja una sola vez, donde quede algo por pagar', async () => {
    const s = await nuevoProveedor();
    const g = await comprar(s);
    const a = await comprar(s, -100, { fechaEmision: '2026-01-05', rectificativa: { tipo: 'I', causa: 'DESCUENTO', originales: [{ numero: 'OTRA-2', fecha: '2025-06-01' }], yaPagada: true } });
    await aplicarAbono(E, a, { facturaId: g, fecha: '2026-01-10' });
    await pagar(g, '2026-01-15', 700);
    const ps = [await llegaPago(s, 600, g), await llegaPago(s, 610, g, '4100003998')].sort();
    const quedan = async () => [await queda(ps[0]), await queda(ps[1])];
    expect((await quedan()).reduce((t, x) => t + x, 0)).toBe(389);
    // Pagada una entera, el abono no la deja en negativo.
    await pagarPartida(ps[1]);
    expect((await quedan()).every((x) => x >= 0)).toBe(true);
    const falta = (await quedan())[0];
    if (falta) await pagarPartida(ps[0]);
    expect(await quedan()).toEqual([0, 0]);
    const pagado = await prisma.invoicePayment.aggregate({ where: { companyId: E, invoiceType: 'PARTIDA', invoiceId: { in: ps }, estado: 'ACTIVO' }, _sum: { importe: true } });
    expect(Number(pagado._sum.importe)).toBe(389);
  });

  it('en dos subcuentas: el abono se aplica por lo que queda entre las dos', async () => {
    const s = await nuevoProveedor();
    const g = await comprar(s);
    const a = await comprar(s, -1100, { fechaEmision: '2026-01-05', rectificativa: deOtra() });
    const ps = [await llegaPago(s, 600, g), await llegaPago(s, 610, g, '4100003997')];
    for (const [i, p] of ps.entries()) {
      const { liquidacion } = await pagarPartida(p);
      await expect(aplicarAbono(E, a, { facturaId: g, importe: 611 })).rejects.toMatchObject({ statusCode: 400 });
      const { id, importe } = await aplicarAbono(E, a, { facturaId: g });
      expect(importe).toBe([610, 600][i]);
      expect(await Promise.all(ps.map(queda))).toEqual([0, 0]);
      await anularCompensacion(E, a, id);
      await anularLiquidacion(E, liquidacion.id, {}, 'u');
    }
    expect((await aplicarAbono(E, a, { facturaId: g })).importe).toBe(1210);
    expect(await Promise.all(ps.map(queda))).toEqual([0, 0]);
  });

  it('en dos subcuentas y sin estar en la app: el abono baja una sola vez', async () => {
    const s = await nuevoProveedor();
    const ps = [await llegaPago(s, 600, null, undefined, 'FX-9'), await llegaPago(s, 610, null, '4100003996', 'fx-9')].sort();
    const a = await comprar(s, -100, { fechaEmision: '2026-01-05', rectificativa: deOtra() });
    await aplicarAbono(E, a, { numeroFuera: 'FX-9', fechaFuera: '2025-06-02' });
    // Lo mismo de una en una que en la lista.
    const deUnaEnUna = await Promise.all(ps.map(queda));
    expect(deUnaEnUna[0] + deUnaEnUna[1]).toBe(1089);
    const { partidas, totales } = await listarPartidas(E, { tipos: ['PAGO'], tercero: s });
    expect(ps.map((id) => partidas.find((x) => x.id === id)!.pendiente)).toEqual(deUnaEnUna);
    expect(totales.pagos.pendiente).toBe(1089);
    // Pagada una, el abono que queda se aplica a lo que falta de la otra, y no más.
    await pagarPartida(ps[0]);
    const falta = (await queda(ps[0])) + (await queda(ps[1]));
    const b = await comprar(s, -1000, { fechaEmision: '2026-01-06', rectificativa: deOtra() });
    expect((await aplicarAbono(E, b, { numeroFuera: 'FX-9', fechaFuera: '2025-06-02' })).importe).toBe(falta);
    expect(await Promise.all(ps.map(queda))).toEqual([0, 0]);
    expect((await listarPartidas(E, { tipos: ['PAGO'], tercero: s, estado: 'ABIERTAS' })).partidas).toEqual([]);
  });

  it('en dos subcuentas: el pago baja cada euro una sola vez', async () => {
    const s = await nuevoProveedor();
    const g = await comprar(s);
    await pagar(g, '2026-01-15', 700);
    const uno = await llegaPago(s, 600, g);
    const dos = await llegaPago(s, 610, g, '4100003999');
    expect((await queda(uno)) + (await queda(dos))).toBe(510);
    const { totales } = await listarPartidas(E, { tipos: ['PAGO'], tercero: s });
    expect(totales.pagos.pendiente).toBe(510);
  });

  it('dos pendientes unidos por una rectificativa: al pagar uno, lo que pasa del otro no se queda como liquidado', async () => {
    for (const orden of [1, -1]) {
      const s = await nuevoProveedor();
      const [g1, g2] = [await comprar(s), await comprar(s)].sort((x, y) => (x < y ? -orden : orden));
      for (const g of [g1, g2]) await en2025(() => pagar(g, '2025-12-10', 500));
      const a = await abono25(s, [g1]);
      const r = await comprar(s, 200, { fechaEmision: '2026-01-05', rectificativa: sube([g1, g2]) });
      await pasarA2025(r);
      await pagar(a, '2026-01-15', 50);
      await aplicarAbono(E, a, { facturaId: r, fecha: '2026-01-20', importe: 50 });
      const ps = [await llegaPago(s, 710, g1), await llegaPago(s, 831, g2)];
      await comprar(s, -200, { fechaEmision: '2026-01-20', rectificativa: { tipo: 'I', causa: 'DEVOLUCION', originales: [{ id: g2, base: -200, cuota: -42 }], yaPagada: false } });
      for (const p of [...ps, ps[0]]) {
        if (await queda(p)) await pagarPartida(p);
        const { saldo } = await mayor(s, 'proveedores');
        expect((await listarPartidas(E, { tipos: ['PAGO'], tercero: s, estado: 'ABIERTAS' })).totales.pagos.pendiente).toBe(saldo);
      }
      expect((await mayor(s, 'proveedores')).saldo).toBe(0);
    }
  });

  it('un pago igual a lo que sube el pendiente un abono usado en otra factura: se descuenta una vez', async () => {
    const s = await nuevoProveedor();
    const [g, h] = [await comprar(s), await comprar(s)];
    const a = await abono25(s, [g]);
    await aplicarAbono(E, a, { facturaId: h, fecha: '2026-01-10' });
    const p = await llegaPago(s, 1089, g);
    expect(await queda(p)).toBe(1210);
    await pagarPartida(p, 121);
    expect(await queda(p)).toBe(1089);
    await pagarPartida(p);
    expect(await queda(p)).toBe(0);
  });

  it('pagada en dos veces, una contada y la otra no, que el banco devolvió y se repitió: no se paga otra vez', async () => {
    const s = await nuevoProveedor();
    const g = await comprar(s);
    await en2025(() => pagar(g, '2025-06-03', 300));
    await en2025(() => pagar(g, '2025-12-10'));
    await prisma.invoicePayment.findFirstOrThrow({ where: { invoiceId: g, fecha: '2025-12-10' } }).then((p) => anularCobroFactura(E, 'GASTO', g, p.id, { fecha: hoyEspana() }));
    await pagar(g, hoyEspana());
    const p = await llegaPago(s, 910, g);
    expect(await queda(p)).toBe(0);
  });

  it('un abono de 2025 aplicado a otra factura, con un pago de 2025 que la gestoría no contó y el banco devolvió: ya no rebaja la suya', async () => {
    // Con el pago entero devuelto por el banco, o con uno de 300 que sigue ahí.
    for (const parte of [undefined, 300]) {
      const s = await nuevoProveedor();
      const [g, h] = [await comprar(s), await comprar(s)];
      await en2025(() => pagar(g, '2025-12-10', parte));
      const a = await abono25(s, [g]);
      if (!parte) await anular(g, 'GASTO');
      await aplicarAbono(E, a, { facturaId: h, fecha: '2026-01-10' });
      // La gestoría no contó el pago: 1210 - 121 del abono.
      const ps = [await llegaPago(s, 1089, g), await llegaPago(s, 1210, h)];
      expect(await Promise.all(ps.map(queda))).toEqual([1210, 1089]);
    }
  });

  it('una que sube dos facturas, todo pagado en enero y devuelto el abono de una de ellas: no se debe nada', async () => {
    for (const k of [0, 1]) {
      const s = await nuevoProveedor();
      const gs = [await comprar(s), await comprar(s)];
      const r = await comprar(s, 200, { fechaEmision: '2026-01-05', rectificativa: sube(gs) });
      await pasarA2025(r);
      for (const id of [...gs, r]) await pagar(id, '2026-01-10');
      const a = await abono25(s, [gs[k]]);
      await pagar(a, '2026-01-15');
      const ps = [await llegaPago(s, k === 0 ? 1210 : 1331, gs[0]), await llegaPago(s, k === 1 ? 1210 : 1331, gs[1])];
      expect((await mayor(s, 'proveedores')).saldo).toBe(0);
      expect(await Promise.all(ps.map(queda))).toEqual([0, 0]);
    }
  });

  it('un abono cobrado en 2025 sin que la gestoría lo contara y devuelto por el banco: no se cobra dos veces', async () => {
    for (const repetido of [true, false]) {
      const s = await nuevoProveedor();
      const g = await comprar(s);
      await en2025(() => pagar(g, '2025-06-03'));
      const a = await abono25(s, [g]);
      await en2025(() => pagar(a, '2025-12-10'));
      await anular(a, 'GASTO');
      if (repetido) await pagar(a, hoyEspana());
      const p = await llegaPago(s, -121, g);
      expect(await queda(p)).toBe(repetido ? 0 : -121);
      await expect(pagar(a, hoyEspana())).rejects.toBeDefined();
    }
    // Si la gestoría deja menos porque la factura se pagó en parte fuera de la app, el abono se sigue debiendo.
    const s = await nuevoProveedor();
    const g = await comprar(s);
    const a = await abono25(s, [g]);
    await en2025(() => pagar(a, '2025-12-10'));
    const p = await llegaPago(s, 500, g);
    await anular(a, 'GASTO');
    await pagar(a, hoyEspana());
    expect(await queda(p)).toBe(500);
    expect((await mayor(s, 'proveedores')).saldo).toBe(500);
  });

  it('un abono de 2025 devuelto entero cuando la factura quedaba a favor por menos: lo que se vuelve a deber sale en la lista', async () => {
    const s = await nuevoProveedor();
    const g = await comprar(s);
    await en2025(() => pagar(g, '2025-06-03', 1149.5));
    const a = await abono25(s, [g]);
    await pagar(a, '2026-01-15');
    const p = await llegaPago(s, -60.5, g);
    await prisma.$transaction((tx) => recalcularEstadoPartidas(tx, E, [p]));
    expect((await mayor(s, 'proveedores')).saldo).toBe(60.5);
    expect(await queda(p)).toBe(60.5);
    expect((await listarPartidas(E, { tipos: ['PAGO'], tercero: s, estado: 'ABIERTAS' })).totales.pagos.pendiente).toBe(60.5);
    await pagarPartida(p);
    expect(await queda(p)).toBe(0);
    expect((await mayor(s, 'proveedores')).saldo).toBe(0);
    expect((await prisma.partidaPendiente.findUniqueOrThrow({ where: { id: p } })).estado).toBe('LIQUIDADA');
  });

  it('un abono cobrado en parte en 2025 y devuelto por el banco, con la factura pagada fuera de la app: se cobra lo devuelto', async () => {
    const preparar = async () => {
      const s = await nuevoProveedor();
      const g = await comprar(s); // 1210, pagada en 2025 fuera de la app: la gestoría lo sabe
      const a = await abono25(s, [g]);
      await en2025(() => pagar(a, '2025-12-10', 50));
      // La gestoría contó los 50: -121 + 50.
      const p = await llegaPago(s, -71, g);
      await anular(a, 'GASTO');
      return { s, a, p };
    };
    const uno = await preparar();
    expect(await queda(uno.p)).toBe(-71);
    await pagarPartida(uno.p);
    expect((await mayor(uno.s, 'proveedores')).saldo).toBe(-50);
    await pagar(uno.a, hoyEspana()); // ahora se rechaza
    expect((await mayor(uno.s, 'proveedores')).saldo).toBe(0);
    // Devuelto entero de una vez: no se debe nada.
    const dos = await preparar();
    await pagar(dos.a, hoyEspana(), 121);
    expect((await mayor(dos.s, 'proveedores')).saldo).toBe(0);
    expect(await queda(dos.p)).toBe(0); // ahora sale 50
  });

  it('un abono de dos facturas, una con el recibo devuelto y repetido y la otra con un pago que la gestoría no contó: no se cobra dos veces', async () => {
    const s = await nuevoProveedor();
    const [g, h] = [await comprar(s), await comprar(s)];
    await en2025(() => pagar(g, '2025-06-03'));
    await en2025(() => pagar(h, '2025-12-10'));
    const a = await abono25(s, [g, h]);
    await anular(g, 'GASTO');
    await pagar(g, hoyEspana());
    // La gestoría contó el pago de g y no el de h; el abono, a medias en cada una.
    const ps = [await llegaPago(s, -60.5, g), await llegaPago(s, 1149.5, h)];
    expect(await Promise.all(ps.map(queda))).toEqual([-60.5, 1149.5]);
    expect((await mayor(s, 'proveedores')).saldo).toBe(1089);
    for (const p of ps) await pagarPartida(p);
    expect((await mayor(s, 'proveedores')).saldo).toBe(0);
    // Ahora deja cobrar otros 121
    await expect(pagar(a, hoyEspana())).rejects.toBeDefined();
  });

  it('una que sube, pagada en 2025 sin que la gestoría lo contara y devuelta, con la factura ya pagada: no se paga dos veces', async () => {
    for (const [pagado, repetida] of [[1210, false], [1210, true], [500, false], [500, true]] as Array<[number, boolean]>) {
      const s = await nuevoProveedor();
      const g = await comprar(s);
      await en2025(() => pagar(g, '2025-06-03', pagado));
      const r = await sube25(s, g);
      await en2025(() => pagar(r, '2025-12-10'));
      await anular(r, 'GASTO');
      if (repetida) await pagar(r, hoyEspana());
      // La gestoría contó el pago de g y no el de r.
      const p = await llegaPago(s, 1331 - pagado, g);
      expect(await queda(p)).toBe(1331 - pagado - (repetida ? 121 : 0));
      await expect(pagar(r, hoyEspana())).rejects.toBeDefined();
      if (await queda(p)) await pagarPartida(p);
      await expect(pagar(r, hoyEspana())).rejects.toBeDefined();
    }
  });

  it('en tres recibos iguales, uno devuelto y repetido y otro pagado fuera de la app: el tercero se sigue debiendo', async () => {
    const s = await nuevoProveedor();
    const g = await comprar(s, 3000); // 3630: tres recibos de 1210
    await en2025(() => pagar(g, '2025-10-01', 1210));
    await anular(g, 'GASTO');
    await pagar(g, hoyEspana(), 1210);
    // La gestoría contó el primero y sabía de otro pagado fuera: solo queda el tercero.
    const p = await llegaPago(s, 1210, g);
    expect(await queda(p)).toBe(1210);
    expect(await mayor(s, 'proveedores')).toEqual({ saldo: 1210, pendiente: 1210 });
    await pagarPartida(p);
    expect(await mayor(s, 'proveedores')).toEqual({ saldo: 0, pendiente: 0 });
  });

  it('con un céntimo de redondeo, un pago que la gestoría no contó y devolvió el banco no se come el abono de 2025', async () => {
    // El abono, aplicado a otra factura.
    const s = await nuevoProveedor();
    const [g, h] = [await comprar(s), await comprar(s)];
    await en2025(() => pagar(g, '2025-12-10'));
    const a = await abono25(s, [g]);
    await anular(g, 'GASTO');
    await aplicarAbono(E, a, { facturaId: h, fecha: '2026-01-10' });
    // La gestoría no contó el pago y su factura suma un céntimo más: 1210,01 - 121.
    const ps = [await llegaPago(s, 1089.01, g), await llegaPago(s, 1210, h)];
    const [deG, deH] = await Promise.all(ps.map(queda));
    expect(Math.abs(deG - 1210)).toBeLessThan(0.02);
    expect(deH).toBe(1089);

    // El recibo, repetido entero: el proveedor debe el abono.
    const t = await nuevoProveedor();
    const k = await comprar(t);
    await en2025(() => pagar(k, '2025-12-10'));
    const b = await abono25(t, [k]);
    await anular(k, 'GASTO');
    await pagar(k, hoyEspana());
    const p = await llegaPago(t, 1089.01, k);
    expect(await queda(p)).toBe(0);
    await pagar(b, hoyEspana());
    const cobrado = await prisma.invoicePayment.aggregate({ where: { companyId: E, invoiceType: 'GASTO', invoiceId: b, estado: 'ACTIVO' }, _sum: { importe: true } });
    expect(Number(cobrado._sum.importe)).toBe(-120.99);
  });

  it('un pago que la gestoría contó solo en parte: el recibo que sí contó, devuelto por el banco, se debe otra vez y no salda el pendiente', async () => {
    // La factura, apuntada como pagada entera; la gestoría solo contó 700. La que sube, pagada y contada, la devuelve el banco.
    for (const repetida of [false, true]) {
      const s = await nuevoProveedor();
      const g = await comprar(s);
      await en2025(() => pagar(g, '2025-12-10'));
      const r = await sube25(s, g);
      await en2025(() => pagar(r, '2025-12-10'));
      await anular(r, 'GASTO');
      if (repetida) await pagar(r, hoyEspana());
      const p = await llegaPago(s, 510, g); // 1210 - 700
      expect(await queda(p)).toBe(510);
      if (!repetida) await pagar(r, hoyEspana());
      expect(await queda(p)).toBe(510);
      expect((await mayor(s, 'proveedores')).saldo).toBe(510);
      await pagarPartida(p);
      expect((await mayor(s, 'proveedores')).saldo).toBe(0);
    }
    // Dos facturas unidas por un abono, que la gestoría dejó entero en la primera.
    const s = await nuevoProveedor();
    const [g, h] = [await comprar(s), await comprar(s)];
    await en2025(() => pagar(g, '2025-06-03', 500));
    await en2025(() => pagar(h, '2025-12-10')); // la gestoría contó 700
    await abono25(s, [g, h]);
    await anular(g, 'GASTO');
    await pagar(g, hoyEspana(), 500);
    const ps = [await llegaPago(s, 589, g), await llegaPago(s, 510, h)];
    expect((await mayor(s, 'proveedores')).saldo).toBe(1099);
    expect(await Promise.all(ps.map(queda))).toEqual([589, 510]);
    for (const p of ps) await pagarPartida(p);
    expect((await mayor(s, 'proveedores')).saldo).toBe(0);
  });

  it('un abono de dos facturas cobrado sin que la gestoría lo contara y anulado, con un pago que ella aplicó a la otra: no se cobra dos veces', async () => {
    for (const repetido of [false, true]) {
      const s = await nuevoProveedor();
      const [g1, g2] = [await comprar(s), await comprar(s)];
      await en2025(() => pagar(g2, '2025-12-10', 500));
      const a = await abono25(s, [g1, g2]);
      await en2025(() => pagar(a, '2025-12-10'));
      await anular(a, 'GASTO');
      if (repetido) await pagar(a, hoyEspana());
      // La gestoría aplicó los 500 a la primera y no contó el cobro del abono: lo tiene restado a medias en cada una.
      const ps = [await llegaPago(s, 649.5, g1), await llegaPago(s, 1149.5, g2)];
      expect((await Promise.all(ps.map(queda))).reduce((x, y) => x + y, 0)).toBe(repetido ? 1920 : 1799);
      await expect(pagar(a, hoyEspana())).rejects.toBeDefined();
    }
  });

  it('pagada fuera de la app con el abono ya descontado, y una que sube en el pendiente: lo que devuelve el proveedor se debe', async () => {
    const s = await nuevoProveedor();
    const g = await comprar(s);
    const a = await abono25(s, [g]);
    const r = await sube25(s, g);
    await en2025(() => pagar(r, '2025-12-10', 50));
    await pagar(a, '2026-01-15');
    // La gestoría sabía de un pago de 1089 (1210 - 121): solo queda lo que sube.
    const p = await llegaPago(s, 71, g);
    expect(await queda(p)).toBe(192);
    expect((await mayor(s, 'proveedores')).saldo).toBe(192);
  });

  it('un abono de dos facturas que la gestoría dejó entero en una, con un pago de esa que no contó: cobrado en enero, se debe todo', async () => {
    for (const pagado of [500, 1210]) {
      const s = await nuevoProveedor();
      const gs = [await comprar(s), await comprar(s)];
      await en2025(() => pagar(gs[0], '2025-12-10', pagado));
      const a = await abono25(s, gs);
      await pagar(a, '2026-01-15');
      // La gestoría no contó el pago de la primera y le restó el abono entero.
      const ps = [await llegaPago(s, 1089, gs[0]), await llegaPago(s, 1210, gs[1])];
      expect((await mayor(s, 'proveedores')).saldo).toBe(2420);
      expect((await Promise.all(ps.map(queda))).reduce((x, y) => x + y, 0)).toBe(2420);
      for (const p of ps) if (await queda(p)) await pagarPartida(p);
      expect((await mayor(s, 'proveedores')).saldo).toBe(0);
    }
  });
});

describe('una carga de verdad, con cobros y pagos de enero ya apuntados', () => {
  const R = `antes-carga-real-${Date.now()}`;
  const USUARIO = 'u';
  const cliente = CLIENTES_A.find((c) => c.subcuenta === '4300000002')!;
  const [uno, dos] = ['4000000001', '4000000002'].map((x) => PROVEEDORES_A.find((p) => p.subcuenta === x)!);
  const id: Record<string, string> = {};
  let textoCartera = '';

  beforeAll(async () => {
    await empresaDePrueba(R);
    await asegurarPlanContableEmpresa(R);
    id.cliente = (await prisma.customer.create({ data: { companyId: R, nombreFiscal: cliente.nombre, nifCif: cliente.nif } })).id;
    for (const [k, p] of Object.entries({ uno, dos })) id[k] = (await prisma.supplier.create({ data: { companyId: R, nombreFiscal: p.nombre, nifCif: p.nif } })).id;
    const venta = await incomeInvoicesService.crearIngreso({ companyId: R, customer: { id: id.cliente }, fechaEmision: '2026-02-20', fechaVencimiento: '2027-01-20', lineas: [linea(5000)] });
    await prisma.incomeInvoice.update({ where: { id: venta.id }, data: { numeroCompleto: 'A-2026-002' } });
    const compra = async (supplierId: string, base: number) =>
      (
        await registrarGasto(
          R,
          { proveedor: { id: supplierId }, numeroFacturaProveedor: 'FD-12', fechaEmision: '2026-03-15', tipoGasto: 'COMPRA', lineas: [{ descripcion: 'Material', cantidad: 1, precioUnitario: base, tipoIva: 21, cuenta: '600' }] } as never,
          { contabilizar: 'POSTED' },
        )
      ).factura.id;
    // El mismo número en dos proveedores: la que trae la gestoría pendiente es la de Proveedor Dos.
    const gastos = { dos: await compra(id.dos, 2000), uno: await compra(id.uno, 300) };
    id.gastoDos = gastos.dos;
    id.gastoUno = gastos.uno;
    await registrarCobroFactura(R, 'INGRESO', venta.id, { fecha: '2027-01-10', caja: true });
    await registrarCobroFactura(R, 'GASTO', gastos.dos, { fecha: '2027-01-10', caja: true, importe: 420 });
    await registrarCobroFactura(R, 'GASTO', gastos.uno, { fecha: '2027-01-10', caja: true });
    const { pasos } = await traerCarga(R, Object.values(ficherosEmpresaA()), AJUSTES_A);
    textoCartera = JSON.stringify(pasos);
  }, 180_000);

  const partida = (numeroDocumento: string) => prisma.partidaPendiente.findFirstOrThrow({ where: { companyId: R, numeroDocumento } });

  it('la venta queda saldada y la compra, por lo que falta', async () => {
    const venta = await partida('A-2026-002');
    expect(venta.estado).toBe('LIQUIDADA');
    await expect(liquidarPartida(R, venta.id, { fecha: '2027-01-20', caja: true }, USUARIO)).rejects.toMatchObject({ statusCode: 409 });
    const compra = await partida('FD-12');
    expect(compra).toMatchObject({ estado: 'PARCIAL', expenseInvoiceId: id.gastoDos });
    expect((await detallePartida(R, compra.id, ['PAGO'])).pendiente).toBe(2000);
    expect(textoCartera).toContain('2 ya tenían cobros o pagos de 2027 en la app y se han descontado');
  });

  it('la de otro proveedor con el mismo número no se mezcla: ni la enlaza ni la baja', async () => {
    expect(await prisma.partidaPendiente.count({ where: { companyId: R, expenseInvoiceId: id.gastoUno } })).toBe(0);
    expect((await detallePartida(R, (await partida('FP-77')).id, ['PAGO'])).pendiente).toBe(2420);
  });
});
