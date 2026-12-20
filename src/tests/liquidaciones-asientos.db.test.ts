/**
 * MC-01, asientos fiscales sobre BD real:
 *  - liquidación del IVA del 303 presentado (472/477 contra 4750/4700/4709),
 *    con sus bloqueos (repetido, sin presentar, descuadre con la [46]) y su
 *    anulación; también el 4T de un año ya cerrado, con fecha del siguiente;
 *  - asiento del Impuesto sobre Sociedades (6300 contra 473/4752);
 *  - aplicación del resultado en el año siguiente (129 contra 112/113/526);
 *  - avisos de la vista previa del cierre.
 *
 * Necesita MySQL. Reloj falso (solo Date) para poder presentar los 303.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import { prisma } from '../config/database';
import { errorMiddleware } from '../middleware/error.middleware';
import borradoresAeatRoutes from '../routes/borradores-aeat.routes';
import periodosRoutes from '../routes/periodos.routes';
import { asegurarPlanContableEmpresa } from '../services/chart-of-accounts.service';
import { crearAsientoConApuntes } from '../services/asientos.service';
import { presentarDeclaracion } from '../services/declaracionesAeat/presentar';
import { proveedoresService } from '../services/proveedores.service';
import { registrarGasto } from '../services/expense-invoices.service';
import { ejecutarCierreEjercicio, previsualizarCierre } from '../services/cierreEjercicio.service';
import { cambiarBloqueoMes } from '../services/periodos.service';
import { aCentimos } from '../utils/money';
import { controlCif } from '../utils/nif';
import { relojEn, relojReal } from './reloj-falso';

const SUFIJO = Date.now();
let n = 0;
function cif(): string {
  const siete = String(2000000 + ((SUFIJO + n++ * 7919) % 7999999)).slice(0, 7);
  return `B${siete}${controlCif(siete).cifra}`;
}

async function empresa(nombre: string, tipoSociedad = 'SL'): Promise<string> {
  const E = `liq-${nombre}-${SUFIJO}`;
  await prisma.company.create({ data: { id: E, name: `Liquidaciones ${nombre} SL`, fsBaseUrl: 'http://localhost', fsApiKeyEnc: 'k' } });
  await prisma.legalConfig.create({ data: { companyId: E, denominacion: `Liquidaciones ${nombre}, S.L.`, nif: cif(), telefono: '963 11 22 33', personaContacto: 'Gómez Ruiz Ana', tipoSociedad } });
  await asegurarPlanContableEmpresa(E);
  return E;
}

function app(companyId: string, permisos?: string[]) {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => {
    req.user = {
      userId: 'u-liq',
      email: 'contable@test.local',
      roles: ['contable'],
      companies: [companyId],
      rolesPorEmpresa: { [companyId]: ['contable'] },
      ...(permisos ? { permisosPorEmpresa: { [companyId]: permisos } } : {}),
    } as never;
    req.companyId = companyId;
    next();
  });
  a.use('/tax-models', borradoresAeatRoutes);
  a.use('/periodos', periodosRoutes);
  a.use(errorMiddleware);
  return a;
}

/** Saldo (debe − haber, euros) de las cuentas con ese prefijo en asientos POSTED. */
async function saldo(E: string, prefijo: string): Promise<number> {
  const ls = await prisma.journalEntryLine.findMany({ where: { companyId: E, accountCode: { startsWith: prefijo }, entry: { estado: 'POSTED' } } });
  return ls.reduce((s, l) => s + aCentimos(Number(l.debe)) - aCentimos(Number(l.haber)), 0) / 100;
}

const apunte = (subcuenta: string, debe: number, haber: number) => ({ subcuenta, concepto: subcuenta, debe, haber });
async function asiento(
  E: string,
  fecha: string,
  apuntes: ReturnType<typeof apunte>[],
  concepto = 'Movimiento de prueba',
  factura?: { origen: string; invoiceId: string },
) {
  await crearAsientoConApuntes(E, { fecha, concepto, apuntes, origen: factura?.origen ?? 'TESORERIA', invoiceId: factura?.invoiceId, invoiceType: factura ? 'INGRESO' : undefined, exigirCuadre: true });
}

let numero = 0;
/**
 * Venta al 21 % en el registro (para el 303) y su asiento (430 / 700 y 477),
 * enlazado a la factura: sin el enlace seria una venta sin asiento y el cierre
 * no dejaria cerrar (CAL-02).
 */
