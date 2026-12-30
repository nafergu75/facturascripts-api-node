/**
 * «Traer la contabilidad»: que compra de la app es cada factura pendiente de pago que trae la gestoria.
 * Si no se enlaza la suya, lo pagado en enero se paga otra vez; si se enlaza la de otro proveedor, su
 * pago baja una deuda que sigue viva. Con cargas de verdad. Necesita MySQL.
 */
import { describe, it, expect, jest, afterEach } from '@jest/globals';
import { prisma } from '../config/database';
import { anularGasto, registrarGasto } from '../services/expense-invoices.service';
import { anularCobroFactura, registrarCobroFactura } from '../services/cobrosPagos.service';
import { deshacerCarga } from '../services/arranque/deshacer.service';
import * as partidasService from '../services/arranque/partidas.service';
import { asegurarPlanContableEmpresa } from '../services/chart-of-accounts.service';
import { AJUSTES_A, CARTERA_A, CARTERA_B, csv, ficherosEmpresaA, ficherosEmpresaB, filasCartera, libro, NIF, PLAN_A, PLAN_B, PROVEEDORES_A, type PartidaPrueba } from './fixtures/arranque/generar';
import { empresaDePrueba, traerCarga } from './fixtures/arranque/importar';

const { anularLiquidacion, detallePartida, liquidarPartida } = partidasService;
let n = 0;
const empresa = async () => {
  n += 1;
  const id = `enlace-compras-${n}-${Date.now()}`;
  await empresaDePrueba(id);
  await asegurarPlanContableEmpresa(id);
  return id;
};
const proveedor = async (companyId: string, nombreFiscal: string, nifCif: string) => (await prisma.supplier.create({ data: { companyId, nombreFiscal, nifCif } })).id;
const comprar = async (companyId: string, supplierId: string, numeroFacturaProveedor: string, base: number, fechaEmision = '2026-03-15') =>
  (
    await registrarGasto(
      companyId,
      { proveedor: { id: supplierId }, numeroFacturaProveedor, fechaEmision, tipoGasto: 'COMPRA', lineas: [{ descripcion: 'Material', cantidad: 1, precioUnitario: base, tipoIva: 21, cuenta: '600' }] } as never,
      { contabilizar: 'POSTED' },
    )
  ).factura.id;
const pagar = (companyId: string, id: string, importe?: number, fecha = '2027-01-10') => registrarCobroFactura(companyId, 'GASTO', id, { fecha, caja: true, ...(importe !== undefined ? { importe } : {}) });
const partida = (companyId: string, numeroDocumento: string, subcuenta?: string) => prisma.partidaPendiente.findFirstOrThrow({ where: { companyId, numeroDocumento, subcuenta, estado: { not: 'ANULADA' } } });
const queda = async (companyId: string, id: string) => (await detallePartida(companyId, id, ['PAGO'])).pendiente;

/** La empresa A con otra cartera y, si se pide, con Proveedor Dos sin NIF en ningun fichero (y otro nombre en la app) o sin la columna del importe de cada factura. */
const ficherosA = (cartera: PartidaPrueba[], dosSinNif = false, sinImporte = false) => {
  const sinNif = <T extends { nif?: string }>(x: T): T => (dosSinNif && x.nif === NIF.dos ? { ...x, nif: '' } : x);
  const f = ficherosEmpresaA();
  return Object.values({
    ...f,
    cartera: { nombre: f.cartera.nombre, contenido: libro([['Cartera', filasCartera(cartera.map(sinNif)).map((f) => (sinImporte ? f.filter((_, i) => i !== 6) : f))]]) },
    ...(dosSinNif
      ? {
          plan: { nombre: f.plan.nombre, contenido: libro([['Plan de cuentas', [['Plan de cuentas 2026 - EMPRESA A'], ['Cuenta', 'Descripción', 'NIF'], ...PLAN_A.map(sinNif).map((c) => [c.codigo, c.nombre, c.nif ?? ''])]]]) },
          proveedores: {
            nombre: f.proveedores.nombre,
            contenido: csv(
              [['Listado de proveedores y acreedores'], ['NIF', 'Nombre', 'Subcuenta', 'Domicilio', 'CP', 'Población', 'Provincia'], ...PROVEEDORES_A.filter((p) => p.nif !== NIF.dos).map((p) => [p.nif, p.nombre, p.subcuenta, p.domicilio, p.cp, p.poblacion, p.provincia])],
              ';',
              'windows-1252',
            ),
          },
        }
      : {}),
  });
};

