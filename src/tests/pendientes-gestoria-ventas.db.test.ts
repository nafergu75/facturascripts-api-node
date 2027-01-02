/**
 * Facturas de venta de la app que la gestoria trajo como pendientes de cobro
 * (partidas) y que despues se cobran, se sustituyen o se abonan. Lo que ya
 * estaba cobrado fuera de la app cuenta como cobrado y sigue a la factura:
 * a su sustituta y a sus abonos. El mayor de clientes casa con el saldo
 * contable y la conciliacion no propone cobrar dos veces la misma deuda.
 *
 * 2025 lo llevo la gestoria (apertura del 1-1-2026). Necesita MySQL.
 */
import { describe, it, expect, beforeAll } from '@jest/globals';
import { prisma } from '../config/database';
import { incomeInvoicesService } from '../services/income-invoices.service';
import { anularCobroFactura, listarCobros, registrarCobroFactura } from '../services/cobrosPagos.service';
import { facturasPorCobrar } from '../services/cobrosClientes.service';
import { cobrosDelCliente } from '../services/fichaCliente.service';
import { pendientesSegunFacturas } from '../services/informesContables.service';
import { deshacerCarga } from '../services/arranque/deshacer.service';
import { anularLiquidacion, liquidarPartida, listarPartidas, partidasConMovimientos } from '../services/arranque/partidas.service';
import { aFavorDeAbonos } from '../services/rectificativasVenta.service';
import { AccountingEngineController } from '../controllers/accounting-engine.controller';
import { asegurarPlanContableEmpresa } from '../services/chart-of-accounts.service';
import { treasuryService } from '../services/treasury.service';
import { hoyEspana } from '../utils/fechas';

const E = `pend-gest-ventas-${Date.now()}`;
let carga = '';
let banco = '';
let n = 0;

const linea = (precioUnitario: number, cantidad = 1) => ({ descripcion: 'Servicio', cantidad, precioUnitario, tipoIva: 21 });
/** NIF de sociedad valido (B + 7 cifras + control). */
const nif = (i: number) => {
  const d = String(6_000_000 + i);
  const suma = [...d].reduce((s, x, k) => s + (k % 2 ? Number(x) : [...String(Number(x) * 2)].reduce((a, y) => a + Number(y), 0)), 0);
  return `B${d}${(10 - (suma % 10)) % 10}`;
};
/** Lo que se hizo en la app en 2025, antes de que la gestoria trajera ese año. */
const en2025 = async <T>(hacer: () => Promise<T>): Promise<T> => {
  await prisma.fiscalYear.updateMany({ where: { companyId: E }, data: { llevanza: 'APP' } });
  try {
    return await hacer();
  } finally {
    await prisma.fiscalYear.updateMany({ where: { companyId: E }, data: { llevanza: 'EXTERNA' } });
  }
};
const nuevoCliente = async () => {
  n += 1;
  return (await prisma.customer.create({ data: { companyId: E, nombreFiscal: `Cliente ${n} SL`, nifCif: nif(n), subcuenta430: `43000001${String(n).padStart(2, '0')}` } })).id;
};
/** Factura de la app de 2025. */
const emitir = async (customerId: string, base = 1000) =>
  (await en2025(() => incomeInvoicesService.crearIngreso({ companyId: E, customer: { id: customerId }, fechaEmision: '2025-06-02', fechaVencimiento: '2099-12-31', lineas: [linea(base)] }))).id;