async function venta(E: string, cliente: string, fecha: string, base: number) {
  numero += 1;
  const iva = Math.round(base * 21) / 100;
  const f = await prisma.incomeInvoice.create({
    data: {
      companyId: E,
      customerId: cliente,
      serie: 'L',
      numero,
      numeroCompleto: `L-${numero}`,
      fechaEmision: fecha,
      fechaVencimiento: fecha,
      tipoOperacion: 'NACIONAL',
      baseTotal: base,
      ivaTotal: iva,
      totalFactura: base + iva,
      lineas: { create: [{ descripcion: 'Venta', cantidad: 1, precioUnitario: base, baseLine: base, ivaImporte: iva, tipoIva: 21 }] },
    },
  });
  await asiento(E, fecha, [apunte('430', base + iva, 0), apunte('700', 0, base), apunte('477', 0, iva)], `Venta L-${numero}`, {
    origen: 'FACTURA_INGRESO',
    invoiceId: f.id,
  });
}

/** Compra al 21 % contabilizada (asiento 6xx y 472, y entra en el 303). */
async function compra(E: string, proveedor: string, fecha: string, base: number) {
  numero += 1;
  await registrarGasto(
    E,
    { proveedor: { id: proveedor }, numeroFacturaProveedor: `C-${numero}`, fechaEmision: fecha, tipoGasto: 'COMPRA', lineas: [{ descripcion: 'Material', cantidad: 1, precioUnitario: base, tipoIva: 21 }] },
    { contabilizar: 'POSTED' },
  );
}

async function preparar(nombre: string, trimestres: Array<[number, string]>) {
  const E = await empresa(nombre);
  const cliente = (await prisma.customer.create({ data: { companyId: E, nombreFiscal: 'Cliente Turia, S.L.', nifCif: cif(), pais: 'ES', cp: '46001' } })).id;
  const proveedor = (await proveedoresService.create(E, { nombreFiscal: 'Suministros Sanz SL', nifCif: cif(), cp: '46001' })).id;
  for (const [ejercicio, mesDia] of trimestres) {
    await venta(E, cliente, `${ejercicio}-${mesDia}`, 3500); // 735 de IVA
    await compra(E, proveedor, `${ejercicio}-${mesDia}`, 1750); // 367,50
  }
  return E;
}

let justificante = 0;
const presentar = (E: string, ejercicio: number, periodo: string) =>
  presentarDeclaracion(E, 'u-liq', '303', ejercicio, periodo, { numero: `303${ejercicio}${String(SUFIJO % 100000).padStart(5, '0')}${++justificante}`, fecha: '2028-01-20' });

beforeEach(() => relojEn('2028-02-01T10:00:00Z'));
afterEach(relojReal);

