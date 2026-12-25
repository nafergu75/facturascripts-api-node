/**
 * Conciliar movimientos del banco desde Tesoreria:
 *  - propuestas: los asientos que ya recogen el movimiento y las facturas
 *    pendientes que encajan, sin tener que saber ningun identificador;
 *  - con un asiento que ya existe solo se enlaza: no se apunta dos veces;
 *  - con una factura de venta o de gasto se registra el cobro o el pago, en la
 *    misma transaccion que marca el movimiento;
 *  - al anular el cobro o el asiento, el movimiento vuelve a quedar pendiente;
 *  - nada de otra empresa.
 *
 * Necesita MySQL.
 */
import { describe, it, expect, beforeAll } from '@jest/globals';
import { prisma } from '../config/database';
import { crearAsientoConApuntes } from '../services/asientos.service';
import { anularAsientoManual } from '../services/asientosManuales.service';
import { asegurarPlanContableEmpresa } from '../services/chart-of-accounts.service';
import { anularCobroFactura, listarCobros, registrarCobroFactura } from '../services/cobrosPagos.service';
import { incomeInvoicesService } from '../services/income-invoices.service';
import { cambiarEstadoPeriodo } from '../services/periodos.service';
import { treasuryService } from '../services/treasury.service';
import type { HttpError } from '../utils/http-errors';

const E = `conciliar-mov-${Date.now()}`;
const OTRA = `${E}-otra`;
let bancoId: string;
let banco2Id: string;
let bancoOtra: string;
let customerId: string;
let supplierId: string;

async function error(p: Promise<unknown>): Promise<HttpError> {
  try {
    await p;
  } catch (e) {
    return e as HttpError;
  }
  throw new Error('No ha fallado');
}

const movimiento = async (fecha: string, importe: number, concepto = 'Movimiento', cuentaBancariaId = bancoId, companyId = E) =>
  (await prisma.bankMovement.create({ data: { companyId, cuentaBancariaId, fecha, importe, concepto, origen: 'csv' } })).id;
const mov = (id: string) => prisma.bankMovement.findUniqueOrThrow({ where: { id } });
const numAsientos = () => prisma.journalEntry.count({ where: { companyId: E } });

async function asiento(fecha: string, importe: number, contra = '555', opciones: { invoiceType?: string; origen?: string } = {}, companyId = E): Promise<string> {
  const n = Math.abs(importe);
  const r = await crearAsientoConApuntes(companyId, {
    fecha,
    concepto: `Apunte de ${importe}`,
    origen: opciones.origen ?? 'AJUSTE_MANUAL',
    invoiceType: opciones.invoiceType,
    apuntes: [
      { subcuenta: '57200001', debe: importe > 0 ? n : 0, haber: importe > 0 ? 0 : n, concepto: 'Banco' },
      { subcuenta: contra, debe: importe > 0 ? 0 : n, haber: importe > 0 ? n : 0, concepto: 'Contrapartida' },
    ],
  });
  return String(r.asiento.idasiento);
}

async function venta(base: number, fecha = '2026-03-01') {
  return incomeInvoicesService.crearIngreso({
    companyId: E,
    customer: { id: customerId },
    fechaEmision: fecha,
    fechaVencimiento: '2099-12-31',
    lineas: [{ descripcion: 'Servicio', cantidad: 1, precioUnitario: base, tipoIva: 21 }],
  });
}

let nGasto = 0;
async function gasto(base: number, fecha = '2026-03-01') {
  nGasto += 1;
  const f = await prisma.expenseInvoice.create({
    data: {
      companyId: E,
      supplierId,
      serie: 'G',
      numero: nGasto,
      numeroCompleto: `G-${String(nGasto).padStart(4, '0')}`,
      numeroFacturaProveedor: `PROV-${nGasto}`,
      fechaEmision: fecha,
      fechaVencimiento: '2099-12-31',
      estado: 'CONFIRMED',
      baseTotal: base,
      ivaTotal: Math.round(base * 21) / 100,
      totalFactura: Math.round(base * 121) / 100,
    },
  });
  return f;
}