describe('la compra de la app que corresponde a cada factura pendiente de la gestoría', () => {
  it('anulada y registrada otra vez con el mismo número: es la buena', async () => {
    const E = await empresa();
    const dos = await proveedor(E, 'Proveedor Dos SA', NIF.dos);
    const mala = await comprar(E, dos, 'FD-12', 1500);
    await anularGasto(E, mala, { motivo: 'Importe mal' });
    const buena = await comprar(E, dos, 'FD-12', 2000);
    await pagar(E, buena, 420);
    await traerCarga(E, Object.values(ficherosEmpresaA()), AJUSTES_A);
    const p = await partida(E, 'FD-12');
    expect(p).toMatchObject({ expenseInvoiceId: buena, estado: 'PARCIAL' });
    expect(await queda(E, p.id)).toBe(2000);
    // Lo que falta se paga en el pendiente, no en la factura.
    await expect(pagar(E, buena, undefined, '2027-01-18')).rejects.toMatchObject({ statusCode: 409 });
  }, 120_000);

  it('la subcuenta de la gestoría ya es de otro proveedor en la app: manda su NIF', async () => {
    const E = await empresa();
    const otro = await proveedor(E, 'Otro Proveedor SL', 'B71000019');
    const delta = await proveedor(E, 'Proveedor Delta SL', NIF.delta);
    await comprar(E, otro, 'X-1', 100, '2026-05-10');
    expect((await prisma.supplier.findUniqueOrThrow({ where: { id: otro } })).subcuenta400).toBe('40000001');
    const d1 = await comprar(E, delta, 'D-1', 1239.67, '2026-12-10');
    await pagar(E, d1);
    await traerCarga(E, Object.values(ficherosEmpresaB()), { resultadoDeclarado: 3000, datosFiscales: { resultado303T4: -250, cuotasIvaACompensar: 250 } });
    const p = await partida(E, 'D-1');
    expect(p).toMatchObject({ expenseInvoiceId: d1, estado: 'LIQUIDADA' });
    await expect(liquidarPartida(E, p.id, { fecha: '2027-01-20', caja: true }, 'u')).rejects.toMatchObject({ statusCode: 409 });
  }, 120_000);

  it('y si la gestoría no da el NIF, manda su nombre', async () => {
    const E = await empresa();
    const otro = await proveedor(E, 'Otro Proveedor SL', 'B71000012');
    const delta = await proveedor(E, 'Proveedor Delta SL', NIF.delta);
    await pagar(E, await comprar(E, otro, 'D-1', 100, '2026-05-10'));
    const d1 = await comprar(E, delta, 'D-1', 1239.67, '2026-12-10');
    await pagar(E, d1);
    const f = ficherosEmpresaB();
    const sinNif = <T extends { nif?: string }>(x: T): T => (x.nif === NIF.delta ? { ...x, nif: '' } : x);
    const ficheros = {
      ...f,
      plan: { nombre: f.plan.nombre, contenido: libro([['Subcuentas', [['Subcuenta', 'Título', 'NIF'], ...PLAN_B.map(sinNif).map((c) => [c.codigo, c.nombre, c.nif ?? ''])]]]) },
      cartera: { nombre: f.cartera.nombre, contenido: libro([['Vencimientos', filasCartera(CARTERA_B.map(sinNif))]]) },
    };
    await traerCarga(E, Object.values(ficheros), { resultadoDeclarado: 3000, datosFiscales: { resultado303T4: -250, cuotasIvaACompensar: 250 } });
    expect(await partida(E, 'D-1')).toMatchObject({ expenseInvoiceId: d1, estado: 'LIQUIDADA' });
  }, 120_000);

  it('sin NIF ni importe de la factura: por lo que quedaba de ella al cerrar el año', async () => {
    const E = await empresa();
    const dos = await proveedor(E, 'Dos Suministros Industriales SA', NIF.dos);
    const g = await comprar(E, dos, 'FD-12', 2500);
    await pagar(E, g, 605, '2026-12-20');
    await pagar(E, g, 420);
    await traerCarga(E, ficherosA(CARTERA_A, true, true), AJUSTES_A);
    const p = await partida(E, 'FD-12');
    expect(p).toMatchObject({ expenseInvoiceId: g, estado: 'PARCIAL' });
    expect(await queda(E, p.id)).toBe(2000);
  }, 120_000);

  it('sin NIF en la gestoría: la de otro proveedor con el mismo número no se enlaza ni la baja', async () => {
    const E = await empresa();
    const ajeno = await proveedor(E, 'Papelería Ajena SL', 'B71000019');
    await pagar(E, await comprar(E, ajeno, 'FD-12', 300));
    await traerCarga(E, ficherosA(CARTERA_A, true), AJUSTES_A);
    const p = await partida(E, 'FD-12');
    expect(p).toMatchObject({ expenseInvoiceId: null, estado: 'PENDIENTE' });
    expect(await queda(E, p.id)).toBe(2420);
  }, 120_000);

  it('sin NIF en la gestoría y con otro nombre en la app: se enlaza si el número y el importe son los mismos', async () => {
    const E = await empresa();
    const dos = await proveedor(E, 'Dos Suministros Industriales SA', NIF.dos);
    const g = await comprar(E, dos, 'FD-12', 2000);
    await pagar(E, g, 420);
    await traerCarga(E, ficherosA(CARTERA_A, true), AJUSTES_A);
    const p = await partida(E, 'FD-12');
    expect(p).toMatchObject({ expenseInvoiceId: g, estado: 'PARCIAL' });
    expect(await queda(E, p.id)).toBe(2000);
  }, 120_000);

  it('el mismo número en otro proveedor que también lo trae pendiente: cada una con la suya', async () => {
    const E = await empresa();
    const uno = await proveedor(E, 'Proveedor Uno SL', NIF.uno);
    const g = await comprar(E, uno, 'FD-12', 2000);
    await pagar(E, g);
    // Las dos por 2.420 euros; la que no tiene NIF va delante en el fichero.
    const [alfa, beta, fp, fd, luz] = CARTERA_A;
    await traerCarga(E, ficherosA([alfa, beta, fd, { ...fp, documento: 'FD-12', importe: 2420 }, luz], true), AJUSTES_A);
    expect(await partida(E, 'FD-12', '4000000001')).toMatchObject({ expenseInvoiceId: g, estado: 'LIQUIDADA' });
    expect(await partida(E, 'FD-12', '4000000002')).toMatchObject({ expenseInvoiceId: null, estado: 'PENDIENTE' });
  }, 120_000);

  it('con el número escrito de otra forma (minúsculas o espacios) es la misma', async () => {
    const E = await empresa();
    const uno = await proveedor(E, 'Proveedor Uno SL', NIF.uno);
    const dos = await proveedor(E, 'Proveedor Dos SA', NIF.dos);
    const fp = await comprar(E, uno, 'fp-77', 4000);
    const fd = await comprar(E, dos, 'FD -12', 2000);
    await pagar(E, fp, 2420);
    await pagar(E, fd, 420);
    await traerCarga(E, Object.values(ficherosEmpresaA()), AJUSTES_A);
    const p = await partida(E, 'FP-77');
    expect(p).toMatchObject({ expenseInvoiceId: fp, estado: 'LIQUIDADA' });
    expect(await partida(E, 'FD-12')).toMatchObject({ expenseInvoiceId: fd, estado: 'PARCIAL' });
  }, 120_000);
});

