/**
 * D18: idempotencia de cobros y pagos. La pantalla manda una clave por cada cobro o pago
 * (una por apertura del diálogo). Si la misma petición llega dos veces (doble clic, reintento
 * tras un corte de red), el servidor devuelve el cobro ya creado: un solo cobro, un solo
 * asiento y una sola fila de rastro. Sin clave, todo como siempre: dos cobros parciales
 * iguales son dos cobros legítimos.
 * App REAL para las rutas. Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterAll, jest } from '@jest/globals';
import { randomBytes, randomUUID } from 'crypto';
import request from 'supertest';
import { createApp } from '../app';
import { prisma } from '../config/database';
import { authService } from '../services/auth.service';
import { liquidarPartida, type DatosLiquidacion } from '../services/arranque/partidas.service';
import { anularCobroFactura, registrarCobroFactura, type DatosCobro } from '../services/cobrosPagos.service';
import { expenseInvoicesService } from '../services/expense-invoices.service';
import { incomeInvoicesService } from '../services/income-invoices.service';
import { hashPassword } from '../utils/password';
import { esClaveRepetida } from '../utils/reintento';
import { BD_DE_PRUEBAS, empresaDePrueba, linea, type EmpresaDePrueba } from './b9-ayuda-ventas';
import { AJUSTES_A, ficherosEmpresaA } from './fixtures/arranque/generar';
import { empresaDePrueba as empresaDeArranque, traerCarga } from './fixtures/arranque/importar';

const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;
const BANCO = '57200001';
const SUF = `${Date.now()}${randomBytes(3).toString('hex')}`;
/** Empresa con la contabilidad de 2026 traída: tiene partidas pendientes. */
const EP = `d18p-${SUF}`;

let e: EmpresaDePrueba;
let bancoId = '';
let proveedorId = '';
let idUsuario = '';
let pidePartidas: (ruta: string, cuerpo: object) => Promise<{ status: number; body: any }>;
let usuarioPartidas = '';

const clave = () => randomUUID();
type Repetible = { repetido?: boolean };

async function venta(precio = 100): Promise<string> {
  const f = await incomeInvoicesService.crearIngreso({
    companyId: e.id,
    customer: { id: e.clienteId },
    fechaEmision: '2026-11-08',
    fechaVencimiento: '2099-12-31',
    lineas: [linea(precio)],
  });
  return f.id;
}
async function gasto(precio = 100): Promise<string> {
  const g = await expenseInvoicesService.crearGasto({
    companyId: e.id,
    provider: { id: proveedorId },
    serie: 'P',
    fechaEmision: '2026-11-08',
    fechaVencimiento: '2099-12-31',
    lineas: [{ descripcion: 'Material', cantidad: 1, precioUnitario: precio, tipoIva: 21 }],
  });
  return g.id;
}
const cobro = (extra: object): DatosCobro => ({ fecha: '2026-12-05', cuentaBancariaId: bancoId, ...extra }) as DatosCobro;
const cobrosDe = (invoiceId: string) => prisma.invoicePayment.findMany({ where: { invoiceId } });
const asientosDe = (invoiceId: string) => prisma.journalEntry.count({ where: { origen: 'TESORERIA', invoiceId } });
const partida = (doc: string) => prisma.partidaPendiente.findFirstOrThrow({ where: { companyId: EP, numeroDocumento: doc, estado: { not: 'ANULADA' } } });
const liquidacion = (extra: object): DatosLiquidacion => ({ fecha: '2027-01-20', caja: true, ...extra }) as DatosLiquidacion;

/**
 * B-2: ejecuta `fn` haciendo que la transacción que graba el cobro choque SIEMPRE con el índice
 * único de la clave, como si otra petición igual confirmara su cobro justo después de cada
 * relectura (lo que puede pasar en una base que no bloquee como MariaDB). En el primer intento se
 * crea de verdad esa otra fila y se guarda el error real de la base de datos al duplicarla: ese
 * es el que sale las cuatro veces (el intento y los tres reintentos de conReintento). Solo se
 * toca la transacción de grabar (la única con aislamiento ReadCommitted); las demás pasan.
 */