beforeAll(async () => {
  for (const id of [E, OTRA]) {
    await prisma.company.create({ data: { id, name: `Empresa ${id}`, fsBaseUrl: 'http://localhost', fsApiKeyEnc: 'k' } });
    await prisma.legalConfig.create({ data: { companyId: id, denominacion: `Empresa ${id}`, nif: 'B10000008' } });
    await asegurarPlanContableEmpresa(id);
    await prisma.chartOfAccounts.createMany({
      data: ['57200001', '57200002'].map((codigo) => ({ companyId: id, codigo, nombre: `Banco ${codigo}`, grupo: 5, nivel: 4, naturaleza: 'ACTIVO', tipoUso: 'BALANCE' })),
    });
  }
  const cuenta = async (companyId: string, iban: string, subcuentaCodigo: string) =>
    (await prisma.bankAccount.create({ data: { companyId, iban, subcuentaCodigo, bancoNombre: 'Banco' } })).id;
  bancoId = await cuenta(E, 'ES9121000418450200051332', '57200001');
  banco2Id = await cuenta(E, 'ES6000491500051234567892', '57200002');
  bancoOtra = await cuenta(OTRA, 'ES1001822370420201234567', '57200001');
  customerId = (await prisma.customer.create({ data: { companyId: E, nombreFiscal: 'Azulejos Peña SL', nifCif: 'B20000006' } })).id;
  supplierId = (await prisma.supplier.create({ data: { companyId: E, nombreFiscal: 'Suministros Pagos SL', nifCif: 'B30000004' } })).id;
}, 90_000);

describe('conciliar con un asiento que ya existe', () => {
  it('lo propone y lo enlaza sin crear otro asiento', async () => {
    const a = await asiento('2026-05-04', -90);
    const lejos = await asiento('2026-09-30', -90);
    const m = await movimiento('2026-05-06', -90);
    const { asientos } = await treasuryService.propuestasDeMovimiento(E, m);
    expect(asientos).toEqual([expect.objectContaining({ id: a, fecha: '2026-05-04', dias: 2 })]);
    expect(asientos.map((x) => x.id)).not.toContain(lejos);

    const antes = await numAsientos();
    await treasuryService.conciliarMovimiento(E, m, 'asiento', a, 'u1');
    expect(await numAsientos()).toBe(antes);
    expect(await mov(m)).toMatchObject({ conciliado: true, referencia: `asiento:${a}` });
  });

  it('ni con otro importe, ni con el signo contrario, ni en borrador, ni de otra empresa', async () => {
    const m = await movimiento('2026-05-10', -33);
    const malos = [await asiento('2026-05-10', -33.01), await asiento('2026-05-10', 33)];
    const borrador = await asiento('2026-05-10', -33);
    await prisma.journalEntry.update({ where: { id: borrador }, data: { estado: 'DRAFT' } });
    for (const id of [...malos, borrador]) expect((await error(treasuryService.conciliarMovimiento(E, m, 'asiento', id))).statusCode).toBe(400);
    const ajeno = await asiento('2026-05-10', -33, '555', {}, OTRA);
    expect((await error(treasuryService.conciliarMovimiento(E, m, 'asiento', ajeno))).statusCode).toBe(404);
    expect((await treasuryService.propuestasDeMovimiento(E, m)).asientos).toEqual([]);
    expect((await mov(m)).conciliado).toBe(false);
  });

  it('dos movimientos iguales a la vez no se quedan con el mismo asiento', async () => {
    const a = await asiento('2026-05-12', -47);
    const ms = [await movimiento('2026-05-12', -47), await movimiento('2026-05-12', -47)];
    const r = await Promise.allSettled(ms.map((m) => treasuryService.conciliarMovimiento(E, m, 'asiento', a)));
    expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    expect(await prisma.bankMovement.count({ where: { companyId: E, referencia: `asiento:${a}` } })).toBe(1);
  });

  it('un traspaso entre dos cuentas propias se casa con un movimiento de cada una', async () => {
    const m1 = await movimiento('2026-05-14', -500, 'Traspaso');
    const m2 = await movimiento('2026-05-14', 500, 'Traspaso', banco2Id);
    await treasuryService.conciliarMovimiento(E, m1, 'cuenta', '57200002');
    const gemelo = await movimiento('2026-05-14', -500, 'Otro igual');
    expect((await treasuryService.propuestasDeMovimiento(E, gemelo)).asientos).toEqual([]);
    const { asientos } = await treasuryService.propuestasDeMovimiento(E, m2);
    expect(asientos).toHaveLength(1);
    await treasuryService.conciliarMovimiento(E, m2, 'asiento', asientos[0].id);

    // Deshacer el primero anula el asiento: el segundo tambien queda pendiente.
    await treasuryService.deshacerConciliacion(E, m1, 'u1');
    expect(await mov(m1)).toMatchObject({ conciliado: false, referencia: null });
    expect(await mov(m2)).toMatchObject({ conciliado: false, referencia: null });
  });

  it('deshacer suelta el movimiento y no toca el asiento', async () => {
    const a = await asiento('2026-05-16', -61);
    const m = await movimiento('2026-05-16', -61);
    await treasuryService.conciliarMovimiento(E, m, 'asiento', a);
    await treasuryService.deshacerConciliacion(E, m, 'u1');
    expect(await mov(m)).toMatchObject({ conciliado: false, referencia: null });
    expect((await prisma.journalEntry.findUniqueOrThrow({ where: { id: a } })).estado).toBe('POSTED');
    expect((await treasuryService.propuestasDeMovimiento(E, m)).asientos.map((x) => x.id)).toEqual([a]);
  });

  it('anular el asiento manual, con el mes abierto o cerrado, deja el movimiento pendiente y sin proponer', async () => {
    const abierto = await asiento('2026-06-16', -62, '555', { invoiceType: 'MANUAL' });
    const cerrado = await asiento('2026-02-16', -63, '555', { invoiceType: 'MANUAL' });
    const m1 = await movimiento('2026-06-16', -62);
    const m2 = await movimiento('2026-02-16', -63);
    await treasuryService.conciliarMovimiento(E, m1, 'asiento', abierto);
    await cambiarEstadoPeriodo(E, 2026, 2, 'bloqueado');
    // Enlazar no apunta nada: vale con el mes bloqueado.
    await treasuryService.conciliarMovimiento(E, m2, 'asiento', cerrado);
    await anularAsientoManual(E, abierto, { motivo: 'prueba' }, 'u1');
    await anularAsientoManual(E, cerrado, { motivo: 'prueba', fecha: '2026-03-02' }, 'u1');
    for (const m of [m1, m2]) {
      expect(await mov(m)).toMatchObject({ conciliado: false, referencia: null });
      expect((await treasuryService.propuestasDeMovimiento(E, m)).asientos).toEqual([]);
    }
  });
});