describe('liquidación del IVA del 303', () => {
  let E: string;
  beforeAll(async () => {
    relojEn('2028-02-01T10:00:00Z');
    E = await preparar('iva', [
      [2027, '02-10'],
      [2027, '05-10'],
      [2027, '08-10'],
      [2027, '11-10'],
    ]);
    for (const p of ['1T', '2T', '3T']) await presentar(E, 2027, p);
    relojReal();
  });

  it('antes de liquidar, la 472 y la 477 acumulan el IVA del año', async () => {
    expect(await saldo(E, '472')).toBe(1470);
    expect(await saldo(E, '477')).toBe(-2940);
  });

  it('sin permiso de escritura: 403', async () => {
    const r = await request(app(E, ['impuestos:read', 'contabilidad:read'])).post('/tax-models/303/liquidacion-iva').send({ ejercicio: 2027, periodo: '1T' });
    expect(r.status).toBe(403);
  });

  it('liquida el 1T a fin de trimestre: Debe 477 / Haber 472 y 4750, con su auditoría', async () => {
    const r = await request(app(E)).post('/tax-models/303/liquidacion-iva').send({ ejercicio: 2027, periodo: '1T' });
    expect(r.status).toBe(201);
    const a = await prisma.journalEntry.findUniqueOrThrow({ where: { id: r.body.data.asiento.asientoId }, include: { lineas: true } });
    expect(a).toMatchObject({ estado: 'POSTED', invoiceType: 'LIQUIDACION_IVA', invoiceId: '303-2027-1T', descripcion: 'Liquidación del IVA del 1T de 2027 (modelo 303)' });
    expect(a.fecha.toISOString().slice(0, 10)).toBe('2027-03-31');
    expect(a.lineas.map((l) => [l.accountCode, Number(l.debe), Number(l.haber)]).sort()).toEqual([
      ['472', 0, 367.5],
      ['4750', 0, 367.5],
      ['477', 735, 0],
    ]);
    expect(await prisma.chartOfAccounts.findFirst({ where: { companyId: E, codigo: '4750' } })).not.toBeNull();
    expect(await prisma.auditLog.count({ where: { companyId: E, action: 'LIQUIDACION_IVA' } })).toBe(1);
  });

  it('no se repite: el mismo trimestre, un mes suyo o un periodo sin presentar dan 409', async () => {
    const r1 = await request(app(E)).post('/tax-models/303/liquidacion-iva').send({ ejercicio: 2027, periodo: '1T' });
    expect([r1.status, r1.body.error?.details?.motivo ?? r1.body.details?.motivo]).toEqual([409, 'ya_liquidado']);
    const r2 = await request(app(E)).post('/tax-models/303/liquidacion-iva').send({ ejercicio: 2027, periodo: '02' });
    expect(r2.status).toBe(409);
    expect(JSON.stringify(r2.body)).toMatch(/ya_liquidado/);
    const r3 = await request(app(E)).post('/tax-models/303/liquidacion-iva').send({ ejercicio: 2027, periodo: '4T' });
    expect(r3.status).toBe(409);
    expect(JSON.stringify(r3.body)).toMatch(/sin_presentar/);
  });

  it('con el 2T y el 3T queda solo el 4T en la 472 y la 477', async () => {
    for (const periodo of ['2T', '3T']) expect((await request(app(E)).post('/tax-models/303/liquidacion-iva').send({ ejercicio: 2027, periodo })).status).toBe(201);
    expect(await saldo(E, '472')).toBe(367.5);
    expect(await saldo(E, '477')).toBe(-735);
    expect(await saldo(E, '4750')).toBe(-1102.5);
  });

  it('la vista previa enseña el asiento hecho y que no ha cambiado nada', async () => {
    const r = await request(app(E)).get('/tax-models/303/liquidacion-iva').query({ ejercicio: 2027, periodo: '1T' });
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({ presentado: true, resultadoContable: 367.5, resultado303: 367.5, diferencia: 0, descuadrado: false });
    expect(r.body.data.asiento).not.toBeNull();
  });

  it('anular con el mes abierto lo deja REVERSED y se puede volver a liquidar', async () => {
    const r = await request(app(E)).post('/tax-models/303/liquidacion-iva/anular').send({ ejercicio: 2027, periodo: '3T' });
    expect(r.status).toBe(200);
    expect(r.body.data.contraasiento).toBeNull();
    expect(await saldo(E, '4750')).toBe(-735);
    expect((await request(app(E)).post('/tax-models/303/liquidacion-iva').send({ ejercicio: 2027, periodo: '3T' })).status).toBe(201);
  });

  it('con marzo bloqueado: una fecha de anulación bloqueada da 400; con una abierta, contraasiento y se puede repetir', async () => {
    await cambiarBloqueoMes(E, 2027, 3, 'bloqueado', { confirmar: true });
    const sin = await request(app(E)).post('/tax-models/303/liquidacion-iva/anular').send({ ejercicio: 2027, periodo: '1T', fecha: '2027-03-31' });
    expect(sin.status).toBe(400);
    const con = await request(app(E)).post('/tax-models/303/liquidacion-iva/anular').send({ ejercicio: 2027, periodo: '1T', fecha: '2027-04-30' });
    expect(con.status).toBe(200);
    expect(con.body.data.contraasiento).not.toBeNull();
    const original = await prisma.journalEntry.findFirstOrThrow({ where: { companyId: E, invoiceId: '303-2027-1T', descripcion: { startsWith: 'Liquidación' } } });
    expect(original).toMatchObject({ estado: 'POSTED', invoiceType: 'LIQUIDACION_IVA_ANULADA' });
    const otra = await request(app(E)).post('/tax-models/303/liquidacion-iva').send({ ejercicio: 2027, periodo: '1T', fecha: '2027-04-30' });
    expect(otra.status).toBe(201);
    expect(await saldo(E, '4750')).toBe(-1102.5);
  });
});