const cobrar = (id: string, fecha: string, importe?: number) => registrarCobroFactura(E, 'INGRESO', id, { fecha, caja: true, ...(importe !== undefined ? { importe } : {}) });
const partidaDe = async (customerId: string, importePendiente: number, incomeInvoiceId?: string, otros: { subcuenta?: string; moneda?: string; numero?: string } = {}) => {
  const c = await prisma.customer.findUniqueOrThrow({ where: { id: customerId } });
  return prisma.partidaPendiente.create({
    data: {
      companyId: E, cargaId: carga, tipo: 'COBRO', subcuenta: otros.subcuenta ?? c.subcuenta430!, customerId, numeroDocumento: otros.numero ?? `F-${c.subcuenta430}`,
      fechaDocumento: '2025-06-02', importePendiente, moneda: otros.moneda ?? 'EUR', incomeInvoiceId,
    },
  });
};
/** Asiento de la rectificativa, aprobado, como al emitirla en la app. */
const contabilizar = async ({ id }: { id: string }) => {
  const { journalEntryId } = await new AccountingEngineController().contabilizarFacturaIngreso(E, id, 'AUTO');
  await prisma.journalEntry.update({ where: { id: journalEntryId }, data: { estado: 'POSTED' } });
  return id;
};
const abonar = async (id: string, base = 100) => contabilizar(await incomeInvoicesService.crearRectificativa(E, id, { motivo: 'Descuento', lineas: [linea(base, -1)] }));
const sustituir = async (id: string, base: number) => contabilizar(await incomeInvoicesService.crearRectificativa(E, id, { motivo: 'Precio mal', tipoRectificativa: 'S', lineas: [linea(base)] }));
/** Pasa una rectificativa a 2025: la gestoria ya la tuvo en cuenta. */
const fechar2025 = async (id: string) => {
  await prisma.journalEntry.updateMany({ where: { companyId: E, invoiceId: id }, data: { fecha: new Date('2025-12-01T00:00:00Z') } });
  await prisma.incomeInvoice.update({ where: { id }, data: { fechaEmision: '2025-12-01' } });
};
const ficha = async (c: string) => {
  const { totales, aFavor } = await cobrosDelCliente(E, c);
  return { ...totales, aFavor };
};
const partida = async (id: string) => (await listarPartidas(E, { tipos: ['COBRO'] })).partidas.find((p) => p.id === id)!;
const pagarPartida = (id: string, importe?: number) => liquidarPartida(E, id, { caja: true, ...(importe !== undefined ? { importe } : {}) }, 'u');
/** Mayor de clientes: lo pendiente segun las facturas y el saldo contable (apertura mas asientos de 2026). */
const mayor = async (c: string) => {
  const { subcuenta430 } = await prisma.customer.findUniqueOrThrow({ where: { id: c } });
  const cent = (x: unknown) => Math.round(Number(x ?? 0) * 100);
  const apertura = (await prisma.partidaPendiente.findMany({ where: { companyId: E, customerId: c } })).reduce((s, p) => s + cent(p.importePendiente), 0);
  const lineas = await prisma.journalEntryLine.findMany({
    where: { companyId: E, accountCode: subcuenta430!, entry: { estado: 'POSTED', fecha: { gte: new Date('2026-01-01T00:00:00Z') } } },
    select: { debe: true, haber: true },
  });
  const saldo = lineas.reduce((s, l) => s + cent(l.debe) - cent(l.haber), apertura) / 100;
  const pendiente = (await pendientesSegunFacturas(E, 'clientes', hoyEspana(), { conPartidas: true })).filter((f) => f.terceroId === c).reduce((s, f) => s + cent(f.importePendiente), 0) / 100;
  return { saldo, pendiente };
};
const propuestas = async (importe: number) => {
  const m = await prisma.bankMovement.create({ data: { companyId: E, cuentaBancariaId: banco, fecha: hoyEspana(), importe, concepto: 'Transferencia', origen: 'csv' } });
  return (await treasuryService.propuestasDeMovimiento(E, m.id)).facturas;
};

beforeAll(async () => {
  await prisma.company.create({ data: { id: E, name: 'Pendientes Gestoria SL', fsBaseUrl: 'http://localhost', fsApiKeyEnc: 'k' } });
  await prisma.legalConfig.create({ data: { companyId: E, denominacion: 'Pendientes Gestoria SL', nif: 'B40000005' } });
  await prisma.ajustesFiscales.create({ data: { companyId: E, inicioEnApp: '2026-01-01' } });
  await asegurarPlanContableEmpresa(E);
  await prisma.chartOfAccounts.create({ data: { companyId: E, codigo: '57200001', nombre: 'Banco', grupo: 5, nivel: 4, naturaleza: 'ACTIVO', tipoUso: 'BALANCE' } });
  banco = (await prisma.bankAccount.create({ data: { companyId: E, iban: 'ES9121000418450200051332', subcuentaCodigo: '57200001', bancoNombre: 'Banco' } })).id;
  await prisma.fiscalYear.create({ data: { companyId: E, label: '2025', fechaInicio: '2025-01-01', fechaFin: '2025-12-31', llevanza: 'EXTERNA' } });
  carga = (await prisma.cargaArranque.create({ data: { companyId: E, ejercicio: 2026, version: 1, tipo: 'PROVISIONAL', estado: 'CONFIRMADA', ficheros: [], createdBy: 'test' } })).id;
}, 60_000);