describe('anular y casar a la vez', () => {
  it('con el mes cerrado, el movimiento no se queda casado con un cobro anulado', async () => {
    await cambiarEstadoPeriodo(E, 2026, 1, 'abierto');
    const casos: Array<{ f: string; cobro: string; asiento: string; m: string }> = [];
    for (let i = 0; i < 6; i++) {
      const f = await venta(1000 + i, '2026-01-10');
      const { cobro } = await registrarCobroFactura(E, 'INGRESO', f.id, { fecha: '2026-01-15', cuentaBancariaId: bancoId });
      casos.push({ f: f.id, cobro: cobro.id, asiento: cobro.asientoId!, m: await movimiento('2026-01-15', cobro.importe) });
    }
    await cambiarEstadoPeriodo(E, 2026, 1, 'bloqueado');
    for (const c of casos) {
      const [anula] = await Promise.allSettled([
        anularCobroFactura(E, 'INGRESO', c.f, c.cobro, { fecha: '2026-03-30' }),
        treasuryService.conciliarMovimiento(E, c.m, 'asiento', c.asiento),
      ]);
      expect(anula.status).toBe('fulfilled');
      expect((await mov(c.m)).conciliado).toBe(false);
    }
  });

  it('un asiento retirado al traer la contabilidad de la gestoria no se deshace con otro', async () => {
    const m = await movimiento('2026-05-18', -50);
    await treasuryService.conciliarMovimiento(E, m, 'cuenta', '626');
    await prisma.journalEntry.updateMany({ where: { companyId: E, invoiceId: m }, data: { estado: 'SUSTITUIDO' } });
    const antes = await numAsientos();
    expect((await error(treasuryService.deshacerConciliacion(E, m, 'u1'))).statusCode).toBe(409);
    expect(await numAsientos()).toBe(antes);
  });
});

