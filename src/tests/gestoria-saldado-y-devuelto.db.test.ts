/**
 * Ventas de la app de un año que llevo la gestoria (2025, apertura del 1-1-2026):
 *  - lo que habia a favor del cliente y la gestoria no trajo como pendiente ya
 *    estaba saldado: no se le debe ni se le puede devolver otra vez;
 *  - un cobro de 2025 anulado en 2026 (recibo devuelto) vuelve a deberse: se puede
 *    cobrar otra vez y sale en el mayor de clientes «según facturas».
 * Necesita MySQL.
 */
import { describe, it, expect, beforeAll } from '@jest/globals';
import { prisma } from '../config/database';
import { incomeInvoicesService, type CrearFacturaIngresoDTO } from '../services/income-invoices.service';
import { anularCobroFactura, listarCobros, registrarCobroFactura } from '../services/cobrosPagos.service';
import { cobrosDelCliente } from '../services/fichaCliente.service';
import { pendientesSegunFacturas } from '../services/informesContables.service';
import { liquidarPartida } from '../services/arranque/partidas.service';
import { aFavorDeAbonos } from '../services/rectificativasVenta.service';
import { AccountingEngineController } from '../controllers/accounting-engine.controller';
import { asegurarPlanContableEmpresa } from '../services/chart-of-accounts.service';
import { treasuryService } from '../services/treasury.service';
import { hoyEspana } from '../utils/fechas';

const E = `gest-saldado-${Date.now()}`;
let carga = '';
let banco = '';
let n = 0;

const linea = (precioUnitario: number, cantidad = 1) => ({ descripcion: 'Servicio', cantidad, precioUnitario, tipoIva: 21 });
/** NIF de sociedad valido (B + 7 cifras + control). */
const nif = (i: number) => {
  const d = String(7_000_000 + i);
  const suma = [...d].reduce((s, x, k) => s + (k % 2 ? Number(x) : [...String(Number(x) * 2)].reduce((a, y) => a + Number(y), 0)), 0);
  return `B${d}${(10 - (suma % 10)) % 10}`;
};
/** Los asientos de la app de 2025, retirados: es lo que hace la carga al traer ese año de la gestoria. */
const retirar2025 = () =>
  prisma.journalEntry.updateMany({ where: { companyId: E, estado: 'POSTED', fecha: { lt: new Date('2026-01-01T00:00:00Z') }, NOT: { origen: { startsWith: 'HISTORICO' } } }, data: { estado: 'SUSTITUIDO' } });
/** Lo que se hizo en la app en 2025, antes de que la gestoria trajera ese año. */
const en2025 = async <T>(hacer: () => Promise<T>): Promise<T> => {
  await prisma.fiscalYear.updateMany({ where: { companyId: E }, data: { llevanza: 'APP' } });
  try {
    return await hacer();
  } finally {
    await prisma.fiscalYear.updateMany({ where: { companyId: E }, data: { llevanza: 'EXTERNA' } });
    await retirar2025();
  }
};
const nuevoCliente = async () => {
  n += 1;
  return (await prisma.customer.create({ data: { companyId: E, nombreFiscal: `Cliente ${n} SL`, nifCif: nif(n), subcuenta430: `43000002${String(n).padStart(2, '0')}` } })).id;
};
const enlaces: Array<{ tipo: string; fichaId: string; codigo: string }> = [];
/** La gestoria tiene a este cliente en su plan: la carga enlazo su ficha. */
const enLaGestoria = async (fichaId: string) => {
  const { subcuenta430 } = await prisma.customer.findUniqueOrThrow({ where: { id: fichaId } });
  enlaces.push({ tipo: 'cliente', fichaId, codigo: subcuenta430! });
  await prisma.cargaArranque.update({ where: { id: carga }, data: { creado: { plan: { enlaces } } } });
};
const emitir = async (customerId: string, base = 1000) =>
  (await en2025(() => incomeInvoicesService.crearIngreso({ companyId: E, customer: { id: customerId }, fechaEmision: '2025-06-02', fechaVencimiento: '2099-12-31', lineas: [linea(base)] }))).id;
const cobrar = (id: string, fecha: string, importe?: number) => registrarCobroFactura(E, 'INGRESO', id, { fecha, caja: true, ...(importe !== undefined ? { importe } : {}) });
const partidaDe = async (customerId: string, importePendiente: number, incomeInvoiceId?: string, otros: Record<string, unknown> = {}) => {
  const c = await prisma.customer.findUniqueOrThrow({ where: { id: customerId } });
  return prisma.partidaPendiente.create({
    data: { companyId: E, cargaId: carga, tipo: 'COBRO', subcuenta: c.subcuenta430!, customerId, numeroDocumento: `F-${c.subcuenta430}`, fechaDocumento: '2025-06-02', importePendiente, incomeInvoiceId, ...otros },
  });
};
const contabilizar = async ({ id }: { id: string }) => {
  const { journalEntryId } = await new AccountingEngineController().contabilizarFacturaIngreso(E, id, 'AUTO');
  await prisma.journalEntry.update({ where: { id: journalEntryId }, data: { estado: 'POSTED' } });
  return id;
};
const abonar = async (id: string, base = 100) => contabilizar(await incomeInvoicesService.crearRectificativa(E, id, { motivo: 'Descuento', lineas: [linea(base, -1)] }));
/** Un solo abono sobre varias facturas, a partes iguales (con IVA). */
const abonarVarias = async (customerId: string, ids: string[], base = 100) =>
  contabilizar(
    await incomeInvoicesService.crearIngreso({
      companyId: E,
      customer: { id: customerId },
      lineas: [linea(-base * ids.length)],
      rectificativa: { forma: 'I', motivo: 'DESCUENTO', explicacion: 'Descuento', originales: ids.map((id) => ({ id, base: -base, cuota: Math.round(-base * 21) / 100 })) },
    } as unknown as CrearFacturaIngresoDTO),
  );