describe('lo cobrado antes de la carga', () => {
  it('fuera de la app: cuenta como cobrado, y al cobrar el pendiente sale cobrada', async () => {
    const c = await nuevoCliente();
    const f = await emitir(c); // 1210, con 210 cobrados fuera
    const p = await partidaDe(c, 1000, f);
    expect(await ficha(c)).toEqual({ facturado: 1210, cobrado: 210, pendiente: 1000, aFavor: 0 });
    await pagarPartida(p.id);
    expect(await ficha(c)).toEqual({ facturado: 1210, cobrado: 1210, pendiente: 0, aFavor: 0 });
    expect((await facturasPorCobrar(E)).facturas.some((x) => x.id === f)).toBe(false);
    expect(await mayor(c)).toEqual({ saldo: 0, pendiente: 0 });
  });

  it('en la app: no se cuenta dos veces', async () => {
    const c = await nuevoCliente();
    const f = await emitir(c);
    await en2025(() => cobrar(f, '2025-06-03', 1000));
    await partidaDe(c, 210, f);
    expect(await ficha(c)).toEqual({ facturado: 1210, cobrado: 1000, pendiente: 210, aFavor: 0 });
  });

  it('un abono que la gestoría ya descontó no resta otra vez', async () => {
    const c = await nuevoCliente();
    const f = await emitir(c);
    await fechar2025(await abonar(f));
    const p = await partidaDe(c, 1089, f);
    expect(await ficha(c)).toEqual({ facturado: 1089, cobrado: 0, pendiente: 1089, aFavor: 0 });
    expect((await partida(p.id)).pendiente).toBe(1089);
  });

  it('una sustituta de 2025: lo cobrado a las dos cuenta una vez', async () => {
    const c = await nuevoCliente();
    const f = await emitir(c);
    await en2025(() => cobrar(f, '2025-06-03', 500));
    const s = await sustituir(f, 800); // 968
    await fechar2025(s);
    await partidaDe(c, 400, s); // 68 cobrados fuera
    expect(await ficha(c)).toEqual({ facturado: 968, cobrado: 568, pendiente: 400, aFavor: 0 });
  });

  it('en dos pendientes (dos subcuentas): cuenta lo que queda en los dos', async () => {
    const c = await nuevoCliente();
    const f = await emitir(c);
    await partidaDe(c, 610, f);
    const q = await partidaDe(c, 600, f, { subcuenta: '4360000001' });
    expect(await ficha(c)).toMatchObject({ cobrado: 0, pendiente: 1210 });
    await pagarPartida(q.id);
    expect(await ficha(c)).toMatchObject({ cobrado: 600, pendiente: 610 });
    // Un abono de despues baja una sola vez lo que queda entre los dos.
    await abonar(f);
    expect(await ficha(c)).toMatchObject({ cobrado: 600, pendiente: 489 });
    expect((await listarPartidas(E, { tipos: ['COBRO'], tercero: c })).partidas.reduce((s, p) => s + p.pendiente, 0)).toBe(489);
  });

  it('en otra moneda no se resta de un total en euros', async () => {
    const c = await nuevoCliente();
    const f = await emitir(c);
    await partidaDe(c, 1000, f, { moneda: 'GBP' });
    expect(await ficha(c)).toMatchObject({ cobrado: 0, pendiente: 1210 });
  });
});

describe('se sustituye después de la carga', () => {
  it('lo cobrado fuera pasa a la sustituta, y lo que sobra queda a favor del cliente', async () => {
    const c = await nuevoCliente();
    const f = await emitir(c); // 1000 cobrados fuera
    const p = await partidaDe(c, 210, f);
    await sustituir(f, 800); // 968
    expect(await ficha(c)).toEqual({ facturado: 968, cobrado: 1000, pendiente: 0, aFavor: 32 });
    expect(await partida(p.id)).toMatchObject({ pendiente: 0, estado: 'LIQUIDADA' });
    expect(await mayor(c)).toEqual({ saldo: -32, pendiente: -32 });
  });

  it('con el pendiente ya cobrado, la sustituta no se propone ni se puede cobrar otra vez', async () => {
    const c = await nuevoCliente();
    const f = await emitir(c);
    const p = await partidaDe(c, 1210, f);
    const { liquidacion } = await pagarPartida(p.id);
    const s = await sustituir(f, 800);
    expect(await ficha(c)).toEqual({ facturado: 968, cobrado: 1210, pendiente: 0, aFavor: 242 });
    expect(await mayor(c)).toEqual({ saldo: -242, pendiente: -242 });
    expect((await propuestas(968)).map((x) => x.id)).not.toContain(s);
    expect((await propuestas(1)).map((x) => x.id)).not.toContain(s);
    expect(await listarCobros(E, 'INGRESO', s)).toMatchObject({ importePendiente: 0, estado: 'PAID' });
    await expect(cobrar(s, hoyEspana())).rejects.toMatchObject({ statusCode: 400 });
    // Al anular ese cobro, vuelve a deberse: se cobra en el pendiente, por lo que vale la sustituta.
    await anularLiquidacion(E, liquidacion.id, {}, 'u');
    expect(await ficha(c)).toEqual({ facturado: 968, cobrado: 0, pendiente: 968, aFavor: 0 });
    expect(await partida(p.id)).toMatchObject({ pendiente: 968, estado: 'PARCIAL' });
  });

  it('con el pendiente sin cobrar, se cobra allí y una sola vez', async () => {
    const c = await nuevoCliente();
    const f = await emitir(c);
    const p = await partidaDe(c, 1210, f);
    const s = await sustituir(f, 800);
    expect(await ficha(c)).toEqual({ facturado: 968, cobrado: 0, pendiente: 968, aFavor: 0 });
    expect(await mayor(c)).toEqual({ saldo: 968, pendiente: 968 });
    expect((await propuestas(968)).map((x) => x.id)).not.toContain(s);
    await expect(cobrar(s, hoyEspana())).rejects.toMatchObject({ statusCode: 409, details: { codigo: 'FACTURA_CON_PARTIDA_2026', partidaId: p.id } });
    await expect(pagarPartida(p.id, 1210)).rejects.toMatchObject({ statusCode: 400 });
    await pagarPartida(p.id);
    expect(await ficha(c)).toEqual({ facturado: 968, cobrado: 968, pendiente: 0, aFavor: 0 });
    expect(await mayor(c)).toEqual({ saldo: 0, pendiente: 0 });
  });

  it('si la sustituta sube, en ella solo se cobra lo que sube', async () => {
    const c = await nuevoCliente();
    const f = await emitir(c);
    const p = await partidaDe(c, 1210, f);
    const s = await sustituir(f, 1200); // 1452
    expect(await mayor(c)).toEqual({ saldo: 1452, pendiente: 1452 });
    expect((await propuestas(242)).find((x) => x.id === s)).toMatchObject({ pendiente: 242, exacta: true });
    await expect(cobrar(s, hoyEspana(), 1452)).rejects.toMatchObject({ statusCode: 409 });
    await cobrar(s, hoyEspana());
    expect(await ficha(c)).toEqual({ facturado: 1452, cobrado: 242, pendiente: 1210, aFavor: 0 });
    await pagarPartida(p.id);
    expect(await ficha(c)).toEqual({ facturado: 1452, cobrado: 1452, pendiente: 0, aFavor: 0 });
    expect(await mayor(c)).toEqual({ saldo: 0, pendiente: 0 });
  });

  it('cobrada en 2025 y sin pendiente de la gestoría: el mayor dice lo que se le debe', async () => {
    const c = await nuevoCliente();
    const f = await emitir(c);
    await en2025(() => cobrar(f, '2025-06-03'));
    await sustituir(f, 800);
    expect(await mayor(c)).toEqual({ saldo: -242, pendiente: -242 });
  });
});