describe('conciliar con una factura', () => {
  it('propone la venta que encaja, primero la exacta, y se puede buscar por nombre', async () => {
    const exacta = await venta(100);
    const mayor = await venta(300);
    const pequena = await venta(10);
    const m = await movimiento('2026-03-20', 121, 'TRANSF AZULEJOS');
    const { facturas } = await treasuryService.propuestasDeMovimiento(E, m);
    expect(facturas[0]).toMatchObject({ id: exacta.id, tipoOrigen: 'factura_ingreso', tercero: 'Azulejos Peña SL', pendiente: 121, exacta: true });
    expect(facturas.find((f) => f.id === mayor.id)).toMatchObject({ exacta: false });
    expect(facturas.map((f) => f.id)).not.toContain(pequena.id);
    expect((await treasuryService.propuestasDeMovimiento(E, m, 'pena')).facturas.length).toBeGreaterThan(0);
    expect((await treasuryService.propuestasDeMovimiento(E, m, 'zzz')).facturas).toEqual([]);
  });

  it('dos movimientos y un doble clic: un cobro por movimiento', async () => {
    const f = await venta(400);
    const m = await movimiento('2026-03-21', 121);
    const r = await Promise.allSettled([1, 2].map(() => treasuryService.conciliarMovimiento(E, m, 'factura_ingreso', f.id, 'u1')));
    expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    const cobros = await listarCobros(E, 'INGRESO', f.id);
    expect(cobros).toMatchObject({ importeCobrado: 121, importePendiente: 363 });
    expect((await mov(m)).referencia).toBe(`cobro:${cobros.cobros[0].id}`);
  });

  it('paga una factura de gasto con una salida, y anular el pago deja el movimiento pendiente', async () => {
    const f = await gasto(200);
    const m = await movimiento('2026-03-22', -242);
    const { facturas } = await treasuryService.propuestasDeMovimiento(E, m);
    expect(facturas[0]).toMatchObject({ id: f.id, tipoOrigen: 'factura_gasto', numeroProveedor: f.numeroFacturaProveedor, exacta: true });
    await treasuryService.conciliarMovimiento(E, m, 'factura_gasto', f.id, 'u1');
    const pagos = await listarCobros(E, 'GASTO', f.id);
    expect(pagos).toMatchObject({ importePendiente: 0, estado: 'PAGADA' });
    const lineas = await prisma.journalEntryLine.findMany({ where: { entryId: pagos.cobros[0].asientoId! } });
    expect(lineas.find((l) => l.accountCode === '57200001')).toMatchObject({ debe: 0, haber: 242 });

    expect((await error(treasuryService.deshacerConciliacion(E, m, 'u1'))).statusCode).toBe(409);
    await anularCobroFactura(E, 'GASTO', f.id, pagos.cobros[0].id);
    expect(await mov(m)).toMatchObject({ conciliado: false, referencia: null });
  });

  it('un cobro ya registrado en la factura se enlaza, no se cobra otra vez', async () => {
    const f = await venta(150);
    const { cobro } = await registrarCobroFactura(E, 'INGRESO', f.id, { fecha: '2026-03-23', cuentaBancariaId: bancoId });
    const m = await movimiento('2026-03-24', 181.5);
    const p = await treasuryService.propuestasDeMovimiento(E, m);
    expect(p.asientos.map((a) => a.id)).toEqual([cobro.asientoId]);
    expect(p.facturas.map((x) => x.id)).not.toContain(f.id);
    await treasuryService.conciliarMovimiento(E, m, 'asiento', cobro.asientoId);
    await anularCobroFactura(E, 'INGRESO', f.id, cobro.id);
    expect((await mov(m)).conciliado).toBe(false);
  });

  it('los conciliados antes (solo con la factura) no se proponen otra vez y se sueltan al anular', async () => {
    const f = await venta(160);
    const { cobro } = await registrarCobroFactura(E, 'INGRESO', f.id, { fecha: '2026-03-25', cuentaBancariaId: bancoId });
    const viejo = await movimiento('2026-03-25', 193.6);
    await prisma.bankMovement.update({ where: { id: viejo }, data: { conciliado: true, referencia: `factura:${f.id}` } });
    const m = await movimiento('2026-03-25', 193.6);
    expect((await treasuryService.propuestasDeMovimiento(E, m)).asientos).toEqual([]);
    await anularCobroFactura(E, 'INGRESO', f.id, cobro.id);
    expect((await mov(viejo)).conciliado).toBe(false);
  });

  it('el sentido del dinero manda: una salida no cobra una venta ni una entrada paga un gasto', async () => {
    const v = await venta(500);
    const g = await gasto(500);
    const sale = await movimiento('2026-03-26', -605);
    const entra = await movimiento('2026-03-26', 605);
    expect((await error(treasuryService.conciliarMovimiento(E, sale, 'factura_ingreso', v.id))).message).toMatch(/salida/);
    expect((await error(treasuryService.conciliarMovimiento(E, entra, 'factura_gasto', g.id))).message).toMatch(/entrada/);
    expect((await listarCobros(E, 'INGRESO', v.id)).importeCobrado).toBe(0);
  });

  it('una entrada es la devolucion de un abono de proveedor', async () => {
    const abono = await gasto(-70);
    const m = await movimiento('2026-03-27', 84.7);
    const p = await treasuryService.propuestasDeMovimiento(E, m);
    expect(p.facturas[0]).toMatchObject({ id: abono.id, pendiente: -84.7, exacta: true });
    await treasuryService.conciliarMovimiento(E, m, 'factura_gasto', abono.id);
    expect((await listarCobros(E, 'GASTO', abono.id)).importePendiente).toBe(0);
  });
});