describe('repetir la carga con una factura pendiente que ya tiene pagos propios', () => {
  it('la enlaza con su compra si antes lo estaba a la de otro proveedor, y al deshacer vuelve como estaba', async () => {
    const E = await empresa();
    const uno = await proveedor(E, 'Proveedor Uno SL', NIF.uno);
    const dos = await proveedor(E, 'Proveedor Dos SA', NIF.dos);
    const gDos = await comprar(E, dos, 'FD-12', 2000);
    const gUno = await comprar(E, uno, 'FD-12', 300);
    await pagar(E, gDos, 420);
    await pagar(E, gUno);
    await traerCarga(E, Object.values(ficherosEmpresaA()), AJUSTES_A);
    const { id } = await partida(E, 'FD-12');
    // Como la dejaba la version anterior, que solo miraba el numero.
    await prisma.partidaPendiente.update({ where: { id }, data: { expenseInvoiceId: gUno } });
    await liquidarPartida(E, id, { fecha: '2027-01-15', caja: true, importe: 100 }, 'u');
    const { r } = await traerCarga(E, Object.values(ficherosEmpresaA()), AJUSTES_A);
    expect(await partida(E, 'FD-12')).toMatchObject({ id, expenseInvoiceId: gDos, cargaId: r.carga.id });
    expect(await queda(E, id)).toBe(1900);
    const [pago] = (await detallePartida(E, id, ['PAGO'])).liquidaciones;
    await anularLiquidacion(E, pago.id, {}, 'u');
    await deshacerCarga(E, 2027, r.carga.id, {}, 'u');
    expect((await partida(E, 'FD-12')).expenseInvoiceId).toBe(gUno);
  }, 120_000);

  it('la que no tenía enlace lo recibe, salvo si ya se le aplicó un abono como factura de fuera de la app', async () => {
    for (const conAbono of [false, true]) {
      const E = await empresa();
      const dos = await proveedor(E, 'Proveedor Dos SA', NIF.dos);
      const g = await comprar(E, dos, 'FD-12', 2000);
      await traerCarga(E, Object.values(ficherosEmpresaA()), AJUSTES_A);
      const { id } = await partida(E, 'FD-12');
      // Como la dejaba la version anterior si el numero estaba escrito de otra forma.
      await prisma.partidaPendiente.update({ where: { id }, data: { expenseInvoiceId: null, supplierId: dos } });
      await liquidarPartida(E, id, { fecha: '2027-01-15', caja: true, importe: 100 }, 'u');
      if (conAbono) {
        const abono = await prisma.expenseInvoice.create({ data: { companyId: E, supplierId: dos, fechaEmision: '2027-02-01', numeroFacturaProveedor: 'AB-1', totalFactura: -121, estado: 'ACCOUNTED', serie: 'G', numero: 77, numeroCompleto: 'G-2027-077', fechaVencimiento: '2027-02-01' } });
        await prisma.compensacionGasto.create({ data: { companyId: E, abonoId: abono.id, numeroFuera: 'FD-12', fechaFuera: '2026-03-15', fecha: '2027-02-01', importe: 121, origen: 'MANUAL' } });
      }
      const debe = conAbono ? 2199 : 2320;
      expect(await queda(E, id)).toBe(debe);
      await traerCarga(E, Object.values(ficherosEmpresaA()), AJUSTES_A);
      expect((await partida(E, 'FD-12')).expenseInvoiceId).toBe(conAbono ? null : g);
      expect(await queda(E, id)).toBe(debe);
    }
  }, 120_000);
});