async function conChoqueDeClave<T>(fila: Parameters<typeof prisma.invoicePayment.create>[0]['data'], fn: () => Promise<T>): Promise<{ r: T; intentos: number; choque: unknown }> {
  const abrir = prisma.$transaction.bind(prisma) as (...args: unknown[]) => Promise<unknown>;
  let intentos = 0;
  let choque: unknown;
  const espia = jest.spyOn(prisma, '$transaction').mockImplementation((async (...args: unknown[]) => {
    const deGrabar = typeof args[0] === 'function' && (args[1] as { isolationLevel?: string } | undefined)?.isolationLevel === 'ReadCommitted';
    if (!deGrabar) return abrir(...args);
    intentos += 1;
    if (intentos === 1) {
      await prisma.invoicePayment.create({ data: fila });
      choque = await prisma.invoicePayment.create({ data: fila }).catch((x: unknown) => x);
    }
    throw choque;
  }) as never);
  try {
    return { r: await fn(), intentos, choque };
  } finally {
    espia.mockRestore();
  }
}


describeBd('D18: idempotencia de cobros y pagos', () => {
  beforeAll(async () => {
    e = await empresaDePrueba('d18', { planContable: true });
    await prisma.chartOfAccounts.create({ data: { companyId: e.id, codigo: BANCO, nombre: 'Banco', grupo: 5, nivel: 4, naturaleza: 'ACTIVO', tipoUso: 'BALANCE' } });
    bancoId = (await prisma.bankAccount.create({ data: { companyId: e.id, iban: 'ES9121000418450200051332', subcuentaCodigo: BANCO, bancoNombre: 'Banco' } })).id;
    proveedorId = (await prisma.supplier.create({ data: { companyId: e.id, nombreFiscal: 'Proveedor de Mentira SL', nifCif: 'B30000004' } })).id;
    idUsuario = (await prisma.membership.findFirstOrThrow({ where: { companyId: e.id }, select: { userId: true } })).userId;

    await empresaDeArranque(EP);
    await traerCarga(EP, Object.values(ficherosEmpresaA()), AJUSTES_A);
    const email = `d18p-${SUF}@test.local`;
    const contrasena = randomBytes(18).toString('base64url');
    usuarioPartidas = (await prisma.user.create({ data: { email, passwordHash: await hashPassword(contrasena), memberships: { create: { companyId: EP, role: 'admin' } } } })).id;
    const token = (await authService.login({ email, password: contrasena })).token;
    const app = createApp({ limiteIp: 100_000, limiteUsuario: 100_000 });
    pidePartidas = (ruta, cuerpo) =>
      request(app)
        .post(`/companies/${EP}${ruta}`)
        .set('Authorization', `Bearer ${token}`)
        .send(cuerpo)
        .then((x) => ({ status: x.status, body: x.body }));
  }, 240_000);

  afterAll(async () => {
    await e?.limpiar();
    await prisma.auditLog.deleteMany({ where: { companyId: EP } });
    await prisma.user.deleteMany({ where: { id: usuarioPartidas } });
  }, 120_000);

  it('dos envíos seguidos con la misma clave: un cobro y un asiento, y se devuelve el mismo', async () => {
    const id = await venta();
    const k = clave();
    const a = await registrarCobroFactura(e.id, 'INGRESO', id, cobro({ importe: 30, claveIdempotencia: k }));
    const b = await registrarCobroFactura(e.id, 'INGRESO', id, cobro({ importe: 30, claveIdempotencia: k }));

    expect(b.cobro.id).toBe(a.cobro.id);
    expect((a as Repetible).repetido).toBeFalsy();
    expect((b as Repetible).repetido).toBe(true);
    expect(await cobrosDe(id)).toHaveLength(1);
    expect(await asientosDe(id)).toBe(1);
    expect(b.resumen).toMatchObject({ importeCobrado: 30, importePendiente: 91 });
  }, 60_000);

  it('dos envíos a la vez con la misma clave: un cobro, y ninguno de los dos falla', async () => {
    const id = await venta();
    const k = clave();
    const [a, b] = await Promise.all([
      registrarCobroFactura(e.id, 'INGRESO', id, cobro({ importe: 30, claveIdempotencia: k })),
      registrarCobroFactura(e.id, 'INGRESO', id, cobro({ importe: 30, claveIdempotencia: k })),
    ]);
    expect(b.cobro.id).toBe(a.cobro.id);
    expect(await cobrosDe(id)).toHaveLength(1);
    expect(await asientosDe(id)).toBe(1);
  }, 60_000);

  it('dos cobros parciales iguales con claves distintas son dos cobros (legítimos)', async () => {
    const id = await venta();
    const a = await registrarCobroFactura(e.id, 'INGRESO', id, cobro({ importe: 30, claveIdempotencia: clave() }));
    const b = await registrarCobroFactura(e.id, 'INGRESO', id, cobro({ importe: 30, claveIdempotencia: clave() }));
    expect(b.cobro.id).not.toBe(a.cobro.id);
    expect(await cobrosDe(id)).toHaveLength(2);
    expect(await asientosDe(id)).toBe(2);
  }, 60_000);

  it('sin clave, dos cobros parciales iguales siguen siendo dos, como hasta ahora', async () => {
    const id = await venta();
    await registrarCobroFactura(e.id, 'INGRESO', id, cobro({ importe: 30 }));
    const b = await registrarCobroFactura(e.id, 'INGRESO', id, cobro({ importe: 30 }));
    expect((b as Repetible).repetido).toBeFalsy();
    const filas = await cobrosDe(id);
    expect(filas).toHaveLength(2);
    expect(filas.every((p) => p.claveIdempotencia === null)).toBe(true);
  }, 60_000);

  it('repetir el cobro del total devuelve el cobro, no un «ya está cobrada»', async () => {
    const id = await venta();
    const k = clave();
    const a = await registrarCobroFactura(e.id, 'INGRESO', id, cobro({ claveIdempotencia: k }));
    const b = await registrarCobroFactura(e.id, 'INGRESO', id, cobro({ claveIdempotencia: k }));
    expect(b.cobro.id).toBe(a.cobro.id);
    expect(b.resumen).toMatchObject({ importePendiente: 0, estado: 'PAID' });
    expect(await cobrosDe(id)).toHaveLength(1);
  }, 60_000);

  it('la misma clave en otra factura de la empresa: 409, sin devolver el cobro de la otra ni crear nada', async () => {
    const una = await venta();
    const otra = await venta();
    const k = clave();
    await registrarCobroFactura(e.id, 'INGRESO', una, cobro({ importe: 30, claveIdempotencia: k }));
    await expect(registrarCobroFactura(e.id, 'INGRESO', otra, cobro({ importe: 30, claveIdempotencia: k }))).rejects.toMatchObject({
      statusCode: 409,
      details: { codigo: 'CLAVE_IDEMPOTENCIA_EN_OTRO_DOCUMENTO' },
    });
    expect(await cobrosDe(otra)).toHaveLength(0);
    expect(await asientosDe(otra)).toBe(0);
  }, 60_000);

  it('la misma clave a la vez en dos facturas distintas: entra una y la otra da 409, nunca un 500 ni dos cobros', async () => {
    const una = await venta();
    const otra = await venta();
    const k = clave();
    const r = await Promise.allSettled([
      registrarCobroFactura(e.id, 'INGRESO', una, cobro({ importe: 30, claveIdempotencia: k })),
      registrarCobroFactura(e.id, 'INGRESO', otra, cobro({ importe: 30, claveIdempotencia: k })),
    ]);
    expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    const mal = r.find((x) => x.status === 'rejected') as PromiseRejectedResult;
    expect(mal.reason).toMatchObject({ statusCode: 409, details: { codigo: 'CLAVE_IDEMPOTENCIA_EN_OTRO_DOCUMENTO' } });
    expect((await cobrosDe(una)).length + (await cobrosDe(otra)).length).toBe(1);
  }, 60_000);

  it('la clave de un cobro ya anulado devuelve el anulado, tal cual, y no crea otro', async () => {
    const id = await venta();
    const k = clave();
    const a = await registrarCobroFactura(e.id, 'INGRESO', id, cobro({ importe: 30, claveIdempotencia: k }));
    await anularCobroFactura(e.id, 'INGRESO', id, a.cobro.id);
    const b = await registrarCobroFactura(e.id, 'INGRESO', id, cobro({ importe: 30, claveIdempotencia: k }));
    expect(b.cobro).toMatchObject({ id: a.cobro.id, estado: 'ANULADO' });
    expect((b as Repetible).repetido).toBe(true);
    expect(await cobrosDe(id)).toHaveLength(1);
    expect(b.resumen).toMatchObject({ importeCobrado: 0, importePendiente: 121 });
  }, 60_000);

  it('por la ruta: 201 al crear, 200 con repetido en la repetición, y una sola fila de rastro', async () => {
    const id = await venta();
    const cuerpo = { fecha: '2026-12-05', importe: 30, cuentaBancariaId: bancoId, claveIdempotencia: clave() };
    const a = await e.pide('post', `/income-invoices/${id}/cobros`, cuerpo);
    const b = await e.pide('post', `/income-invoices/${id}/cobros`, cuerpo);

    expect(a.status).toBe(201);
    expect(a.body.data.repetido).toBeFalsy();
    expect(b.status).toBe(200);
    expect(b.body.data.repetido).toBe(true);
    expect(b.body.data.cobro.id).toBe(a.body.data.cobro.id);
    expect(await cobrosDe(id)).toHaveLength(1);
    const rastro = await prisma.auditLog.findMany({ where: { companyId: e.id, resourceId: id, action: 'REGISTRAR_COBRO_FACTURA' } });
    expect(rastro).toHaveLength(1);
    expect(rastro[0].userId).toBe(idUsuario);
  }, 60_000);

  it('por la ruta: una clave con otro formato se rechaza con 400 y no cobra nada', async () => {
    const id = await venta();
    for (const mala of ['corta', 'con espacios dentro', 'x'.repeat(65), 12345678]) {
      const r = await e.pide('post', `/income-invoices/${id}/cobros`, { fecha: '2026-12-05', importe: 30, cuentaBancariaId: bancoId, claveIdempotencia: mala });
      expect(r.status).toBe(400);
    }
    expect(await cobrosDe(id)).toHaveLength(0);
  }, 60_000);

  it('pago de un gasto: dos envíos con la misma clave son un pago y un asiento (201 y 200)', async () => {
    const id = await gasto();
    const cuerpo = { fecha: '2026-12-05', importe: 40, cuentaBancariaId: bancoId, claveIdempotencia: clave() };
    const a = await e.pide('post', `/expense-invoices/${id}/pagos`, cuerpo);
    const b = await e.pide('post', `/expense-invoices/${id}/pagos`, cuerpo);
    expect([a.status, b.status]).toEqual([201, 200]);
    expect(b.body.data.cobro.id).toBe(a.body.data.cobro.id);
    expect(await cobrosDe(id)).toHaveLength(1);
    expect(await asientosDe(id)).toBe(1);
    expect(await prisma.auditLog.count({ where: { companyId: e.id, resourceId: id, action: 'REGISTRAR_PAGO_FACTURA' } })).toBe(1);
  }, 60_000);

  it('partida de 2026: dos envíos con la misma clave son una liquidación, un asiento y una fila de rastro', async () => {
    const p = await partida('A-2026-001');
    const k = clave();
    const a = await liquidarPartida(EP, p.id, liquidacion({ importe: 10, claveIdempotencia: k }), usuarioPartidas);
    const b = await liquidarPartida(EP, p.id, liquidacion({ importe: 10, claveIdempotencia: k }), usuarioPartidas);

    expect(b.liquidacion.id).toBe(a.liquidacion.id);
    expect((b as Repetible).repetido).toBe(true);
    expect(await prisma.invoicePayment.count({ where: { companyId: EP, invoiceType: 'PARTIDA', invoiceId: p.id } })).toBe(1);
    expect(await prisma.journalEntry.count({ where: { companyId: EP, invoiceType: 'PARTIDA', invoiceId: p.id } })).toBe(1);
    expect(await prisma.auditLog.count({ where: { companyId: EP, resourceId: p.id, action: 'PARTIDA_LIQUIDADA' } })).toBe(1);

    // Sin clave, dos cobros parciales iguales de la partida siguen siendo dos.
    await liquidarPartida(EP, p.id, liquidacion({ importe: 5 }), usuarioPartidas);
    await liquidarPartida(EP, p.id, liquidacion({ importe: 5 }), usuarioPartidas);
    expect(await prisma.invoicePayment.count({ where: { companyId: EP, invoiceType: 'PARTIDA', invoiceId: p.id } })).toBe(3);
  }, 60_000);

  it('partida de 2026 a la vez y por la ruta: una sola liquidación, 201 y 200; otra partida con esa clave, 409; clave mal escrita, 400', async () => {
    const p = await partida('A-2026-002');
    const otra = await partida('A-2026-001');
    const cuerpo = { fecha: '2027-01-21', importe: 10, caja: true, claveIdempotencia: clave() };
    const [a, b] = await Promise.all([pidePartidas(`/arranque/partidas/${p.id}/liquidar`, cuerpo), pidePartidas(`/arranque/partidas/${p.id}/liquidar`, cuerpo)]);

    expect([a.status, b.status].sort()).toEqual([200, 201]);
    expect(b.body.data.liquidacion.id).toBe(a.body.data.liquidacion.id);
    expect(await prisma.invoicePayment.count({ where: { companyId: EP, invoiceType: 'PARTIDA', invoiceId: p.id } })).toBe(1);

    const antes = await prisma.invoicePayment.count({ where: { companyId: EP, invoiceType: 'PARTIDA', invoiceId: otra.id } });
    const c = await pidePartidas(`/arranque/partidas/${otra.id}/liquidar`, cuerpo);
    expect(c.status).toBe(409);
    expect(c.body.error?.details?.codigo ?? c.body.details?.codigo).toBe('CLAVE_IDEMPOTENCIA_EN_OTRO_DOCUMENTO');
    const d = await pidePartidas(`/arranque/partidas/${otra.id}/liquidar`, { ...cuerpo, claveIdempotencia: 'con espacios dentro' });
    expect(d.status).toBe(400);
    expect(await prisma.invoicePayment.count({ where: { companyId: EP, invoiceType: 'PARTIDA', invoiceId: otra.id } })).toBe(antes);
  }, 60_000);

  it('el índice único de la base de datos impide dos cobros con la misma clave, y el error se reconoce por el nombre de la columna', async () => {
    const id = await venta();
    const k = clave();
    const fila = { companyId: e.id, invoiceType: 'INGRESO', invoiceId: id, fecha: '2026-12-05', importe: 1, cuentaTesoreria: '570', claveIdempotencia: k };
    await prisma.invoicePayment.create({ data: fila });
    const error = await prisma.invoicePayment.create({ data: fila }).catch((x: unknown) => x);
    expect(esClaveRepetida(error, ['claveIdempotencia'])).toBe(true);
    await prisma.invoicePayment.deleteMany({ where: { companyId: e.id, claveIdempotencia: k } });
  }, 60_000);

  it('la clave es por empresa: la misma clave en otra empresa crea su propio cobro', async () => {
    const id = await venta();
    const p = await partida('A-2026-002');
    const k = clave();
    const a = await registrarCobroFactura(e.id, 'INGRESO', id, cobro({ importe: 30, claveIdempotencia: k }));
    const b = await liquidarPartida(EP, p.id, liquidacion({ importe: 10, claveIdempotencia: k }), usuarioPartidas);
    expect((b as Repetible).repetido).toBeFalsy();
    expect(b.liquidacion.id).not.toBe(a.cobro.id);
    expect(await prisma.invoicePayment.count({ where: { claveIdempotencia: k } })).toBe(2);
  }, 60_000);

  // B-1: la columna compara sin distinguir mayúsculas (colación _ci), y en otra base puede no ser
  // así. Solo se admiten minúsculas: el resultado no depende de la colación.
  it('una clave con mayúsculas se rechaza con 400 y un mensaje claro; la misma en minúsculas cobra (cobros y pagos)', async () => {
    const id = await venta();
    const k = clave();
    for (const mala of ['ABCDEFGH', k.toUpperCase(), `A${k.slice(1)}`]) {
      const r = await e.pide('post', `/income-invoices/${id}/cobros`, { fecha: '2026-12-05', importe: 30, cuentaBancariaId: bancoId, claveIdempotencia: mala });
      expect(r.status).toBe(400);
      expect(JSON.stringify(r.body)).toContain('claveIdempotencia');
    }
    expect(await cobrosDe(id)).toHaveLength(0);

    // Sin pasar por la ruta, el servicio tampoco la admite: nunca llega a compararse con otra.
    await expect(registrarCobroFactura(e.id, 'INGRESO', id, cobro({ importe: 30, claveIdempotencia: k.toUpperCase() }))).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining('minúsculas'),
      details: { campo: 'claveIdempotencia' },
    });
    expect(await cobrosDe(id)).toHaveLength(0);
    expect(await asientosDe(id)).toBe(0);

    const bien = await e.pide('post', `/income-invoices/${id}/cobros`, { fecha: '2026-12-05', importe: 30, cuentaBancariaId: bancoId, claveIdempotencia: k });
    expect(bien.status).toBe(201);
    expect(await cobrosDe(id)).toHaveLength(1);
  }, 60_000);

  it('partida de 2026: una clave con mayúsculas se rechaza con 400 y un mensaje claro, y no liquida nada', async () => {
    const p = await partida('A-2026-001');
    const k = clave();
    const antes = await prisma.invoicePayment.count({ where: { companyId: EP, invoiceType: 'PARTIDA', invoiceId: p.id } });
    for (const mala of ['ABCDEFGH', k.toUpperCase()]) {
      const r = await pidePartidas(`/arranque/partidas/${p.id}/liquidar`, { fecha: '2027-01-22', importe: 1, caja: true, claveIdempotencia: mala });
      expect(r.status).toBe(400);
      expect(JSON.stringify(r.body)).toContain('minúsculas');
    }
    await expect(liquidarPartida(EP, p.id, liquidacion({ importe: 1, claveIdempotencia: k.toUpperCase() }), usuarioPartidas)).rejects.toMatchObject({
      statusCode: 400,
      details: { campo: 'claveIdempotencia' },
    });
    expect(await prisma.invoicePayment.count({ where: { companyId: EP, invoiceType: 'PARTIDA', invoiceId: p.id } })).toBe(antes);
  }, 60_000);

  // B-2: la «última red». Agotados los reintentos con el índice de la clave, no sale un 500:
  // se relee y se devuelve el cobro que ya existe.
  it('última red (cobros): si la transacción choca las cuatro veces con el índice de la clave, se devuelve el cobro que ya existe', async () => {
    const id = await venta();
    const k = clave();
    const fila = { companyId: e.id, invoiceType: 'INGRESO', invoiceId: id, fecha: '2026-12-05', importe: 30, cuentaTesoreria: BANCO, claveIdempotencia: k };
    const { r, intentos, choque } = await conChoqueDeClave(fila, () => registrarCobroFactura(e.id, 'INGRESO', id, cobro({ importe: 30, claveIdempotencia: k })));

    expect(esClaveRepetida(choque, ['claveIdempotencia'])).toBe(true);
    expect(intentos).toBe(4);
    const filas = await cobrosDe(id);
    expect(filas).toHaveLength(1);
    expect((r as Repetible).repetido).toBe(true);
    expect(r.cobro.id).toBe(filas[0].id);
    expect(await asientosDe(id)).toBe(0);
  }, 60_000);

  it('última red (cobros): si la clave que choca es de otra factura, 409 y no un 500', async () => {
    const una = await venta();
    const otra = await venta();
    const k = clave();
    const fila = { companyId: e.id, invoiceType: 'INGRESO', invoiceId: una, fecha: '2026-12-05', importe: 30, cuentaTesoreria: BANCO, claveIdempotencia: k };
    const mal = await conChoqueDeClave(fila, () => registrarCobroFactura(e.id, 'INGRESO', otra, cobro({ importe: 30, claveIdempotencia: k })).catch((x: unknown) => x));
    expect(mal.intentos).toBe(4);
    expect(mal.r).toMatchObject({ statusCode: 409, details: { codigo: 'CLAVE_IDEMPOTENCIA_EN_OTRO_DOCUMENTO' } });
    expect(await cobrosDe(otra)).toHaveLength(0);
  }, 60_000);

  it('última red (partidas de 2026): si la transacción choca las cuatro veces con el índice de la clave, se devuelve la liquidación que ya existe', async () => {
    const p = await partida('A-2026-002');
    const k = clave();
    const donde = { companyId: EP, invoiceType: 'PARTIDA', invoiceId: p.id };
    const antes = await prisma.invoicePayment.count({ where: donde });
    const asientosAntes = await prisma.journalEntry.count({ where: donde });
    const fila = { ...donde, fecha: '2027-01-23', importe: 1, cuentaTesoreria: '570', claveIdempotencia: k };
    try {
      const { r, intentos, choque } = await conChoqueDeClave(fila, () => liquidarPartida(EP, p.id, liquidacion({ fecha: '2027-01-23', importe: 1, claveIdempotencia: k }), usuarioPartidas));

      expect(esClaveRepetida(choque, ['claveIdempotencia'])).toBe(true);
      expect(intentos).toBe(4);
      const existente = await prisma.invoicePayment.findFirstOrThrow({ where: { companyId: EP, claveIdempotencia: k } });
      expect((r as Repetible).repetido).toBe(true);
      expect(r.liquidacion.id).toBe(existente.id);
      expect(await prisma.invoicePayment.count({ where: donde })).toBe(antes + 1);
      expect(await prisma.journalEntry.count({ where: donde })).toBe(asientosAntes);
    } finally {
      // La fila puesta a mano no tiene asiento: fuera, para no descuadrar la partida.
      await prisma.invoicePayment.deleteMany({ where: { companyId: EP, claveIdempotencia: k } });
    }
  }, 60_000);
});