describe('se le hace un abono después de la carga', () => {
  it('baja lo que queda por cobrar, también en el pendiente de la gestoría', async () => {
    const c = await nuevoCliente();
    const f = await emitir(c); // 1000 cobrados fuera
    const p = await partidaDe(c, 210, f);
    const a = await abonar(f); // -121
    expect(await ficha(c)).toEqual({ facturado: 1089, cobrado: 1000, pendiente: 89, aFavor: 0 });
    expect(await partida(p.id)).toMatchObject({ pendiente: 89, compensado: 121, estado: 'PARCIAL' });
    expect((await prisma.partidaPendiente.findUniqueOrThrow({ where: { id: p.id } })).estado).toBe('PARCIAL');
    expect((await aFavorDeAbonos(prisma, E, [a])).get(a)).toBe(0);
    expect(await mayor(c)).toEqual({ saldo: 89, pendiente: 89 });
    // El abono es de la factura, no del pendiente: una carga nueva puede cambiarlo.
    expect((await partidasConMovimientos(prisma, E, [p.id])).size).toBe(0);
    await expect(pagarPartida(p.id, 210)).rejects.toMatchObject({ statusCode: 400 });
    await pagarPartida(p.id);
    expect(await ficha(c)).toEqual({ facturado: 1089, cobrado: 1089, pendiente: 0, aFavor: 0 });
    expect(await mayor(c)).toEqual({ saldo: 0, pendiente: 0 });
  });

  it('con el pendiente ya cobrado, queda a favor del cliente y se le puede devolver', async () => {
    const c = await nuevoCliente();
    const f = await emitir(c);
    const p = await partidaDe(c, 210, f);
    await pagarPartida(p.id);
    const a = await abonar(f);
    expect(await ficha(c)).toEqual({ facturado: 1089, cobrado: 1210, pendiente: 0, aFavor: 121 });
    expect((await aFavorDeAbonos(prisma, E, [a])).get(a)).toBe(121);
    expect(await mayor(c)).toEqual({ saldo: -121, pendiente: -121 });
    await cobrar(a, hoyEspana());
    expect(await ficha(c)).toEqual({ facturado: 1089, cobrado: 1089, pendiente: 0, aFavor: 0 });
    expect(await mayor(c)).toEqual({ saldo: 0, pendiente: 0 });
    // Devuelto el abono, si se anula el cobro se debe el pendiente entero.
    const [l] = await prisma.invoicePayment.findMany({ where: { companyId: E, invoiceType: 'PARTIDA', invoiceId: p.id } });
    await anularLiquidacion(E, l.id, {}, 'u');
    expect((await partida(p.id)).pendiente).toBe(210);
    expect(await ficha(c)).toMatchObject({ pendiente: 210, aFavor: 0 });
    expect(await mayor(c)).toEqual({ saldo: 210, pendiente: 210 });
  });

  it('un abono de 2025 que la gestoría trajo a medias: a favor, solo lo que queda', async () => {
    const c = await nuevoCliente();
    const f = await emitir(c);
    await en2025(() => cobrar(f, '2025-06-03'));
    const a = await abonar(f); // -121, con 71 ya devueltos fuera
    await fechar2025(a);
    const p = await partidaDe(c, -50, a);
    expect(await ficha(c)).toMatchObject({ aFavor: 50 });
    await pagarPartida(p.id);
    expect(await ficha(c)).toMatchObject({ cobrado: 1089, aFavor: 0 });
  });

  it('sobre un pendiente que no es una factura de la app: se cuenta una vez', async () => {
    const abonarPartida = async (customerId: string, partidaId: string) =>
      contabilizar(await incomeInvoicesService.crearIngreso({
        companyId: E,
        customer: { id: customerId },
        lineas: [linea(100, -1)],
        rectificativa: { ticket: false, forma: 'I', motivo: 'DEVOLUCION', explicacion: 'Devolución', originales: [{ partidaId }] },
      } as never));
    const c = await nuevoCliente();
    await abonarPartida(c, (await partidaDe(c, 1210)).id);
    expect(await mayor(c)).toEqual({ saldo: 1089, pendiente: 1089 });
    expect((await ficha(c)).aFavor).toBe(0);
    const d = await nuevoCliente();
    await abonarPartida(d, (await partidaDe(d, 100)).id);
    expect(await mayor(d)).toEqual({ saldo: -21, pendiente: -21 });
    expect((await ficha(d)).aFavor).toBe(21);
  });
});