describe('repetir la carga con menos datos que la primera', () => {
  it('no suelta la compra que ya tenía: lo pagado sigue contando', async () => {
    const E = await empresa();
    const dos = await proveedor(E, 'Dos Suministros Industriales SA', NIF.dos);
    const g = await comprar(E, dos, 'FD-12', 2500);
    await pagar(E, g, 1000);
    const cartera = CARTERA_A.map((p) => (p.documento === 'FD-12' ? { ...p, importe: 3025 } : p));
    await traerCarga(E, ficherosA(cartera, true), AJUSTES_A);
    const { id, expenseInvoiceId } = await partida(E, 'FD-12');
    expect(expenseInvoiceId).toBe(g);
    await liquidarPartida(E, id, { fecha: '2027-01-15', caja: true, importe: 100 }, 'u');
    expect(await queda(E, id)).toBe(1320);
    await traerCarga(E, ficherosA(cartera, true, true), AJUSTES_A);
    expect(await partida(E, 'FD-12')).toMatchObject({ id, expenseInvoiceId: g });
    expect(await queda(E, id)).toBe(1320);
  }, 120_000);
});

describe('un pago o una anulación en la factura mientras se traen las pendientes', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('espera a que termine: el estado guardado casa con lo que queda', async () => {
    for (const anula of [true, false]) {
      const E = await empresa();
      const dos = await proveedor(E, 'Proveedor Dos SA', NIF.dos);
      const g = await comprar(E, dos, 'FD-12', 2000);
      if (anula) await pagar(E, g);
      const pago = anula ? await prisma.invoicePayment.findFirstOrThrow({ where: { companyId: E, invoiceId: g } }) : null;
      let abrir!: () => void;
      const yaCalculado = new Promise<void>((r) => {
        abrir = r;
      });
      const otra = yaCalculado.then((): Promise<unknown> => (pago ? anularCobroFactura(E, 'GASTO', g, pago.id, { fecha: '2027-01-20' }) : pagar(E, g))).catch((e: Error) => e);
      const real = partidasService.recalcularEstadoPartidas;
      jest.spyOn(partidasService, 'recalcularEstadoPartidas').mockImplementationOnce(async (...a: Parameters<typeof real>) => {
        const r = await real(...a);
        abrir();
        await Promise.race([otra, new Promise((x) => setTimeout(x, 2000))]);
        return r;
      });
      await traerCarga(E, Object.values(ficherosEmpresaA()), AJUSTES_A);
      await otra;
      const p = await partida(E, 'FD-12');
      const quedan = await queda(E, p.id);
      expect([quedan, p.estado]).toEqual(quedan === 0 ? [0, 'LIQUIDADA'] : [2420, 'PENDIENTE']);
    }
  }, 180_000);
});