const sustituir = async (id: string, base: number) => contabilizar(await incomeInvoicesService.crearRectificativa(E, id, { motivo: 'Precio mal', tipoRectificativa: 'S', lineas: [linea(base)] }));
const fechar2025 = async (id: string) => {
  await prisma.journalEntry.updateMany({ where: { companyId: E, invoiceId: id }, data: { fecha: new Date('2025-12-01T00:00:00Z') } });
  await prisma.incomeInvoice.update({ where: { id }, data: { fechaEmision: '2025-12-01' } });
  await retirar2025();
  return id;
};
const ficha = async (c: string) => {
  const { totales, aFavor } = await cobrosDelCliente(E, c);
  return { ...totales, aFavor };
};
const aFavor = async (a: string) => (await aFavorDeAbonos(prisma, E, [a])).get(a);
const pagarPartida = (id: string, importe?: number) => liquidarPartida(E, id, { caja: true, ...(importe !== undefined ? { importe } : {}) }, 'u');
/** Mayor de clientes: el saldo contable (apertura mas asientos de 2026) y lo pendiente segun las facturas. */
const mayor = async (c: string, hasta = hoyEspana()) => {
  const { subcuenta430 } = await prisma.customer.findUniqueOrThrow({ where: { id: c } });
  const cent = (x: unknown) => Math.round(Number(x ?? 0) * 100);
  const apertura = (await prisma.partidaPendiente.findMany({ where: { companyId: E, customerId: c } })).reduce((s, p) => s + cent(p.importePendiente), 0);
  const lineas = await prisma.journalEntryLine.findMany({
    where: { companyId: E, accountCode: subcuenta430!, entry: { estado: 'POSTED', fecha: { gte: new Date('2026-01-01T00:00:00Z'), lte: new Date(`${hasta}T00:00:00Z`) } } },
    select: { debe: true, haber: true },
  });
  const saldo = lineas.reduce((s, l) => s + cent(l.debe) - cent(l.haber), apertura) / 100;
  const pendiente = (await pendientesSegunFacturas(E, 'clientes', hasta, { conPartidas: true })).filter((f) => f.terceroId === c).reduce((s, f) => s + cent(f.importePendiente), 0) / 100;
  return { saldo, pendiente };
};
const propuestas = async (importe: number) => {
  const m = await prisma.bankMovement.create({ data: { companyId: E, cuentaBancariaId: banco, fecha: hoyEspana(), importe, concepto: 'Transferencia', origen: 'csv' } });
  return (await treasuryService.propuestasDeMovimiento(E, m.id)).facturas;
};
/** El banco devuelve en 2026 el unico cobro activo de la factura. */
const devolverRecibo = async (id: string) => {
  const pago = await prisma.invoicePayment.findFirstOrThrow({ where: { companyId: E, invoiceType: 'INGRESO', invoiceId: id, estado: 'ACTIVO' } });
  return anularCobroFactura(E, 'INGRESO', id, pago.id, { fecha: hoyEspana() });
};

beforeAll(async () => {
  await prisma.company.create({ data: { id: E, name: 'Gestoria Saldado SL', fsBaseUrl: 'http://localhost', fsApiKeyEnc: 'k' } });
  await prisma.legalConfig.create({ data: { companyId: E, denominacion: 'Gestoria Saldado SL', nif: 'B40000005' } });
  await prisma.ajustesFiscales.create({ data: { companyId: E, inicioEnApp: '2026-01-01' } });
  await asegurarPlanContableEmpresa(E);
  await prisma.chartOfAccounts.create({ data: { companyId: E, codigo: '57200001', nombre: 'Banco', grupo: 5, nivel: 4, naturaleza: 'ACTIVO', tipoUso: 'BALANCE' } });
  banco = (await prisma.bankAccount.create({ data: { companyId: E, iban: 'ES9121000418450200051332', subcuentaCodigo: '57200001', bancoNombre: 'Banco' } })).id;
  await prisma.fiscalYear.create({ data: { companyId: E, label: '2025', fechaInicio: '2025-01-01', fechaFin: '2025-12-31', llevanza: 'EXTERNA' } });
  carga = (await prisma.cargaArranque.create({ data: { companyId: E, ejercicio: 2026, version: 1, tipo: 'PROVISIONAL', estado: 'CONFIRMADA', ficheros: [], resumen: { confirmacion: { corte: '2025-12-31' } }, createdBy: 'test' } })).id;
}, 60_000);