describe('casos de la revisión', () => {
  const abiertas = async (c: string) => (await listarPartidas(E, { tipos: ['COBRO'], tercero: c, estado: 'ABIERTAS' })).partidas.map((p) => [p.pendiente, p.estado]);

  it('marcada a mano como cobrada, pero con un pendiente de la gestoría: manda la gestoría', async () => {
    const c = await nuevoCliente();
    const f = await emitir(c);
    await prisma.incomeInvoice.update({ where: { id: f }, data: { estado: 'PAID' } });
    const p = await partidaDe(c, 210, f);
    expect(await ficha(c)).toMatchObject({ cobrado: 1000, pendiente: 210 });
    await pagarPartida(p.id, 100);
    expect(await ficha(c)).toMatchObject({ cobrado: 1100, pendiente: 110 });
    await pagarPartida(p.id);
    expect(await ficha(c)).toMatchObject({ cobrado: 1210, pendiente: 0, aFavor: 0 });
    const a = await abonar(f);
    expect((await aFavorDeAbonos(prisma, E, [a])).get(a)).toBe(121);
    await cobrar(a, hoyEspana());
    expect(await ficha(c)).toMatchObject({ pendiente: 0, aFavor: 0 });
  });

  it('un pendiente en una subcuenta sin ficha (436) no descuadra el mayor del cliente', async () => {
    const sinFicha = async (importePendiente: number, incomeInvoiceId: string, id?: string) =>
      prisma.partidaPendiente.create({ data: { ...(id ? { id } : {}), companyId: E, cargaId: carga, tipo: 'COBRO', subcuenta: '43600001', numeroDocumento: `D-${incomeInvoiceId}`, importePendiente, incomeInvoiceId } });
    /** Saldo solo de la 430 del cliente. */
    const c = await nuevoCliente();
    const f = await emitir(c);
    await sinFicha(1210, f);
    await abonar(f);
    expect(await mayor(c)).toEqual({ saldo: -121, pendiente: -121 });
    const d = await nuevoCliente();
    const g = await emitir(d);
    await sinFicha(600, g, `0-${E}`);
    await partidaDe(d, 610, g);
    await abonar(g);
    expect(await mayor(d)).toEqual({ saldo: 489, pendiente: 489 });
  });

  it('sustituida ya en 2025, con el pendiente a nombre de la original: no se cobra dos veces', async () => {
    const c = await nuevoCliente();
    const f = await emitir(c);
    const s = await sustituir(f, 800); // 968
    await fechar2025(s);
    const p = await partidaDe(c, 400, f); // 568 cobrados fuera
    expect(await ficha(c)).toEqual({ facturado: 968, cobrado: 568, pendiente: 400, aFavor: 0 });
    expect(await listarCobros(E, 'INGRESO', s)).toMatchObject({ importePendiente: 400 });
    expect((await propuestas(568)).map((x) => x.id)).not.toContain(s);
    expect((await propuestas(1)).map((x) => x.id)).not.toContain(s);
    await expect(cobrar(s, hoyEspana(), 568)).rejects.toMatchObject({ statusCode: 409, details: { partidaId: p.id } });
  });

  it('si la gestoría no contó la sustituta, la conciliación no propone un importe negativo', async () => {
    const c = await nuevoCliente();
    const f = await emitir(c);
    const s = await sustituir(f, 800);
    await fechar2025(s);
    await partidaDe(c, 1210, f);
    expect((await propuestas(242)).map((x) => x.id)).not.toContain(s);
  });

  it('una sustituta con un abono posterior: el abono tampoco se cobra', async () => {
    const c = await nuevoCliente();
    const f = await emitir(c);
    const p = await partidaDe(c, 1210, f);
    const s = await sustituir(f, 800);
    await abonar(f);
    expect(await ficha(c)).toEqual({ facturado: 847, cobrado: 0, pendiente: 847, aFavor: 0 });
    expect((await partida(p.id)).pendiente).toBe(847);
    expect(await mayor(c)).toEqual({ saldo: 847, pendiente: 847 });
    expect((await propuestas(121)).map((x) => x.id)).not.toContain(s);
    await expect(cobrar(s, hoyEspana(), 121)).rejects.toMatchObject({ statusCode: 409 });
    await pagarPartida(p.id);
    await expect(cobrar(s, hoyEspana(), 121)).rejects.toMatchObject({ statusCode: 400 });
    expect((await propuestas(121)).map((x) => x.id)).not.toContain(s);
  });

  it('un abono de 2025 sobre la original tampoco se cobra en la sustituta', async () => {
    const c = await nuevoCliente();
    const f = await emitir(c);
    const s = await sustituir(f, 800);
    await fechar2025(s);
    await fechar2025(await abonar(f));
    await partidaDe(c, 847, f);
    expect(await ficha(c)).toMatchObject({ cobrado: 0, pendiente: 847 });
    expect((await propuestas(121)).map((x) => x.id)).not.toContain(s);
    await expect(cobrar(s, hoyEspana(), 121)).rejects.toMatchObject({ statusCode: 409 });
  });

  it('con el pendiente en otra moneda, la sustituta se cobra en ella', async () => {
    const c = await nuevoCliente();
    const f = await emitir(c);
    const p = await partidaDe(c, 1000, f, { moneda: 'GBP' });
    const s = await sustituir(f, 800);
    expect((await partida(p.id)).pendiente).toBe(1000);
    await cobrar(s, hoyEspana(), 968);
    expect(await ficha(c)).toMatchObject({ cobrado: 968, pendiente: 0 });
  });

  it('con el pendiente a nombre de la sustituta, un abono posterior también lo baja', async () => {
    const c = await nuevoCliente();
    const f = await emitir(c);
    const s = await sustituir(f, 800);
    await fechar2025(s);
    const p = await partidaDe(c, 400, s);
    await abonar(f);
    expect(await ficha(c)).toEqual({ facturado: 847, cobrado: 568, pendiente: 279, aFavor: 0 });
    expect(await partida(p.id)).toMatchObject({ pendiente: 279, estado: 'PARCIAL' });
    expect((await prisma.partidaPendiente.findUniqueOrThrow({ where: { id: p.id } })).estado).toBe('PARCIAL');
  });

  it('una rectificativa antigua, sin sus filas de detalle, también baja el pendiente', async () => {
    const c = await nuevoCliente();
    const f = await emitir(c);
    const p = await partidaDe(c, 1210, f);
    const s = await sustituir(f, 800);
    await prisma.incomeInvoiceRectificada.deleteMany({ where: { companyId: E, rectificativaId: s } });
    expect((await partida(p.id)).pendiente).toBe(968);
    const d = await nuevoCliente();
    const g = await emitir(d);
    const q = await partidaDe(d, 1210, g);
    await prisma.incomeInvoiceRectificada.deleteMany({ where: { companyId: E, rectificativaId: await abonar(g) } });
    expect((await partida(q.id)).pendiente).toBe(1089);
  });

  it('un abono ya devuelto no vuelve a gastar lo pendiente: no se devuelve de más', async () => {
    const c = await nuevoCliente();
    const f = await emitir(c); // 1000 cobrados fuera
    const p = await partidaDe(c, 210, f);
    const { liquidacion } = await pagarPartida(p.id);
    await cobrar(await abonar(f), hoyEspana()); // devueltos 121
    await anularLiquidacion(E, liquidacion.id, {}, 'u');
    const b = await abonar(f, 173.55); // 210
    expect((await partida(p.id)).pendiente).toBe(0);
    expect((await aFavorDeAbonos(prisma, E, [b])).get(b)).toBe(0);
    expect(await ficha(c)).toMatchObject({ pendiente: 0, aFavor: 0 });
  });

  it('en dos pendientes, al cobrar o anular uno se pone al día el estado del otro', async () => {
    const c = await nuevoCliente();
    const f = await emitir(c, 710 / 1.21);
    const a = await partidaDe(c, 610, f);
    const b = await partidaDe(c, 100, f, { subcuenta: '4360000002' });
    const { liquidacion } = await pagarPartida(a.id);
    await abonar(f);
    expect(await abiertas(c)).toEqual([]);
    await anularLiquidacion(E, liquidacion.id, {}, 'u');
    const estados = await prisma.partidaPendiente.findMany({ where: { id: { in: [a.id, b.id] } }, select: { estado: true } });
    expect(estados.map((x) => x.estado)).not.toContain('LIQUIDADA');
    expect((await abiertas(c)).reduce((s, [p]) => s + Number(p), 0)).toBe(589);
  });

  it('al anular el cobro del pendiente, la sustituta no se queda guardada como cobrada', async () => {
    const c = await nuevoCliente();
    const f = await emitir(c);
    const { liquidacion } = await pagarPartida((await partidaDe(c, 1210, f)).id);
    const s = await sustituir(f, 1200); // 1452
    await cobrar(s, hoyEspana());
    await anularLiquidacion(E, liquidacion.id, {}, 'u');
    expect((await prisma.incomeInvoice.findUniqueOrThrow({ where: { id: s } })).estado).not.toBe('PAID');
    expect(await ficha(c)).toMatchObject({ cobrado: 242, pendiente: 1210 });
  });
});