describe('aislamiento y recuento', () => {
  it('no se ve ni se concilia un movimiento de otra empresa', async () => {
    const m = await movimiento('2026-05-20', -10, 'Ajeno', bancoOtra, OTRA);
    expect((await error(treasuryService.propuestasDeMovimiento(E, m))).statusCode).toBe(404);
    expect((await error(treasuryService.deshacerConciliacion(E, m))).statusCode).toBe(404);
    expect([400, 404]).toContain((await error(treasuryService.conciliarMovimiento(E, m, 'cuenta', '626'))).statusCode);
  });

  it('cada cuenta dice cuantos movimientos tiene de verdad, no los de la muestra', async () => {
    for (let i = 0; i < 7; i++) await movimiento('2026-07-01', -1 - i, 'Pendiente', banco2Id);
    const [pendientes, conciliados] = await Promise.all([false, true].map((conciliado) => prisma.bankMovement.count({ where: { cuentaBancariaId: banco2Id, conciliado } })));
    const cuenta = (await treasuryService.listarCuentasBancarias(E)).find((c) => c.id === banco2Id)!;
    expect(cuenta).toMatchObject({ pendientes, conciliados });
    expect(cuenta.pendientes).toBeGreaterThan(5);
    expect(cuenta.movimientos).toHaveLength(5);
  });
});

describe('los productos de una venta son del catalogo de la empresa', () => {
  const lineaCon = (productoServicioId: string) => ({ descripcion: 'Azulejo', cantidad: 1, precioUnitario: 10, tipoIva: 21, productoServicioId });
  const borrador = (productoServicioId: string) =>
    incomeInvoicesService.crearIngreso({ companyId: E, customer: { id: customerId }, fechaEmision: '2026-04-01', fechaVencimiento: '2099-12-31', borrador: true, lineas: [lineaCon(productoServicioId)] });

  it('el de otra empresa se rechaza al crear y al editar', async () => {
    const propio = (await prisma.product.create({ data: { companyId: E, referencia: 'A1' } })).id;
    const ajeno = (await prisma.product.create({ data: { companyId: OTRA, referencia: 'A1' } })).id;
    expect(await error(borrador(ajeno))).toMatchObject({ statusCode: 400, message: expect.stringMatching(/Línea 1.*catálogo/) });
    const f = await borrador(propio);
    expect((await error(incomeInvoicesService.actualizarBorrador(E, f.id, { lineas: [lineaCon(ajeno)] } as never))).statusCode).toBe(400);
    await incomeInvoicesService.actualizarBorrador(E, f.id, { lineas: [lineaCon(propio)] } as never);
    expect(await prisma.incomeInvoiceLine.count({ where: { productoServicioId: ajeno } })).toBe(0);
  });
});