describe('a favor del cliente en 2025, sin pendiente de la gestoría', () => {
  /** Factura de 2025 cobrada en la app (`cobrado`) y con un abono de 121 de 2025. */
  const conAbono = async (cobrado = 1210) => {
    const c = await nuevoCliente();
    const f = await emitir(c);
    if (cobrado) await en2025(() => cobrar(f, '2025-06-03', cobrado));
    const a = await fechar2025(await abonar(f));
    return { c, f, a };
  };

  it('un abono ya devuelto: no se le debe nada ni se le puede devolver otra vez', async () => {
    const { c, a } = await conAbono();
    // Mientras no conste que la gestoría tiene a ese cliente, manda la app.
    expect(await ficha(c)).toMatchObject({ aFavor: 121 });
    await enLaGestoria(c);
    expect(await ficha(c)).toEqual({ facturado: 1089, cobrado: 1089, pendiente: 0, aFavor: 0 });
    expect(await aFavor(a)).toBe(0);
    expect((await listarCobros(E, 'INGRESO', a)).aFavor).toBe(0);
    expect((await propuestas(-121)).map((x) => x.id)).not.toContain(a);
    await expect(cobrar(a, hoyEspana())).rejects.toMatchObject({ statusCode: 400, details: { codigo: 'DEVOLUCION_EXCEDE' } });
    expect(await mayor(c)).toEqual({ saldo: 0, pendiente: 0 });
    // Uno de 2026 sí queda a su favor.
    const b = await abonar((await prisma.incomeInvoice.findFirstOrThrow({ where: { companyId: E, customerId: c, esRectificativa: false } })).id, 50);
    expect(await aFavor(b)).toBe(60.5);
    expect(await ficha(c)).toMatchObject({ pendiente: 0, aFavor: 60.5 });
    expect(await mayor(c)).toEqual({ saldo: -60.5, pendiente: -60.5 });
  });

  it('basta con que la gestoría lo tenga en su diario o con otra factura pendiente', async () => {
    const uno = await conAbono();
    const { subcuenta430 } = await prisma.customer.findUniqueOrThrow({ where: { id: uno.c } });
    await prisma.journalEntry.create({
      data: { companyId: E, fecha: new Date('2025-06-02T00:00:00Z'), numeroAsiento: `HIST-${uno.c}`, descripcion: 'Factura', origen: 'HISTORICO', estado: 'POSTED', lineas: { create: [{ companyId: E, accountCode: subcuenta430!, accountName: 'Cliente', debe: 1210, haber: 0 }] } },
    });
    expect(await ficha(uno.c)).toMatchObject({ aFavor: 0 });
    // La gestoría descontó el abono de otra factura, que trajo por 1089.
    const dos = await conAbono();
    const g = await emitir(dos.c);
    const p = await partidaDe(dos.c, 1089, g);
    expect(await ficha(dos.c)).toEqual({ facturado: 2299, cobrado: 1210, pendiente: 1089, aFavor: 0 });
    await pagarPartida(p.id);
    expect(await ficha(dos.c)).toMatchObject({ pendiente: 0, aFavor: 0 });
  });

  it('de lo que no descontó la factura, solo eso estaba devuelto', async () => {
    const { c, a } = await conAbono(1110);
    expect(await ficha(c)).toMatchObject({ pendiente: 0, aFavor: 21 });
    await enLaGestoria(c);
    expect(await ficha(c)).toMatchObject({ pendiente: 0, aFavor: 0 });
    expect(await aFavor(a)).toBe(0);
  });

  it('una factura que la app tiene sin cobrar no cambia', async () => {
    const { c } = await conAbono(0);
    await enLaGestoria(c);
    expect(await ficha(c)).toEqual({ facturado: 1089, cobrado: 0, pendiente: 1089, aFavor: 0 });
  });

  it('la factura vino pendiente entera: el abono no se descuenta de ella', async () => {
    const { c, f, a } = await conAbono(0);
    const p = await partidaDe(c, 1210, f);
    expect(await ficha(c)).toMatchObject({ pendiente: 1210, aFavor: 0 });
    expect(await listarCobros(E, 'INGRESO', f)).toMatchObject({ importePendiente: 1210, importePendienteCuenta: 1210 });
    await pagarPartida(p.id);
    expect(await ficha(c)).toMatchObject({ pendiente: 0, aFavor: 0 });
    expect(await listarCobros(E, 'INGRESO', f)).toMatchObject({ importePendiente: 0, importePendienteCuenta: 0, estado: 'PAID' });
    expect(await aFavor(a)).toBe(0);
  });

  it('lo que hay a favor, a nombre de la factura ya cobrada: ella no debe nada', async () => {
    const { c, f } = await conAbono();
    const p = await partidaDe(c, -121, f);
    expect(await listarCobros(E, 'INGRESO', f)).toMatchObject({ importePendiente: 0, estado: 'PAID' });
    await pagarPartida(p.id);
    expect(await listarCobros(E, 'INGRESO', f)).toMatchObject({ importePendiente: 0, estado: 'PAID' });
    expect(await ficha(c)).toMatchObject({ pendiente: 0, aFavor: 0 });
  });

  it('con la factura marcada como cobrada a mano, sin cobros: sigue cobrada', async () => {
    const { c, f, a } = await conAbono(0);
    await prisma.incomeInvoice.update({ where: { id: f }, data: { estado: 'PAID' } });
    expect(await ficha(c)).toMatchObject({ pendiente: 0 });
    await enLaGestoria(c);
    expect(await ficha(c)).toEqual({ facturado: 1089, cobrado: 1089, pendiente: 0, aFavor: 0 });
    expect(await aFavor(a)).toBe(0);
    // Un abono de 2026 si queda a favor del cliente.
    const nuevo = await abonar(f, 50);
    expect(await aFavor(nuevo)).toBe(60.5);
    expect(await ficha(c)).toMatchObject({ pendiente: 0, aFavor: 60.5 });
  });

  it('si puede estar en otro pendiente del cliente, no se toca', async () => {
    const suelta = await conAbono();
    await partidaDe(suelta.c, -121, undefined, { numeroDocumento: 'ABONO 7' });
    expect(await aFavor(suelta.a)).toBe(121);
    const sinDetalle = await conAbono();
    await partidaDe(sinDetalle.c, 500, undefined, { sinDetalle: true });
    expect(await aFavor(sinDetalle.a)).toBe(121);
    const divisa = await conAbono();
    await partidaDe(divisa.c, 500, undefined, { moneda: 'GBP' });
    expect(await aFavor(divisa.a)).toBe(121);
  });

  it('lo cobrado de más a una sustituta de 2025 tampoco sigue a su favor', async () => {
    const c = await nuevoCliente();
    const f = await emitir(c);
    await en2025(() => cobrar(f, '2025-06-03'));
    await fechar2025(await sustituir(f, 800)); // 968
    expect(await ficha(c)).toMatchObject({ aFavor: 242 });
    await enLaGestoria(c);
    expect(await ficha(c)).toEqual({ facturado: 968, cobrado: 968, pendiente: 0, aFavor: 0 });
  });

  it('un abono sin factura en la app (rappel, o de una de fuera) también', async () => {
    const { c, a } = await conAbono();
    await prisma.incomeInvoiceRectificada.updateMany({ where: { rectificativaId: a }, data: { originalId: null } });
    await prisma.incomeInvoice.update({ where: { id: a }, data: { facturaOriginalId: null } });
    await enLaGestoria(c);
    expect(await ficha(c)).toMatchObject({ pendiente: 0, aFavor: 0 });
    expect(await aFavor(a)).toBe(0);
  });

  it('si ya se devolvió desde la app en 2026, no cuenta dos veces', async () => {
    const { c, a } = await conAbono();
    await cobrar(a, hoyEspana());
    await enLaGestoria(c);
    expect(await ficha(c)).toEqual({ facturado: 1089, cobrado: 1089, pendiente: 0, aFavor: 0 });
  });

  it('devuelto desde la app en 2026 con la factura cobrada en parte: tampoco', async () => {
    const entera = await conAbono(1110);
    await cobrar(entera.a, hoyEspana());
    await enLaGestoria(entera.c);
    expect(await ficha(entera.c)).toEqual({ facturado: 1089, cobrado: 1089, pendiente: 0, aFavor: 0 });
    const parte = await conAbono(1110);
    await cobrar(parte.a, hoyEspana(), 10);
    await enLaGestoria(parte.c);
    expect(await ficha(parte.c)).toEqual({ facturado: 1089, cobrado: 1089, pendiente: 0, aFavor: 0 });
  });

  it('un abono de dos facturas, saldado solo en una: la otra no cambia', async () => {
    const c = await nuevoCliente();
    const f1 = await emitir(c);
    await en2025(() => cobrar(f1, '2025-06-03'));
    const f2 = await emitir(c);
    const a = await fechar2025(await abonarVarias(c, [f1, f2]));
    const p = await partidaDe(c, 1089, f2);
    expect(await ficha(c)).toMatchObject({ pendiente: 1089, aFavor: 0 });
    expect(await aFavor(a)).toBe(0);
    expect((await listarCobros(E, 'INGRESO', f2)).enPendienteDeGestoria).toMatchObject({ importe: 1089, cobrableAqui: 0 });
    await pagarPartida(p.id);
    expect(await ficha(c)).toMatchObject({ pendiente: 0, aFavor: 0 });
  });

  it('si los saldos de la gestoría no llegan a 31-12, no se sabe', async () => {
    const { c, a } = await conAbono();
    await enLaGestoria(c);
    const conCorte = (corte: string | null) => prisma.cargaArranque.update({ where: { id: carga }, data: { resumen: { confirmacion: { ...(corte ? { corte } : {}) } } } });
    try {
      await conCorte('2025-09-30');
      expect(await aFavor(a)).toBe(121);
      await conCorte(null);
      expect(await aFavor(a)).toBe(121);
    } finally {
      await conCorte('2025-12-31');
    }
    expect(await aFavor(a)).toBe(0);
  });

  it('si comparte subcuenta en la gestoría con un saldo a favor sin dueño, no se toca', async () => {
    const { c, a } = await conAbono();
    const g = await emitir(c);
    await partidaDe(c, 1210, g, { subcuenta: '43000000', customerId: null, numeroDocumento: 'F10' });
    expect(await aFavor(a)).toBe(0);
    const suelta = await partidaDe(c, -121, undefined, { subcuenta: '43000000', customerId: null, numeroDocumento: 'AB-7' });
    expect(await aFavor(a)).toBe(121);
    await prisma.partidaPendiente.delete({ where: { id: suelta.id } });
    expect(await aFavor(a)).toBe(0);
    // En la subcuenta de otro cliente, igual: solo afecta a los que la usan.
    const otro = await conAbono();
    await enLaGestoria(otro.c);
    await prisma.partidaPendiente.updateMany({ where: { companyId: E, incomeInvoiceId: g }, data: { subcuenta: '43009999' } });
    const ajena = await partidaDe(c, -121, undefined, { subcuenta: '43009999', customerId: null, numeroDocumento: 'AB-8' });
    expect(await aFavor(a)).toBe(121);
    expect(await aFavor(otro.a)).toBe(0);
    await prisma.partidaPendiente.delete({ where: { id: ajena.id } });
  });

  it('solo con la carga confirmada y el año llevado por la gestoría', async () => {
    const { c, a } = await conAbono();
    await enLaGestoria(c);
    expect(await aFavor(a)).toBe(0);
    await en2025(async () => expect(await aFavor(a)).toBe(121));
    await prisma.cargaArranque.update({ where: { id: carga }, data: { estado: 'DESHECHA' } });
    try {
      expect(await aFavor(a)).toBe(121);
    } finally {
      await prisma.cargaArranque.update({ where: { id: carga }, data: { estado: 'CONFIRMADA' } });
    }
  });
});