describe('casos de la segunda revisión', () => {
  it('un abono de 2025 que la gestoría aplicó en parte a su factura: la factura no reaparece', async () => {
    const c = await nuevoCliente();
    const f = await emitir(c);
    await en2025(() => cobrar(f, '2025-06-03', 1000));
    const a = await abonar(f, 300 / 1.21); // -300: 210 saldan la factura
    await fechar2025(a);
    const p = await partidaDe(c, -90, a);
    expect(await ficha(c)).toEqual({ facturado: 910, cobrado: 1000, pendiente: 0, aFavor: 90 });
    expect((await facturasPorCobrar(E)).facturas.some((x) => x.id === f)).toBe(false);
    await pagarPartida(p.id);
    expect(await ficha(c)).toEqual({ facturado: 910, cobrado: 910, pendiente: 0, aFavor: 0 });
  });

  it('lo que hay a favor en el pendiente (negativo) de la factura no se devuelve también en su abono', async () => {
    const c = await nuevoCliente();
    const f = await emitir(c);
    await en2025(() => cobrar(f, '2025-06-03'));
    const a = await abonar(f);
    await fechar2025(a);
    const p = await partidaDe(c, -121, f);
    expect(await ficha(c)).toMatchObject({ pendiente: 0, aFavor: 121 });
    expect((await aFavorDeAbonos(prisma, E, [a])).get(a)).toBe(0);
    await expect(cobrar(a, hoyEspana())).rejects.toMatchObject({ statusCode: 400 });
    // Uno nuevo sí se puede devolver.
    const b = await abonar(f, 50);
    expect((await aFavorDeAbonos(prisma, E, [a, b])).get(b)).toBe(60.5);
    await pagarPartida(p.id);
    const quedan = await aFavorDeAbonos(prisma, E, [a, b]);
    expect([quedan.get(a), quedan.get(b)]).toEqual([0, 60.5]);
    expect(await ficha(c)).toMatchObject({ pendiente: 0, aFavor: 60.5 });
  });

  it('un cobro de 2025 devuelto por el banco en 2026 no cuenta como cobrado fuera', async () => {
    const preparar = async () => {
      const c = await nuevoCliente();
      const f = await emitir(c);
      await en2025(() => cobrar(f, '2025-12-20', 1000));
      const p = await partidaDe(c, 210, f);
      const [pago] = await prisma.invoicePayment.findMany({ where: { companyId: E, invoiceType: 'INGRESO', invoiceId: f } });
      await anularCobroFactura(E, 'INGRESO', f, pago.id, { fecha: hoyEspana() });
      expect(await ficha(c)).toMatchObject({ cobrado: 0, pendiente: 1210 });
      return { c, f, p };
    };
    const uno = await preparar();
    const a = await abonar(uno.f, 500); // -605
    expect((await aFavorDeAbonos(prisma, E, [a])).get(a)).toBe(0);
    expect(await ficha(uno.c)).toMatchObject({ pendiente: 605, aFavor: 0 });
    const dos = await preparar();
    const s = await sustituir(dos.f, 1200); // 1452
    expect((await listarCobros(E, 'INGRESO', s)).enPendienteDeGestoria).toMatchObject({ importe: 210, cobrableAqui: 1242 });
    await cobrar(s, hoyEspana());
    expect(await ficha(dos.c)).toEqual({ facturado: 1452, cobrado: 1242, pendiente: 210, aFavor: 0 });
  });

  it('al devolver un abono o anular la devolución se pone al día el pendiente que rebaja', async () => {
    const guardado = async (id: string) => (await prisma.partidaPendiente.findUniqueOrThrow({ where: { id } })).estado;
    const c = await nuevoCliente();
    const f = await emitir(c); // 1110 cobrados fuera
    const p = await partidaDe(c, 100, f);
    const { liquidacion } = await pagarPartida(p.id);
    const a = await abonar(f); // -121
    const { cobro } = await cobrar(a, hoyEspana());
    await anularLiquidacion(E, liquidacion.id, {}, 'u');
    expect([(await partida(p.id)).pendiente, await guardado(p.id)]).toEqual([100, 'PENDIENTE']);
    await anularCobroFactura(E, 'INGRESO', a, cobro.id);
    expect([(await partida(p.id)).pendiente, await guardado(p.id)]).toEqual([0, 'LIQUIDADA']);
  });

  it('al deshacer una carga se pone al día también el pendiente que se había mantenido', async () => {
    const c = await nuevoCliente();
    const f = await emitir(c, 710 / 1.21);
    const a = await partidaDe(c, 610, f);
    const b = await partidaDe(c, 100, f, { subcuenta: '4360000003' });
    // La carga siguiente quitó el primero y mantuvo el segundo.
    const { id: v2 } = await prisma.cargaArranque.create({
      data: { companyId: E, ejercicio: 2027, version: 1, tipo: 'PROVISIONAL', estado: 'CONFIRMADA', ficheros: [], createdBy: 'test', anterior: { partidasAnuladas: [a.id], partidasMovidas: { cargaId: carga, ids: [b.id] } } },
    });
    await prisma.partidaPendiente.update({ where: { id: a.id }, data: { estado: 'ANULADA' } });
    await abonar(f);
    await prisma.partidaPendiente.update({ where: { id: b.id }, data: { cargaId: v2 } });
    const estados = async () => (await prisma.partidaPendiente.findMany({ where: { id: { in: [a.id, b.id] } }, orderBy: { importePendiente: 'desc' } })).map((x) => x.estado);
    expect(await estados()).toEqual(['ANULADA', 'LIQUIDADA']);
    await deshacerCarga(E, 2027, v2, {}, 'u');
    expect([(await partida(a.id)).pendiente, (await partida(b.id)).pendiente]).toEqual([489, 100]);
    expect(await estados()).toEqual(['PARCIAL', 'PENDIENTE']);
  });

  it('un abono con su propio pendiente no gasta lo que debe la factura: los demás no salen de más', async () => {
    const c = await nuevoCliente();
    const f = await emitir(c);
    const a = await abonar(f); // -121
    await fechar2025(a);
    const p = await partidaDe(c, 1210, f);
    const q = await partidaDe(c, -121, a, { numero: 'ABONO' });
    const b = await abonar(f, 50); // rebaja el pendiente de la factura
    expect((await partida(p.id)).pendiente).toBe(1149.5);
    expect((await aFavorDeAbonos(prisma, E, [b])).get(b)).toBe(0);
    await pagarPartida(p.id);
    expect((await aFavorDeAbonos(prisma, E, [b])).get(b)).toBe(0);
    expect(await mayor(c)).toEqual({ saldo: -121, pendiente: -121 });
    await pagarPartida(q.id);
    expect((await aFavorDeAbonos(prisma, E, [b])).get(b)).toBe(0);
    expect(await ficha(c)).toMatchObject({ pendiente: 0, aFavor: 0 });
  });

  it('lo que ya se le devolvió fuera de la app no sigue a su favor', async () => {
    const c = await nuevoCliente();
    const f = await emitir(c);
    await en2025(() => cobrar(f, '2025-06-03'));
    const a = await abonar(f); // -121, con 71 ya devueltos fuera
    await fechar2025(a);
    const p = await partidaDe(c, -50, f);
    expect(await ficha(c)).toEqual({ facturado: 1089, cobrado: 1139, pendiente: 0, aFavor: 50 });
    expect((await aFavorDeAbonos(prisma, E, [a])).get(a)).toBe(0);
    await pagarPartida(p.id);
    expect(await ficha(c)).toEqual({ facturado: 1089, cobrado: 1089, pendiente: 0, aFavor: 0 });
    expect((await aFavorDeAbonos(prisma, E, [a])).get(a)).toBe(0);
  });
});