describe('liquidación del IVA que no cuadra con la [46]', () => {
  it('un apunte suelto a la 472 bloquea con la diferencia; aceptándola, se apunta lo de la contabilidad', async () => {
    relojEn('2028-02-01T10:00:00Z');
    const E = await preparar('desc', [[2027, '02-10']]);
    await asiento(E, '2027-02-20', [apunte('472', 10, 0), apunte('572', 0, 10)]);
    await presentar(E, 2027, '1T');
    const r = await request(app(E)).post('/tax-models/303/liquidacion-iva').send({ ejercicio: 2027, periodo: '1T' });
    expect(r.status).toBe(409);
    expect(JSON.stringify(r.body)).toMatch(/descuadre_303/);
    expect(JSON.stringify(r.body)).toMatch(/"contabilidad":357\.5/);
    expect(JSON.stringify(r.body)).toMatch(/"modelo":367\.5/);
    expect(JSON.stringify(r.body)).toMatch(/"diferencia":-10/);
    const ok = await request(app(E)).post('/tax-models/303/liquidacion-iva').send({ ejercicio: 2027, periodo: '1T', aceptarDiferencias: true });
    expect(ok.status).toBe(201);
    expect(await saldo(E, '4750')).toBe(-357.5);
  });
});

describe('liquidación del 4T de un año ya cerrado', () => {
  it('sin fecha da 400 (diciembre cerrado); con fecha del año siguiente cancela la 472 y la 477', async () => {
    relojEn('2028-02-01T10:00:00Z');
    const E = await preparar('cerrado', [[2026, '11-10']]);
    await presentar(E, 2026, '4T');
    await ejecutarCierreEjercicio(E, 2026);
    const sin = await request(app(E)).post('/tax-models/303/liquidacion-iva').send({ ejercicio: 2026, periodo: '4T' });
    expect(sin.status).toBe(400);
    const con = await request(app(E)).post('/tax-models/303/liquidacion-iva').send({ ejercicio: 2026, periodo: '4T', fecha: '2027-01-01' });
    expect(con.status).toBe(201);
    expect(await saldo(E, '472')).toBe(0);
    expect(await saldo(E, '477')).toBe(0);
  });
});