describe('un cobro de 2025 anulado en 2026', () => {
  it('con un pendiente de la gestoría: se cobra en la factura lo devuelto y sale en el mayor', async () => {
    const c = await nuevoCliente();
    const f = await emitir(c);
    await en2025(() => cobrar(f, '2025-12-20', 1000));
    const p = await partidaDe(c, 210, f);
    await expect(cobrar(f, hoyEspana())).rejects.toMatchObject({ statusCode: 409, details: { codigo: 'FACTURA_CON_PARTIDA_2026', partidaId: p.id } });
    expect(await devolverRecibo(f)).toMatchObject({ contraasiento: true });
    expect(await ficha(c)).toEqual({ facturado: 1210, cobrado: 0, pendiente: 1210, aFavor: 0 });
    expect(await mayor(c)).toEqual({ saldo: 1210, pendiente: 1210 });
    expect(await mayor(c, '2026-01-31')).toEqual({ saldo: 210, pendiente: 210 });
    expect(await listarCobros(E, 'INGRESO', f)).toMatchObject({ importePendiente: 1210, enPendienteDeGestoria: { partidaId: p.id, importe: 210, cobrableAqui: 1000 } });
    expect((await propuestas(1000)).find((x) => x.id === f)).toMatchObject({ pendiente: 1000, exacta: true });
    await expect(cobrar(f, hoyEspana(), 1210)).rejects.toMatchObject({ statusCode: 409, details: { partidaId: p.id } });
    await cobrar(f, hoyEspana(), 400);
    expect(await mayor(c)).toEqual({ saldo: 810, pendiente: 810 });
    const { cobro } = await cobrar(f, hoyEspana());
    expect(cobro.importe).toBe(600);
    expect(await ficha(c)).toEqual({ facturado: 1210, cobrado: 1000, pendiente: 210, aFavor: 0 });
    expect(await mayor(c)).toEqual({ saldo: 210, pendiente: 210 });
    expect((await propuestas(210)).map((x) => x.id)).not.toContain(f);
    await expect(cobrar(f, hoyEspana())).rejects.toMatchObject({ statusCode: 409 });
    await pagarPartida(p.id);
    expect(await ficha(c)).toEqual({ facturado: 1210, cobrado: 1210, pendiente: 0, aFavor: 0 });
    expect(await mayor(c)).toEqual({ saldo: 0, pendiente: 0 });
  });

  it('cobrada en la app en 2026 antes de traer el pendiente: la factura no vuelve a deberse', async () => {
    const c = await nuevoCliente();
    const entera = await emitir(c);
    await cobrar(entera, hoyEspana());
    await partidaDe(c, 1210, entera);
    expect(await listarCobros(E, 'INGRESO', entera)).toMatchObject({ importePendiente: 0, importePendienteCuenta: 0, estado: 'PAID' });
    const parte = await emitir(c);
    await cobrar(parte, hoyEspana(), 500);
    await partidaDe(c, 1210, parte, { numeroDocumento: 'F-2' });
    expect(await listarCobros(E, 'INGRESO', parte)).toMatchObject({ importePendiente: 710, importePendienteCuenta: 710 });
    expect(await ficha(c)).toMatchObject({ pendiente: 710 });
  });

  it('con un saldo a favor a nombre de la factura: se vuelve a cobrar el recibo entero', async () => {
    const c = await nuevoCliente();
    const f = await emitir(c);
    await en2025(() => cobrar(f, '2025-06-03'));
    await fechar2025(await abonar(f));
    await partidaDe(c, -121, f);
    await devolverRecibo(f);
    expect(await listarCobros(E, 'INGRESO', f)).toMatchObject({ importePendiente: 1210, enPendienteDeGestoria: { importe: 0, cobrableAqui: 1210 } });
    expect(await ficha(c)).toMatchObject({ pendiente: 1089 });
    expect(await mayor(c)).toEqual({ saldo: 1089, pendiente: 1089 });
    await cobrar(f, hoyEspana());
    expect(await mayor(c)).toEqual({ saldo: -121, pendiente: -121 });
  });

  it('sin pendiente de la gestoría: también sale en el mayor, y deja de salir al cobrarla', async () => {
    const c = await nuevoCliente();
    const f = await emitir(c);
    await en2025(() => cobrar(f, '2025-12-20'));
    await enLaGestoria(c);
    await devolverRecibo(f);
    expect(await ficha(c)).toMatchObject({ pendiente: 1210 });
    expect(await mayor(c)).toEqual({ saldo: 1210, pendiente: 1210 });
    await cobrar(f, hoyEspana());
    expect(await mayor(c)).toEqual({ saldo: 0, pendiente: 0 });
  });

  it('con un abono o una sustituta después: el mayor sigue casando', async () => {
    const preparar = async () => {
      const c = await nuevoCliente();
      const f = await emitir(c);
      await en2025(() => cobrar(f, '2025-12-20', 1000));
      const p = await partidaDe(c, 210, f);
      await devolverRecibo(f);
      return { c, f, p };
    };
    const uno = await preparar();
    await abonar(uno.f, 500); // -605: 210 del pendiente y 395 de lo devuelto
    expect(await mayor(uno.c)).toEqual({ saldo: 605, pendiente: 605 });
    expect((await listarCobros(E, 'INGRESO', uno.f)).enPendienteDeGestoria).toMatchObject({ importe: 0, cobrableAqui: 605 });
    await expect(cobrar(uno.f, hoyEspana(), 700)).rejects.toMatchObject({ statusCode: 400 });
    await cobrar(uno.f, hoyEspana());
    expect(await ficha(uno.c)).toEqual({ facturado: 605, cobrado: 605, pendiente: 0, aFavor: 0 });
    expect(await mayor(uno.c)).toEqual({ saldo: 0, pendiente: 0 });
    const dos = await preparar();
    await cobrar(dos.f, hoyEspana(), 300);
    const s = await sustituir(dos.f, 1200); // 1452
    expect(await mayor(dos.c)).toEqual({ saldo: 1152, pendiente: 1152 });
    await cobrar(s, hoyEspana());
    await pagarPartida(dos.p.id);
    expect(await ficha(dos.c)).toEqual({ facturado: 1452, cobrado: 1452, pendiente: 0, aFavor: 0 });
    expect(await mayor(dos.c)).toEqual({ saldo: 0, pendiente: 0 });
  });

  it('un cobro que la gestoría no contó: la factura no debe más de su total', async () => {
    const c = await nuevoCliente();
    const f = await emitir(c);
    await en2025(() => cobrar(f, '2025-12-30'));
    await partidaDe(c, 1210, f);
    expect(await ficha(c)).toMatchObject({ cobrado: 0, pendiente: 1210 });
    // El contraasiento se hace siempre: el banco lo ha cargado y tiene que poder conciliarse.
    expect(await devolverRecibo(f)).toMatchObject({ contraasiento: true });
    expect(await ficha(c)).toEqual({ facturado: 1210, cobrado: 0, pendiente: 1210, aFavor: 0 });
    // La diferencia con la contabilidad es el cobro que falta en la de la gestoría.
    expect(await mayor(c)).toEqual({ saldo: 2420, pendiente: 1210 });
    await expect(cobrar(f, hoyEspana())).rejects.toMatchObject({ statusCode: 409 });
  });

  it('de dos cobros, el que la gestoría sí contó: se vuelve a deber y a cobrar', async () => {
    const c = await nuevoCliente();
    const f = await emitir(c);
    const { cobro } = await en2025(() => cobrar(f, '2025-12-10', 300));
    await en2025(() => cobrar(f, '2025-12-30', 500)); // este no llegó a contarlo
    const p = await partidaDe(c, 910, f);
    expect(await ficha(c)).toMatchObject({ pendiente: 910 });
    expect(await anularCobroFactura(E, 'INGRESO', f, cobro.id, { fecha: hoyEspana() })).toMatchObject({ contraasiento: true });
    expect(await ficha(c)).toMatchObject({ pendiente: 1210, aFavor: 0 });
    expect(await mayor(c)).toEqual({ saldo: 1210, pendiente: 1210 });
    expect((await listarCobros(E, 'INGRESO', f)).enPendienteDeGestoria).toMatchObject({ partidaId: p.id, importe: 910, cobrableAqui: 300 });
  });

  it('el cobro está en la gestoría a cuenta, sin aplicar a la factura: también lleva contraasiento', async () => {
    const c = await nuevoCliente();
    const f = await emitir(c);
    await en2025(() => cobrar(f, '2025-12-30'));
    await partidaDe(c, 1210, f);
    await partidaDe(c, -1210, undefined, { numeroDocumento: 'Cobro a cuenta' });
    expect(await devolverRecibo(f)).toMatchObject({ contraasiento: true });
    expect(await mayor(c)).toMatchObject({ saldo: 1210 });
  });

  it('una devolución al cliente de 2025 que rechaza el banco en 2026: se le puede devolver otra vez', async () => {
    const preparar = async (devuelto: number) => {
      const c = await nuevoCliente();
      const f = await emitir(c);
      await en2025(() => cobrar(f, '2025-06-03'));
      const a = await abonar(f);
      await fechar2025(a);
      await en2025(() => cobrar(a, '2025-12-20', devuelto));
      await enLaGestoria(c);
      return { c, a };
    };
    const entera = await preparar(121);
    expect(await ficha(entera.c)).toMatchObject({ aFavor: 0 });
    await devolverRecibo(entera.a);
    expect(await ficha(entera.c)).toMatchObject({ pendiente: 0, aFavor: 121 });
    expect(await mayor(entera.c)).toEqual({ saldo: -121, pendiente: -121 });
    await cobrar(entera.a, hoyEspana());
    expect(await ficha(entera.c)).toMatchObject({ pendiente: 0, aFavor: 0 });
    expect(await mayor(entera.c)).toEqual({ saldo: 0, pendiente: 0 });
    // Con 50 todavía en un pendiente de la gestoría: esos se devuelven allí.
    const parte = await preparar(71);
    const p = await partidaDe(parte.c, -50, parte.a);
    await devolverRecibo(parte.a);
    expect(await mayor(parte.c)).toEqual({ saldo: -121, pendiente: -121 });
    expect((await propuestas(-71)).find((x) => x.id === parte.a)).toMatchObject({ pendiente: -71 });
    await expect(cobrar(parte.a, hoyEspana(), 121)).rejects.toMatchObject({ statusCode: 409, details: { partidaId: p.id } });
    await cobrar(parte.a, hoyEspana());
    expect(await ficha(parte.c)).toMatchObject({ pendiente: 0, aFavor: 50 });
    expect(await mayor(parte.c)).toEqual({ saldo: -50, pendiente: -50 });
    await expect(cobrar(parte.a, hoyEspana())).rejects.toMatchObject({ statusCode: 409 });
    await pagarPartida(p.id);
    expect(await ficha(parte.c)).toMatchObject({ pendiente: 0, aFavor: 0 });
    // La gestoría no llegó a contarla y trajo el abono entero: se le debe, y al anularla no cambia nada.
    const sinContar = await preparar(121);
    const q = await partidaDe(sinContar.c, -121, sinContar.a);
    expect(await ficha(sinContar.c)).toMatchObject({ pendiente: 0, aFavor: 121 });
    expect(await aFavor(sinContar.a)).toBe(121);
    expect(await listarCobros(E, 'INGRESO', sinContar.a)).toMatchObject({ aFavor: 121, enPendienteDeGestoria: { importe: 121, cobrableAqui: 0 } });
    expect(await mayor(sinContar.c)).toEqual({ saldo: -121, pendiente: -121 });
    await devolverRecibo(sinContar.a);
    expect(await ficha(sinContar.c)).toMatchObject({ pendiente: 0, aFavor: 121 });
    expect(await mayor(sinContar.c)).toMatchObject({ pendiente: -121 });
    await pagarPartida(q.id);
    expect(await ficha(sinContar.c)).toMatchObject({ pendiente: 0, aFavor: 0 });
  });

  it('de dos devoluciones, una rechazada y otra que la gestoría no contó: la rechazada se repite', async () => {
    const c = await nuevoCliente();
    const f = await emitir(c);
    await en2025(() => cobrar(f, '2025-06-03'));
    const a = await fechar2025(await abonar(f));
    const { cobro } = await en2025(() => cobrar(a, '2025-12-10', 71));
    await en2025(() => cobrar(a, '2025-12-30', 50));
    await partidaDe(c, -50, a);
    await anularCobroFactura(E, 'INGRESO', a, cobro.id, { fecha: hoyEspana() });
    expect(await ficha(c)).toMatchObject({ pendiente: 0, aFavor: 121 });
    expect(await mayor(c)).toEqual({ saldo: -121, pendiente: -121 });
    expect(await listarCobros(E, 'INGRESO', a)).toMatchObject({ aFavor: 121, enPendienteDeGestoria: { importe: 50, cobrableAqui: 71 } });
    await cobrar(a, hoyEspana());
    expect(await mayor(c)).toEqual({ saldo: -50, pendiente: -50 });
  });

  it('una parte la devolvió la app en 2025 y el banco la rechazó: repetida, no queda nada a favor', async () => {
    const c = await nuevoCliente();
    const f = await emitir(c);
    await en2025(() => cobrar(f, '2025-06-03'));
    const a = await fechar2025(await abonar(f));
    await en2025(() => cobrar(a, '2025-12-20', 50)); // los otros 71 los devolvió la gestoría
    await enLaGestoria(c);
    expect(await aFavor(a)).toBe(0);
    await devolverRecibo(a);
    expect(await aFavor(a)).toBe(50);
    await cobrar(a, hoyEspana());
    expect(await aFavor(a)).toBe(0);
    expect(await ficha(c)).toMatchObject({ pendiente: 0, aFavor: 0 });
    await expect(cobrar(a, hoyEspana())).rejects.toMatchObject({ statusCode: 400 });
  });

  it('la gestoría no descontó de ella un abono de 2025: se vuelve a cobrar el recibo entero', async () => {
    const c = await nuevoCliente();
    const f = await emitir(c);
    await en2025(() => cobrar(f, '2025-12-20', 1000));
    const a = await fechar2025(await abonar(f));
    await partidaDe(c, 210, f);
    expect(await ficha(c)).toMatchObject({ pendiente: 210, aFavor: 0 });
    await devolverRecibo(f);
    expect(await ficha(c)).toMatchObject({ pendiente: 1210, aFavor: 0 });
    expect(await mayor(c)).toEqual({ saldo: 1210, pendiente: 1210 });
    expect(await listarCobros(E, 'INGRESO', f)).toMatchObject({ importePendiente: 1210, enPendienteDeGestoria: { importe: 210, cobrableAqui: 1000 } });
    await cobrar(f, hoyEspana());
    expect(await mayor(c)).toEqual({ saldo: 210, pendiente: 210 });
    expect(await ficha(c)).toMatchObject({ pendiente: 210, aFavor: 0 });
    expect(await aFavor(a)).toBe(0);
  });

  it('una sustituta de 2025 con su pendiente: tampoco se cobra de más por un abono de dos facturas', async () => {
    const c = await nuevoCliente();
    const f = await emitir(c);
    await en2025(() => cobrar(f, '2025-06-03'));
    const o = await emitir(c);
    const s = await fechar2025(await sustituir(o, 1000));
    await partidaDe(c, 1210, s);
    await cobrar(await abonarVarias(c, [f, o]), hoyEspana());
    expect(await mayor(c)).toEqual({ saldo: 1089, pendiente: 1089 });
    expect((await listarCobros(E, 'INGRESO', s)).enPendienteDeGestoria).toMatchObject({ importe: 1089, cobrableAqui: 0 });
    await expect(cobrar(s, hoyEspana())).rejects.toMatchObject({ statusCode: 409 });
  });

  it('un abono de dos facturas devuelto en parte: en la que tiene pendiente no se cobra de más', async () => {
    const c = await nuevoCliente();
    const f1 = await emitir(c);
    await en2025(() => cobrar(f1, '2025-06-03'));
    const f2 = await emitir(c);
    const p = await partidaDe(c, 1210, f2);
    const a = await abonarVarias(c, [f1, f2]);
    expect(await aFavor(a)).toBe(121); // lo de F1, ya cobrada
    await cobrar(a, hoyEspana());
    // La ficha reparte lo devuelto entre las dos facturas: lo que cuadra es el total.
    const total = await ficha(c);
    expect(total.pendiente - total.aFavor).toBe(1089);
    expect(await mayor(c)).toEqual({ saldo: 1089, pendiente: 1089 });
    expect((await listarCobros(E, 'INGRESO', f2)).enPendienteDeGestoria).toMatchObject({ partidaId: p.id, importe: 1089, cobrableAqui: 0 });
    await expect(cobrar(f2, hoyEspana())).rejects.toMatchObject({ statusCode: 409 });
  });

  it('con otro abono pendiente aparte: se vuelve a cobrar el recibo entero', async () => {
    const c = await nuevoCliente();
    const f = await emitir(c);
    await en2025(() => cobrar(f, '2025-12-20', 1000));
    const a = await fechar2025(await abonar(f));
    const p = await partidaDe(c, 210, f);
    await partidaDe(c, -121, a, { numeroDocumento: 'ABONO' });
    await devolverRecibo(f);
    expect(await mayor(c)).toEqual({ saldo: 1089, pendiente: 1089 });
    expect((await listarCobros(E, 'INGRESO', f)).enPendienteDeGestoria).toMatchObject({ partidaId: p.id, importe: 210, cobrableAqui: 1000 });
    expect((await propuestas(1000)).find((x) => x.id === f)).toMatchObject({ pendiente: 1000 });
    await cobrar(f, hoyEspana());
    expect(await mayor(c)).toEqual({ saldo: 89, pendiente: 89 });
    expect(await ficha(c)).toMatchObject({ pendiente: 89, aFavor: 0 });
  });

  it('la que ya sustituía otra en 2025: lo que se cobra en la sustituta baja lo devuelto', async () => {
    const c = await nuevoCliente();
    const f = await emitir(c);
    await en2025(() => cobrar(f, '2025-12-20', 1000));
    const s = await fechar2025(await sustituir(f, 1200)); // 1452
    await partidaDe(c, 452, s);
    await devolverRecibo(f);
    expect(await mayor(c)).toEqual({ saldo: 1452, pendiente: 1452 });
    expect((await propuestas(1000)).find((x) => x.id === s)).toMatchObject({ pendiente: 1000 });
    await cobrar(s, hoyEspana());
    expect(await mayor(c)).toEqual({ saldo: 452, pendiente: 452 });
    expect(await ficha(c)).toEqual({ facturado: 1452, cobrado: 1000, pendiente: 452, aFavor: 0 });
  });
});