describe('casos de la tercera revisión', () => {
  it('un saldo a favor en otra moneda no se resta como si fueran euros', async () => {
    const c = await nuevoCliente();
    const f = await emitir(c);
    await en2025(() => cobrar(f, '2025-06-03'));
    const a = await abonar(f);
    await fechar2025(a);
    await partidaDe(c, -100, f, { moneda: 'GBP' });
    expect((await aFavorDeAbonos(prisma, E, [a])).get(a)).toBe(121);
  });

  it('en divisa, un abono devuelto en parte y descontado en el resto no deja céntimos a favor', async () => {
    const c = await nuevoCliente();
    const f = await emitir(c, 2000);
    const a = await abonar(f, 500 / 1.21);
    // En dólares, a 1,17.
    await prisma.incomeInvoice.update({ where: { id: f }, data: { moneda: 'USD', totalFactura: 1709.4, totalFacturaDoc: 2000 } });
    await prisma.incomeInvoice.update({ where: { id: a }, data: { moneda: 'USD', totalFactura: -427.35, totalFacturaDoc: -500 } });
    await prisma.incomeInvoiceRectificada.updateMany({ where: { rectificativaId: a }, data: { baseRectificada: -427.35, cuotaRectificada: 0 } });
    await prisma.invoicePayment.create({ data: { companyId: E, invoiceType: 'INGRESO', invoiceId: a, fecha: hoyEspana(), importe: -42.74, importeDoc: -50, moneda: 'USD', cuentaTesoreria: '57000000' } });
    expect((await aFavorDeAbonos(prisma, E, [a])).get(a)).toBe(0);
  });

  it('un cobro apuntado en la app que la gestoría no contó: manda la gestoría', async () => {
    const preparar = async (base: number) => {
      const c = await nuevoCliente();
      const f = await emitir(c);
      await en2025(() => cobrar(f, '2025-12-30'));
      const p = await partidaDe(c, 1210, f);
      expect(await ficha(c)).toMatchObject({ cobrado: 0, pendiente: 1210, aFavor: 0 });
      return { c, p, s: await sustituir(f, base) };
    };
    const sube = await preparar(1200); // 1452
    expect((await listarCobros(E, 'INGRESO', sube.s)).enPendienteDeGestoria).toMatchObject({ importe: 1210, cobrableAqui: 242 });
    expect((await propuestas(242)).find((x) => x.id === sube.s)).toMatchObject({ pendiente: 242 });
    await pagarPartida(sube.p.id);
    expect((await propuestas(242)).find((x) => x.id === sube.s)).toMatchObject({ pendiente: 242 });
    await cobrar(sube.s, hoyEspana());
    expect(await ficha(sube.c)).toEqual({ facturado: 1452, cobrado: 1452, pendiente: 0, aFavor: 0 });
    expect(await mayor(sube.c)).toEqual({ saldo: 0, pendiente: 0 });
    // Si baja, la sustituta nace guardada como cobrada, pero se debe entera en el pendiente.
    const baja = await preparar(800); // 968
    expect(await ficha(baja.c)).toEqual({ facturado: 968, cobrado: 0, pendiente: 968, aFavor: 0 });
    expect(await mayor(baja.c)).toEqual({ saldo: 968, pendiente: 968 });
    expect(await listarCobros(E, 'INGRESO', baja.s)).toMatchObject({ importePendiente: 968, enPendienteDeGestoria: { importe: 968, cobrableAqui: 0 } });
    await expect(cobrar(baja.s, hoyEspana())).rejects.toMatchObject({ statusCode: 409, details: { partidaId: baja.p.id } });
    await pagarPartida(baja.p.id);
    expect(await ficha(baja.c)).toEqual({ facturado: 968, cobrado: 968, pendiente: 0, aFavor: 0 });
  });
});