describe('Impuesto sobre Sociedades y aplicación del resultado', () => {
  let E: string;
  beforeAll(async () => {
    E = await empresa('is');
    await asiento(E, '2026-01-10', [apunte('572', 3000, 0), apunte('100', 0, 3000)], 'Capital social');
    await asiento(E, '2026-03-10', [apunte('572', 700, 0), apunte('700', 0, 700)]);
    await asiento(E, '2026-04-10', [apunte('600', 150, 0), apunte('572', 0, 150)]);
  });

  it('sin cifra de negocios del año anterior, 409: el tipo sería provisional', async () => {
    const r = await request(app(E)).post('/tax-models/200/asiento-impuesto').send({ ejercicio: 2026 });
    expect(r.status).toBe(409);
    expect(JSON.stringify(r.body)).toMatch(/sin_cifra_negocios/);
  });

  it('el cierre avisa de que falta el impuesto, sin bloquear', async () => {
    const v = await previsualizarCierre(E, 2026);
    expect(v.avisos.join(' ')).toMatch(/Impuesto sobre Sociedades/);
    expect(v.puedeCerrar).toBe(true);
  });

  it('apunta el 6300 contra la 4752 a 31/12 con la cuota del 200, y el resultado queda después de impuestos', async () => {
    const r = await request(app(E)).post('/tax-models/200/asiento-impuesto').send({ ejercicio: 2026, opciones: { incnAnterior: '100000' } });
    expect(r.status).toBe(201);
    expect(r.body.data.cuota).toBe(104.5);
    expect(r.body.data.asiento.fecha).toBe('2026-12-31');
    expect(await saldo(E, '6300')).toBe(104.5);
    expect(await saldo(E, '4752')).toBe(-104.5);
    const v = await previsualizarCierre(E, 2026);
    expect(v.resultado).toBe(445.5);
    expect(v.avisos.join(' ')).not.toMatch(/Impuesto sobre Sociedades/);
  });

  it('la vista previa no ve diferencias con lo apuntado, y no se repite', async () => {
    const g = await request(app(E)).get('/tax-models/200/asiento-impuesto').query({ ejercicio: 2026, incnAnterior: '100000' });
    expect(g.body.data).toMatchObject({ cuota: 104.5, descuadrado: false });
    const r = await request(app(E)).post('/tax-models/200/asiento-impuesto').send({ ejercicio: 2026, opciones: { incnAnterior: '100000' } });
    expect(r.status).toBe(409);
    expect(JSON.stringify(r.body)).toMatch(/ya_contabilizado/);
  });

  it('anular con todo abierto lo deja REVERSED, sin contraasiento', async () => {
    const antes = await prisma.journalEntry.count({ where: { companyId: E } });
    const r = await request(app(E)).post('/tax-models/200/asiento-impuesto/anular').send({ ejercicio: 2026 });
    expect(r.status).toBe(200);
    expect(await prisma.journalEntry.count({ where: { companyId: E } })).toBe(antes);
    expect(await saldo(E, '6300')).toBe(0);
    expect((await request(app(E)).post('/tax-models/200/asiento-impuesto').send({ ejercicio: 2026, opciones: { incnAnterior: '100000' } })).status).toBe(201);
  });

  it('cerrado 2026: el impuesto ya no se apunta ni se anula (409 ejercicio_cerrado)', async () => {
    await ejecutarCierreEjercicio(E, 2026);
    const a = await request(app(E)).post('/tax-models/200/asiento-impuesto/anular').send({ ejercicio: 2026 });
    expect(a.status).toBe(409);
    expect(JSON.stringify(a.body)).toMatch(/ejercicio_cerrado/);
  });

  it('aplicación: la vista previa propone la reserva legal mínima y el resto a voluntarias', async () => {
    const r = await request(app(E)).get('/periodos/cierre/aplicacion-resultado').query({ ejercicio: 2026 });
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({ resultado: 445.5, reservaLegalMinima: 44.55, propuesta: { reservaLegal: 44.55, reservasVoluntarias: 400.95 } });
  });

  it('aplicación: fecha fuera de 2027, reparto que no suma o reserva legal baja sin confirmar se rechazan', async () => {
    const post = (body: object) => request(app(E)).post('/periodos/cierre/aplicacion-resultado').query({ ejercicio: 2026 }).send(body);
    expect((await post({ fecha: '2026-12-31', destino: { reservasVoluntarias: 445.5 } })).status).toBe(400);
    expect((await post({ fecha: '2028-01-10', destino: { reservasVoluntarias: 445.5 } })).status).toBe(400);
    const suma = await post({ fecha: '2027-06-30', destino: { reservaLegal: 44.55, reservasVoluntarias: 400.45 } });
    expect(suma.status).toBe(400);
    expect(JSON.stringify(suma.body)).toMatch(/"diferencia":0\.5/);
    const rl = await post({ fecha: '2027-06-30', destino: { dividendos: 200, reservasVoluntarias: 245.5 } });
    expect(rl.status).toBe(409);
    expect(JSON.stringify(rl.body)).toMatch(/reserva_legal/);
  });

  it('aplicación confirmada: salda la 129, crea la 526 y ya no se puede deshacer el cierre hasta anularla', async () => {
    const r = await request(app(E))
      .post('/periodos/cierre/aplicacion-resultado')
      .query({ ejercicio: 2026 })
      .send({ fecha: '2027-06-30', destino: { dividendos: 200, reservasVoluntarias: 245.5 }, confirmar: true });
    expect(r.status).toBe(201);
    expect(await saldo(E, '129')).toBe(0);
    expect(await saldo(E, '526')).toBe(-200);
    expect(await prisma.chartOfAccounts.findFirst({ where: { companyId: E, codigo: '526' } })).not.toBeNull();
    const otra = await request(app(E)).post('/periodos/cierre/aplicacion-resultado').query({ ejercicio: 2026 }).send({ fecha: '2027-06-30', destino: { reservasVoluntarias: 445.5 } });
    expect(otra.status).toBe(409);
    expect(JSON.stringify(otra.body)).toMatch(/ya_aplicado/);
    expect((await previsualizarCierre(E, 2026)).puedeDeshacer).toBe(false);
    const d = await request(app(E)).delete('/periodos/cierre/aplicacion-resultado').query({ ejercicio: 2026 });
    expect(d.status).toBe(200);
    expect((await previsualizarCierre(E, 2026)).puedeDeshacer).toBe(true);
    expect(await saldo(E, '129')).toBe(-445.5);
  });

  it('el cierre de 2027 avisa de la 129 sin aplicar', async () => {
    expect((await previsualizarCierre(E, 2027)).avisos.join(' ')).toMatch(/sin aplicar/);
  });

  it('sin cerrar el año: 409 sin_cerrar', async () => {
    const r = await request(app(E)).post('/periodos/cierre/aplicacion-resultado').query({ ejercicio: 2027 }).send({ fecha: '2028-06-30', destino: {} });
    expect(r.status).toBe(409);
    expect(JSON.stringify(r.body)).toMatch(/sin_cerrar/);
  });
});

describe('persona física', () => {
  it('ni impuesto sobre sociedades ni aplicación del resultado', async () => {
    const E = await empresa('auto', 'AUTONOMO');
    const r = await request(app(E)).post('/tax-models/200/asiento-impuesto').send({ ejercicio: 2026, opciones: { incnAnterior: '100000' } });
    expect(r.status).toBe(409);
    expect(JSON.stringify(r.body)).toMatch(/persona_fisica/);
  });
});
