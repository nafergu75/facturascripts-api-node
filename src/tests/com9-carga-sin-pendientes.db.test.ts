/**
 * COM9: repetir la carga (otra provisional o la definitiva) cuando la nueva
 * viene sin nada pendiente de cobro ni de pago. Las facturas pendientes de la
 * carga anterior tienen que dejar de contar, igual que cuando la nueva trae
 * otras. Lo mismo si entre medias hubo una carga sin saldos o sin fichas.
 *
 * Necesita MySQL.
 */
import { describe, it, expect, beforeAll } from '@jest/globals';
import { prisma } from '../config/database';
import { aplicarFase, confirmarCarga } from '../services/arranque/aplicar.service';
import { subirYAnalizar, type RespuestaCarga } from '../services/arranque/cargas.service';
import { deshacerCarga } from '../services/arranque/deshacer.service';
import { actualizarActivo } from '../services/arranque/inmovilizado.service';
import { registrarGasto } from '../services/expense-invoices.service';
import { AJUSTES_A, CARTERA_A, DIARIO_A, filasDiario, ficherosEmpresaA, ficherosEmpresaADefinitiva, INMOVILIZADO_A, libro, PLAN_A, SALDOS_A, type AsientoPrueba, type FicheroPrueba } from './fixtures/arranque/generar';
import { aplicarTodo, empresaDePrueba, TODOS, traerCarga, USUARIO_PRUEBA } from './fixtures/arranque/importar';

const SUFIJO = Date.now();
const AJUSTES_DEF = { ...AJUSTES_A, tipoCarga: 'DEFINITIVA' };

/** La gestoria deja a cero clientes, proveedores y acreedores (contra la cuenta de los socios: los bancos no cambian). */
const TODO_SALDADO: AsientoPrueba = {
  numero: 12,
  fecha: '2026-12-31',
  concepto: 'Cobros y pagos de diciembre',
  lineas: [
    ['4300000001', 0, 6050],
    ['4300000002', 0, 6050],
    ['4000000001', 2420, 0],
    ['4000000002', 2420, 0],
    ['4100000001', 605, 0],
    ['1120000000', 6655, 0],
  ],
};
const A_CERO = CARTERA_A.map((p) => ({ ...p, pendiente: 0 }));

/** Los ficheros de la definitiva con todo saldado. La cartera, a cero o sin traerla. */
function saldados(cartera: 'a cero' | 'sin cartera'): FicheroPrueba[] {
  const { cartera: laCartera, ...resto } = ficherosEmpresaADefinitiva([TODO_SALDADO], { cartera: A_CERO });
  return [...Object.values(resto), ...(cartera === 'a cero' ? [laCartera] : [])];
}
const sin = (...quita: Array<keyof ReturnType<typeof ficherosEmpresaA>>) =>
  Object.entries(ficherosEmpresaA())
    .filter(([k]) => !quita.includes(k as keyof ReturnType<typeof ficherosEmpresaA>))
    .map(([, f]) => f);

const analizar = (companyId: string, ficheros: FicheroPrueba[], ajustes: unknown) =>
  subirYAnalizar(companyId, 2027, USUARIO_PRUEBA, ficheros.map((f) => ({ nombre: f.nombre, contenido: f.contenido })), ajustes, TODOS);
const errores = (r: RespuestaCarga) => r.vista.comprobaciones.puntos.filter((p) => p.nivel === 'ERROR').map((p) => p.texto).join(' | ');
const vivas = async (companyId: string) =>
  (await prisma.partidaPendiente.findMany({ where: { companyId, estado: { not: 'ANULADA' } }, select: { numeroDocumento: true }, orderBy: { numeroDocumento: 'asc' } })).map((p) => p.numeroDocumento);
const DOCUMENTOS_A = CARTERA_A.map((p) => p.documento).sort();
const cobrar = async (companyId: string, documento: string, importe: number) => {
  const p = await prisma.partidaPendiente.findFirstOrThrow({ where: { companyId, estado: 'PENDIENTE', numeroDocumento: documento } });
  await prisma.invoicePayment.create({ data: { companyId, invoiceType: 'PARTIDA', invoiceId: p.id, fecha: '2027-01-20', importe, cuentaTesoreria: '5720000001', estado: 'ACTIVO' } });
  return p;
};
/** Lo que queda por cobrar o pagar en cada subcuenta segun las partidas vivas, sin descontar lo cobrado este año. */
const pendientePorSubcuenta = async (companyId: string) => {
  const ps = await prisma.partidaPendiente.findMany({ where: { companyId, estado: { not: 'ANULADA' } }, select: { subcuenta: true, importePendiente: true } });
  const m: Record<string, number> = {};
  for (const p of ps) m[p.subcuenta] = Math.round(((m[p.subcuenta] ?? 0) + Number(p.importePendiente)) * 100) / 100;
  return m;
};

describe.each(['a cero', 'sin cartera'] as const)('la carga nueva no trae nada pendiente (%s)', (cartera) => {
  const E = `com9-${cartera === 'a cero' ? 'cero' : 'sin'}-${SUFIJO}`;
  let segunda = '';
  beforeAll(async () => {
    await empresaDePrueba(E);
    await traerCarga(E, Object.values(ficherosEmpresaA()), AJUSTES_A);
  }, 120_000);

  it('las facturas pendientes de la carga anterior dejan de contar', async () => {
    expect(await vivas(E)).toEqual(DOCUMENTOS_A);
    const r = await analizar(E, saldados(cartera), AJUSTES_DEF);
    expect(errores(r)).toBe('');
    segunda = r.carga.id;
    await confirmarCarga(E, 2027, segunda, r.vista.huella, USUARIO_PRUEBA);
    const pasos = await aplicarTodo(E, segunda);
    expect(await vivas(E)).toEqual([]);
    expect(pasos.map((p) => JSON.stringify(p)).join(' ')).toMatch(/5 de la carga anterior dejan de contar/);
  }, 120_000);

  it('al deshacerla vuelven como estaban, y antes lo dice', async () => {
    const plan = await deshacerCarga(E, 2027, segunda, { simular: true }, USUARIO_PRUEBA);
    expect(plan.acciones).toContain('Vuelven 5 facturas pendientes de la carga anterior.');
    await deshacerCarga(E, 2027, segunda, {}, USUARIO_PRUEBA);
    expect(await vivas(E)).toEqual(DOCUMENTOS_A);
  }, 120_000);
});

describe('con cobros de 2027 encima', () => {
  const E = `com9-cobro-${SUFIJO}`;
  beforeAll(async () => {
    await empresaDePrueba(E);
    await traerCarga(E, Object.values(ficherosEmpresaA()), AJUSTES_A);
    await cobrar(E, 'A-2026-002', 1000);
  }, 120_000);

  it('si la cartera nueva la trae a cero, avisa y no deja confirmar', async () => {
    const r = await analizar(E, saldados('a cero'), AJUSTES_DEF);
    expect(r.vista.puedeConfirmar).toBe(false);
    expect(errores(r)).toMatch(/ya tiene cobros o pagos de 2027 cambia en la cartera nueva: A-2026-002 \(4300000002\): ya no está/);
  }, 120_000);
});

describe('tres cargas: la de en medio, sin saldos ni fichas', () => {
  const E = `com9-tres-${SUFIJO}`;
  beforeAll(async () => {
    await empresaDePrueba(E);
    await traerCarga(E, Object.values(ficherosEmpresaA()), AJUSTES_A);
    await traerCarga(E, sin('sumasSaldos', 'diario', 'cartera', 'inmovilizado'), { resultadoDeclarado: 7200 });
  }, 240_000);

  it('la de en medio deja las facturas pendientes y los bienes como estaban', async () => {
    expect(await vivas(E)).toEqual(DOCUMENTOS_A);
    expect(await prisma.activoFijo.count({ where: { companyId: E, activo: true } })).toBe(2);
  });

  it('la tercera no los duplica', async () => {
    await traerCarga(E, Object.values(ficherosEmpresaA()), AJUSTES_A);
    expect(await vivas(E)).toEqual(DOCUMENTOS_A);
    expect(await prisma.activoFijo.count({ where: { companyId: E, activo: true } })).toBe(2);
    expect(await prisma.journalEntry.count({ where: { companyId: E, estado: 'POSTED', origen: 'APERTURA' } })).toBe(1);
    expect(await prisma.journalEntry.count({ where: { companyId: E, estado: 'POSTED', origen: { startsWith: 'HISTORICO' } } })).toBe(11);
  }, 120_000);
});

describe('tres cargas, con un cobro y una amortización de 2027 apuntados tras la primera', () => {
  const E = `com9-vuelta-${SUFIJO}`;
  const cargaDe = async (version: number) => (await prisma.cargaArranque.findFirstOrThrow({ where: { companyId: E, version } })).id;
  let beta = '';
  let torno = '';
  beforeAll(async () => {
    await empresaDePrueba(E);
    await traerCarga(E, Object.values(ficherosEmpresaA()), AJUSTES_A);
    beta = (await cobrar(E, 'A-2026-002', 1000)).id;
    torno = (await prisma.activoFijo.findFirstOrThrow({ where: { companyId: E, descripcion: 'Torno CNC' } })).id;
    await prisma.dotacionAmortizacion.create({ data: { companyId: E, activoFijoId: torno, periodo: '2027-01', importe: 83.33, journalEntryId: `prueba-${E}` } });
    await traerCarga(E, sin('sumasSaldos', 'diario', 'cartera', 'inmovilizado'), { resultadoDeclarado: 7200 });
    await traerCarga(E, Object.values(ficherosEmpresaA()), AJUSTES_A);
  }, 240_000);

  it('la factura cobrada y el bien amortizado son los mismos y pasan a la tercera', async () => {
    const tercera = await cargaDe(3);
    expect(await vivas(E)).toEqual(DOCUMENTOS_A);
    expect(await prisma.partidaPendiente.findUniqueOrThrow({ where: { id: beta } })).toMatchObject({ cargaId: tercera, estado: 'PENDIENTE' });
    expect(await prisma.activoFijo.findUniqueOrThrow({ where: { id: torno } })).toMatchObject({ cargaId: tercera, activo: true });
    expect(await prisma.activoFijo.count({ where: { companyId: E, activo: true } })).toBe(2);
  });

  it('al deshacer la tercera y la segunda, todo vuelve a la primera', async () => {
    await prisma.invoicePayment.updateMany({ where: { companyId: E, invoiceId: beta }, data: { estado: 'ANULADO' } });
    for (const version of [3, 2]) {
      await deshacerCarga(E, 2027, await cargaDe(version), {}, USUARIO_PRUEBA);
      const primera = await cargaDe(1);
      expect(await vivas(E)).toEqual(DOCUMENTOS_A);
      expect(await prisma.partidaPendiente.count({ where: { companyId: E, cargaId: primera, estado: { not: 'ANULADA' } } })).toBe(5);
      expect(await prisma.activoFijo.count({ where: { companyId: E, cargaId: primera, activo: true } })).toBe(2);
    }
  }, 120_000);
});

describe('sin fichero de cartera y con algo ya cobrado de lo pendiente', () => {
  const E = (n: number) => `com9-detalle${n}-${SUFIJO}`;
  const SALDOS = { '4300000001': 6050, '4300000002': 6050, '4000000001': 2420, '4000000002': 2420, '4100000001': 605 };

  it('cada cliente y proveedor queda con el saldo de la apertura, sin contar dos veces la que sigue', async () => {
    await empresaDePrueba(E(1));
    await traerCarga(E(1), Object.values(ficherosEmpresaA()), AJUSTES_A);
    const beta = await cobrar(E(1), 'A-2026-002', 1000);
    const { r } = await traerCarga(E(1), sin('cartera'), AJUSTES_A);
    expect(r.vista.confirmacion).toMatch(/ 4 facturas pendientes/); // la que sigue no se crea
    expect(await pendientePorSubcuenta(E(1))).toEqual(SALDOS);
    expect(await prisma.partidaPendiente.findUniqueOrThrow({ where: { id: beta.id } })).toMatchObject({ cargaId: r.carga.id, estado: 'PENDIENTE' });
    // Los otros cuatro, con su saldo sin detalle.
    expect(await prisma.partidaPendiente.count({ where: { companyId: E(1), estado: { not: 'ANULADA' }, sinDetalle: true } })).toBe(4);
  }, 120_000);

  it('si la apertura nueva deja a cero al cliente, la que sigue queda compensada', async () => {
    await empresaDePrueba(E(2));
    await traerCarga(E(2), Object.values(ficherosEmpresaA()), AJUSTES_A);
    await cobrar(E(2), 'A-2026-002', 1000);
    await traerCarga(E(2), saldados('sin cartera'), AJUSTES_DEF);
    expect(await pendientePorSubcuenta(E(2))).toEqual({ '4300000002': 0 });
  }, 120_000);

  it('un «Saldo sin detalle» ya cobrado en parte sigue, y lo que cambia el saldo va aparte', async () => {
    const DOC = 'Saldo sin detalle a 31-12-2026';
    const MENOS: AsientoPrueba = { numero: 12, fecha: '2026-12-31', concepto: 'Abono a Beta', lineas: [['4300000002', 0, 50], ['1120000000', 50, 0]] };
    await empresaDePrueba(E(3));
    await traerCarga(E(3), sin('cartera'), AJUSTES_A);
    const beta = await prisma.partidaPendiente.findFirstOrThrow({ where: { companyId: E(3), subcuenta: '4300000002', numeroDocumento: DOC } });
    await prisma.invoicePayment.create({ data: { companyId: E(3), invoiceType: 'PARTIDA', invoiceId: beta.id, fecha: '2027-01-20', importe: 1000, cuentaTesoreria: '5720000001', estado: 'ACTIVO' } });
    const { cartera: _cartera, ...resto } = ficherosEmpresaADefinitiva([MENOS]);
    const { r } = await traerCarga(E(3), Object.values(resto), AJUSTES_DEF);
    expect(r.vista.comprobaciones.puntos.find((p) => p.clave === 'cartera:cuadre')?.texto).toMatch(/^En 5 clientes o proveedores las facturas pendientes no suman su saldo/);
    expect(r.vista.cartera).toMatchObject({ partidas: 0, sinDetalle: 5 });
    expect(await pendientePorSubcuenta(E(3))).toEqual({ ...SALDOS, '4300000002': 6000 });
    const suyas = await prisma.partidaPendiente.findMany({ where: { companyId: E(3), subcuenta: '4300000002', estado: { not: 'ANULADA' } }, orderBy: { importePendiente: 'desc' } });
    expect(suyas.map((p) => [p.numeroDocumento, Number(p.importePendiente), p.sinDetalle])).toEqual([
      [DOC, 6050, true],
      [`${DOC} (2)`, -50, true],
    ]);
  }, 120_000);
});

describe('sin fichero de cartera, con pendientes en cuentas que no son 430, 400 ni 410', () => {
  const E = `com9-anticipo-${SUFIJO}`;
  const ANTICIPO: AsientoPrueba = { numero: 13, fecha: '2026-12-31', concepto: 'Anticipo de Alfa', lineas: [['1120000000', 500, 0], ['4380000001', 0, 500]] };
  it('lo pendiente de la 438 no se pierde si sigue en la apertura', async () => {
    await empresaDePrueba(E);
    const cartera = [...CARTERA_A, { ...CARTERA_A[0], subcuenta: '4380000001', documento: 'ANT-1', importe: -500, pendiente: -500 }];
    await traerCarga(E, Object.values(ficherosEmpresaADefinitiva([ANTICIPO], { cartera })), AJUSTES_A);
    const { cartera: _cartera, ...resto } = ficherosEmpresaADefinitiva([ANTICIPO, TODO_SALDADO]);
    await traerCarga(E, Object.values(resto), AJUSTES_DEF);
    expect(await pendientePorSubcuenta(E)).toEqual({ '4380000001': -500 });
  }, 120_000);
});

describe('sin fichero de cartera, con una factura pendiente que ya estaba en Compras', () => {
  const E = (n: number) => `com9-enlace${n}-${SUFIJO}`;
  /** Carga con cartera y FP-77 (2.420 €) enlazada a su compra de la app. */
  const preparar = async (companyId: string) => {
    await empresaDePrueba(companyId);
    await traerCarga(companyId, Object.values(ficherosEmpresaA()), AJUSTES_A);
    const p = await prisma.partidaPendiente.findFirstOrThrow({ where: { companyId, numeroDocumento: 'FP-77' } });
    const compra = await prisma.expenseInvoice.create({
      data: { companyId, supplierId: p.supplierId!, serie: 'G', numero: 77, numeroCompleto: 'G-2026-077', numeroFacturaProveedor: 'FP-77', fechaEmision: '2026-03-10', fechaVencimiento: '2026-04-10', estado: 'ACCOUNTED', baseTotal: 2000, ivaTotal: 420, totalFactura: 2420 },
    });
    await prisma.partidaPendiente.update({ where: { id: p.id }, data: { expenseInvoiceId: compra.id } });
    return { id: p.id, compra: compra.id };
  };

  it('sigue unida a su compra: no se puede pagar por los dos sitios', async () => {
    const { id, compra } = await preparar(E(1));
    await traerCarga(E(1), sin('cartera'), AJUSTES_A);
    expect(await prisma.partidaPendiente.findUniqueOrThrow({ where: { id } })).toMatchObject({ estado: 'PENDIENTE', expenseInvoiceId: compra });
    expect(await pendientePorSubcuenta(E(1))).toEqual({ '4300000001': 6050, '4300000002': 6050, '4000000001': 2420, '4000000002': 2420, '4100000001': 605 });
  }, 120_000);

  it('si la apertura nueva deja a cero al proveedor, deja de contar', async () => {
    await preparar(E(2));
    await traerCarga(E(2), saldados('sin cartera'), AJUSTES_DEF);
    expect(await vivas(E(2))).toEqual([]);
  }, 120_000);
});

describe('una carga sin saldos no toca lo que dice la apertura que ya hay', () => {
  const E = (n: number) => `com9-solo${n}-${SUFIJO}`;
  const SALDOS = { '4300000001': 6050, '4300000002': 6050, '4000000001': 2420, '4000000002': 2420, '4100000001': 605 };
  const { plan, cartera } = ficherosEmpresaA();

  it('solo la cartera, que faltaba: cada cliente y proveedor queda con su saldo, ya con el detalle', async () => {
    await empresaDePrueba(E(1));
    await traerCarga(E(1), sin('cartera'), AJUSTES_A);
    const { r } = await traerCarga(E(1), [cartera], {});
    expect(r.vista.comprobaciones.puntos.map((p) => p.clave)).not.toContain('cartera:cuadre');
    expect(await vivas(E(1))).toEqual(DOCUMENTOS_A);
    expect(await pendientePorSubcuenta(E(1))).toEqual(SALDOS);
  }, 120_000);

  it('solo una cartera con todo a cero: avisa y el saldo sigue pendiente, sin detalle', async () => {
    await empresaDePrueba(E(2));
    await traerCarga(E(2), Object.values(ficherosEmpresaA()), AJUSTES_A);
    const { r } = await traerCarga(E(2), [ficherosEmpresaADefinitiva([], { cartera: A_CERO }).cartera], {});
    expect(r.vista.comprobaciones.puntos.map((p) => p.clave)).toContain('cartera:cuadre');
    expect(await pendientePorSubcuenta(E(2))).toEqual(SALDOS);
  }, 120_000);

  it('solo la cartera en una empresa sin apertura: las facturas, sin inventar saldos en contra', async () => {
    await empresaDePrueba(E(3));
    await traerCarga(E(3), [plan, cartera], {});
    expect(await vivas(E(3))).toEqual(DOCUMENTOS_A);
    expect(await pendientePorSubcuenta(E(3))).toEqual(SALDOS);
  }, 120_000);

  it('un diario con el cierre dentro (todo a cero) no quita las facturas pendientes', async () => {
    const CIERRE: AsientoPrueba = { numero: 11, fecha: '2026-12-31', concepto: 'Cierre', lineas: SALDOS_A.filter((x) => x.saldo !== 0).map((x) => [x.codigo, x.saldo < 0 ? -x.saldo : 0, x.saldo > 0 ? x.saldo : 0]) };
    await empresaDePrueba(E(4));
    await traerCarga(E(4), Object.values(ficherosEmpresaA()), AJUSTES_A);
    await traerCarga(E(4), [{ nombre: 'diario_con_cierre.xlsx', contenido: libro([['Diario', filasDiario([...DIARIO_A, CIERRE], PLAN_A)]]) }], {});
    expect(await prisma.journalEntry.count({ where: { companyId: E(4), estado: 'POSTED', origen: 'APERTURA' } })).toBe(1);
    expect(await vivas(E(4))).toEqual(DOCUMENTOS_A);
    expect(await pendientePorSubcuenta(E(4))).toEqual(SALDOS);
  }, 120_000);
});

describe('algo se apunta entre confirmar la carga y su fase', () => {
  const E = (n: number) => `com9-entre${n}-${SUFIJO}`;
  const hastaFase = async (companyId: string, cargaId: string, fase: string) => {
    for (let i = 0; i < 20; i++) if ((await aplicarFase(companyId, 2027, cargaId, USUARIO_PRUEBA)).siguiente === fase) return;
    throw new Error(`No llega a ${fase}`);
  };

  it('un cobro: la fase para y lo dice; al anularlo, sigue', async () => {
    await empresaDePrueba(E(1));
    await traerCarga(E(1), Object.values(ficherosEmpresaA()), AJUSTES_A);
    const r = await analizar(E(1), saldados('a cero'), AJUSTES_DEF);
    await confirmarCarga(E(1), 2027, r.carga.id, r.vista.huella, USUARIO_PRUEBA);
    await hastaFase(E(1), r.carga.id, 'CARTERA');
    const beta = await cobrar(E(1), 'A-2026-002', 1000);
    await expect(aplicarFase(E(1), 2027, r.carga.id, USUARIO_PRUEBA)).rejects.toThrow(/A-2026-002 .*cobros o pagos de 2027.*después de confirmar/);
    expect(await vivas(E(1))).toEqual(DOCUMENTOS_A);
    await prisma.invoicePayment.updateMany({ where: { companyId: E(1), invoiceId: beta.id }, data: { estado: 'ANULADO' } });
    await aplicarTodo(E(1), r.carga.id);
    expect(await vivas(E(1))).toEqual([]);
  }, 120_000);

  it('una amortización: lo mismo con el bien', async () => {
    await empresaDePrueba(E(2));
    await traerCarga(E(2), Object.values(ficherosEmpresaA()), AJUSTES_A);
    const definitiva = ficherosEmpresaADefinitiva([{ numero: 12, fecha: '2026-12-31', concepto: 'Amortización complementaria', lineas: [['6810000000', 100, 0], ['2813000000', 0, 100]] }], { inmovilizado: INMOVILIZADO_A.map((b, i) => (i === 0 ? { ...b, acumulada: 3100 } : b)) });
    const r = await analizar(E(2), Object.values(definitiva), { ...AJUSTES_DEF, resultadoDeclarado: 7100 });
    expect(errores(r)).toBe('');
    await confirmarCarga(E(2), 2027, r.carga.id, r.vista.huella, USUARIO_PRUEBA);
    await hastaFase(E(2), r.carga.id, 'INMOVILIZADO');
    const torno = await prisma.activoFijo.findFirstOrThrow({ where: { companyId: E(2), descripcion: 'Torno CNC', activo: true } });
    await prisma.dotacionAmortizacion.create({ data: { companyId: E(2), activoFijoId: torno.id, periodo: '2027-01', importe: 83.33, journalEntryId: `prueba-${E(2)}` } });
    await expect(aplicarFase(E(2), 2027, r.carga.id, USUARIO_PRUEBA)).rejects.toThrow(/Torno CNC.*después de confirmar/);
    expect(await prisma.activoFijo.count({ where: { companyId: E(2), activo: true } })).toBe(2);
  }, 120_000);
});

describe('un bien vendido entre confirmar la carga y su fase', () => {
  const E = `com9-entreventa-${SUFIJO}`;
  it('si el fichero lo trae con otra amortización, la fase para y dice cuál; al corregir su ficha, sigue', async () => {
    await empresaDePrueba(E);
    await traerCarga(E, Object.values(ficherosEmpresaA()), AJUSTES_A);
    const definitiva = ficherosEmpresaADefinitiva([{ numero: 12, fecha: '2026-12-31', concepto: 'Amortización complementaria', lineas: [['6810000000', 100, 0], ['2813000000', 0, 100]] }], { inmovilizado: INMOVILIZADO_A.map((b, i) => (i === 0 ? { ...b, acumulada: 3100 } : b)) });
    const r = await analizar(E, Object.values(definitiva), { ...AJUSTES_DEF, resultadoDeclarado: 7100 });
    await confirmarCarga(E, 2027, r.carga.id, r.vista.huella, USUARIO_PRUEBA);
    for (let i = 0; i < 20; i++) if ((await aplicarFase(E, 2027, r.carga.id, USUARIO_PRUEBA)).siguiente === 'INMOVILIZADO') break;
    const torno = await prisma.activoFijo.findFirstOrThrow({ where: { companyId: E, descripcion: 'Torno CNC', activo: true } });
    await prisma.activoFijo.update({ where: { id: torno.id }, data: { activo: false, fechaBaja: '2027-02-28' } });
    await expect(aplicarFase(E, 2027, r.carga.id, USUARIO_PRUEBA)).rejects.toThrow(/Torno CNC.*baja.*corrige su ficha/i);
    await actualizarActivo(E, torno.id, { amortAcumuladaInicial: 3100 }, USUARIO_PRUEBA);
    await aplicarTodo(E, r.carga.id);
    const tornos = await prisma.activoFijo.findMany({ where: { companyId: E, descripcion: 'Torno CNC' } });
    expect(tornos.map((t) => [t.id, t.activo, t.fechaBaja])).toEqual([[torno.id, false, '2027-02-28']]);
  }, 120_000);
});

describe('un abono de 2027 descontado de una factura que está dos veces', () => {
  const E = (n: number) => `com9-abono${n}-${SUFIJO}`;
  /** Un abono de 121 € del proveedor de FP-77, descontado de esa factura de 2026. */
  const abonar = async (companyId: string) => {
    const p = await prisma.partidaPendiente.findFirstOrThrow({ where: { companyId, numeroDocumento: 'FP-77', estado: { not: 'ANULADA' } } });
    await registrarGasto(
      companyId,
      { proveedor: { id: p.supplierId! }, numeroFacturaProveedor: 'AB-1', fechaEmision: '2027-01-20', tipoGasto: 'COMPRA', lineas: [{ descripcion: 'Devolución', cantidad: 1, precioUnitario: -100, tipoIva: 21, cuenta: '608' }], rectificativa: { tipo: 'I', causa: 'DEVOLUCION', originales: [{ numero: 'FP-77', fecha: '2026-03-10' }], yaPagada: false } },
      { contabilizar: 'POSTED' },
    );
    return p;
  };
  const otraFila = async (companyId: string, id: string, data: { subcuenta?: string; cargaId?: string }) => {
    const { id: _i, createdAt: _c, updatedAt: _u, ...p } = await prisma.partidaPendiente.findUniqueOrThrow({ where: { id } });
    return prisma.partidaPendiente.create({ data: { ...p, estado: 'PENDIENTE', ...data } });
  };

  it('en otra subcuenta del proveedor: repetir la carga no se queda parada', async () => {
    await empresaDePrueba(E(1));
    await traerCarga(E(1), Object.values(ficherosEmpresaA()), AJUSTES_A);
    const p = await abonar(E(1));
    await otraFila(E(1), p.id, { subcuenta: '4100000077' });
    await traerCarga(E(1), Object.values(ficherosEmpresaA()), AJUSTES_A);
    expect(await vivas(E(1))).toEqual(DOCUMENTOS_A);
    expect((await prisma.partidaPendiente.findUniqueOrThrow({ where: { id: p.id } })).estado).toBe('PARCIAL');
  }, 120_000);

  it('en una copia del fallo antiguo: la carga de la copia se puede deshacer', async () => {
    await empresaDePrueba(E(2));
    await traerCarga(E(2), Object.values(ficherosEmpresaA()), AJUSTES_A);
    const p = await abonar(E(2));
    const { r } = await traerCarga(E(2), sin('sumasSaldos', 'diario', 'cartera', 'inmovilizado'), { resultadoDeclarado: 7200 });
    const copia = await otraFila(E(2), p.id, { cargaId: r.carga.id });
    expect((await deshacerCarga(E(2), 2027, r.carga.id, { simular: true }, USUARIO_PRUEBA)).bloqueos).toEqual([]);
    await deshacerCarga(E(2), 2027, r.carga.id, {}, USUARIO_PRUEBA);
    expect((await prisma.partidaPendiente.findUniqueOrThrow({ where: { id: copia.id } })).estado).toBe('ANULADA');
    expect((await prisma.partidaPendiente.findUniqueOrThrow({ where: { id: p.id } })).estado).toBe('PARCIAL');
  }, 120_000);
});

describe('un bien vendido en 2027 antes de traer la definitiva', () => {
  const E = `com9-baja-${SUFIJO}`;
  it('sigue de baja, no se crea otra vez, y al deshacer vuelve a su carga', async () => {
    await empresaDePrueba(E);
    const { r: primera } = await traerCarga(E, Object.values(ficherosEmpresaA()), AJUSTES_A);
    const torno = await prisma.activoFijo.findFirstOrThrow({ where: { companyId: E, descripcion: 'Torno CNC' } });
    await prisma.activoFijo.update({ where: { id: torno.id }, data: { activo: false, fechaBaja: '2027-02-28' } });
    const { r: segunda } = await traerCarga(E, Object.values(ficherosEmpresaA()), AJUSTES_DEF);
    const tornos = await prisma.activoFijo.findMany({ where: { companyId: E, descripcion: 'Torno CNC' } });
    expect(tornos.map((t) => [t.id, t.cargaId, t.activo, t.fechaBaja])).toEqual([[torno.id, segunda.carga.id, false, '2027-02-28']]);
    await deshacerCarga(E, 2027, segunda.carga.id, {}, USUARIO_PRUEBA);
    const despues = await prisma.activoFijo.findMany({ where: { companyId: E, descripcion: 'Torno CNC' } });
    expect(despues.map((t) => [t.id, t.cargaId, t.activo, t.fechaBaja])).toEqual([[torno.id, primera.carga.id, false, '2027-02-28']]);
  }, 120_000);
});

describe('dos bienes con el mismo nombre y la misma cuenta', () => {
  const E = (n: number) => `com9-iguales${n}-${SUFIJO}`;
  const [torno, mesas] = INMOVILIZADO_A;
  const preparar = async (companyId: string, acumuladas: [number, number]) => {
    const ficheros = Object.values(ficherosEmpresaADefinitiva([], { inmovilizado: [...acumuladas.map((acumulada) => ({ ...torno, coste: 5000, acumulada })), mesas] }));
    await empresaDePrueba(companyId);
    await traerCarga(companyId, ficheros, AJUSTES_A);
    return { ficheros, tornos: await prisma.activoFijo.findMany({ where: { companyId, descripcion: 'Torno CNC' } }) };
  };
  /** La definitiva con un torno menos: el diario trae su venta, con perdida (y lo que se amortiza el otro en 2026), para que el fichero cuadre con sus cuentas. */
  const soloUno = (queda: number, vendido: number, dotado = 0) => {
    const venta: AsientoPrueba = { numero: 12, fecha: '2026-12-15', concepto: 'Venta de un torno', lineas: [['2813000000', vendido, 0], ['6710000000', 5000 - vendido, 0], ['2130000000', 0, 5000]] };
    const dotacion: AsientoPrueba[] = dotado ? [{ numero: 13, fecha: '2026-12-31', concepto: 'Amortización de 2026', lineas: [['6810000000', dotado, 0], ['2813000000', 0, dotado]] }] : [];
    return { ficheros: Object.values(ficherosEmpresaADefinitiva([venta, ...dotacion], { inmovilizado: [{ ...torno, coste: 5000, acumulada: queda }, mesas] })), ajustes: { ...AJUSTES_DEF, resultadoDeclarado: 7200 - 5000 + vendido - dotado } };
  };
  const quedan = async (companyId: string) =>
    (await prisma.activoFijo.findMany({ where: { companyId, descripcion: 'Torno CNC', OR: [{ activo: true }, { fechaBaja: { not: null } }] } })).map((t) => `${Number(t.amortAcumuladaInicial)} ${t.fechaBaja ?? 'en uso'}`).sort();

  it('si se vende uno, el otro sigue en uso', async () => {
    const { ficheros, tornos } = await preparar(E(1), [1500, 1500]);
    await prisma.activoFijo.update({ where: { id: tornos[0].id }, data: { activo: false, fechaBaja: '2027-02-28' } });
    await traerCarga(E(1), ficheros, AJUSTES_DEF);
    expect(await quedan(E(1))).toEqual(['1500 2027-02-28', '1500 en uso']);
  }, 120_000);

  it('si uno se dio de baja en 2026 y el fichero trae solo el otro, el otro sigue en uso', async () => {
    const { tornos } = await preparar(E(3), [1500, 1500]);
    await prisma.activoFijo.update({ where: { id: tornos[0].id }, data: { activo: false, fechaBaja: '2026-12-15' } });
    const { ficheros, ajustes } = soloUno(1500, 1500);
    const r = await analizar(E(3), ficheros, ajustes);
    expect(errores(r)).toBe('');
    await confirmarCarga(E(3), 2027, r.carga.id, r.vista.huella, USUARIO_PRUEBA);
    await aplicarTodo(E(3), r.carga.id);
    expect(await quedan(E(3))).toEqual(['1500 2026-12-15', '1500 en uso']);
  }, 120_000);

  const conUnoDeBaja = async (companyId: string, [vendido, otro]: [number, number], fechaBaja: string, queda: number) => {
    const { tornos } = await preparar(companyId, [vendido, otro]);
    await prisma.activoFijo.update({ where: { id: tornos.find((t) => Number(t.amortAcumuladaInicial) === vendido)!.id }, data: { activo: false, fechaBaja } });
    const { ficheros, ajustes } = soloUno(queda, vendido, queda - otro);
    const r = await analizar(companyId, ficheros, ajustes);
    expect(errores(r)).toBe('');
    await confirmarCarga(companyId, 2027, r.carga.id, r.vista.huella, USUARIO_PRUEBA);
    await aplicarTodo(companyId, r.carga.id);
    return quedan(companyId);
  };

  it('el que sigue llega con la amortización de 2026, igual a la que tenía el vendido: el vendido no le quita la fila', async () => {
    expect(await conUnoDeBaja(E(5), [2000, 1000], '2026-12-15', 2000)).toEqual(['2000 2026-12-15', '2000 en uso']);
  }, 120_000);

  it('el que sigue llega con la amortización de 2026 y los dos tenían la misma: no se para', async () => {
    expect(await conUnoDeBaja(E(6), [1500, 1500], '2026-12-15', 2000)).toEqual(['1500 2026-12-15', '2000 en uso']);
  }, 120_000);

  it('la baja se apunta en 2027 y el fichero ya trae uno solo, idéntico: el otro sigue en uso', async () => {
    expect(await conUnoDeBaja(E(7), [1500, 1500], '2027-01-10', 1500)).toEqual(['1500 2027-01-10', '1500 en uso']);
  }, 120_000);

  it('uno de baja con otra amortización y el fichero trae solo el otro: no se confunden, ni al confirmar ni en la fase', async () => {
    const { tornos } = await preparar(E(4), [2000, 1000]);
    const vendido = tornos.find((t) => Number(t.amortAcumuladaInicial) === 2000)!;
    const { ficheros, ajustes } = soloUno(1000, 2000);
    const r = await analizar(E(4), ficheros, ajustes);
    expect(errores(r)).toBe('');
    await confirmarCarga(E(4), 2027, r.carga.id, r.vista.huella, USUARIO_PRUEBA);
    await prisma.activoFijo.update({ where: { id: vendido.id }, data: { activo: false, fechaBaja: '2027-01-10' } });
    await aplicarTodo(E(4), r.carga.id);
    expect(await quedan(E(4))).toEqual(['1000 en uso', '2000 2027-01-10']);
    const otra = await analizar(E(4), ficheros, ajustes);
    expect(errores(otra)).toBe('');
  }, 120_000);

  it('con distinta amortización y los dos amortizados en 2027, siguen los dos', async () => {
    const { ficheros, tornos } = await preparar(E(2), [2000, 1000]);
    for (const t of tornos) await prisma.dotacionAmortizacion.create({ data: { companyId: E(2), activoFijoId: t.id, periodo: '2027-01', importe: 41.67, journalEntryId: `prueba-${t.id}` } });
    await traerCarga(E(2), ficheros, AJUSTES_DEF);
    expect(await quedan(E(2))).toEqual(['1000 en uso', '2000 en uso']);
  }, 120_000);
});

describe('con la factura duplicada por el fallo antiguo', () => {
  const E = (n: number) => `com9-doble${n}-${SUFIJO}`;
  /** Carga 1 con un cobro en Beta, carga 2 sin nada y, a mano, la copia de Beta que creaba el codigo de antes. */
  const preparar = async (companyId: string) => {
    await empresaDePrueba(companyId);
    await traerCarga(companyId, Object.values(ficherosEmpresaA()), AJUSTES_A);
    const { createdAt: _c, updatedAt: _u, id, ...beta } = await cobrar(companyId, 'A-2026-002', 1000);
    const { r } = await traerCarga(companyId, sin('sumasSaldos', 'diario', 'cartera', 'inmovilizado'), { resultadoDeclarado: 7200 });
    const copia = await prisma.partidaPendiente.create({ data: { ...beta, cargaId: r.carga.id } });
    return { id, copia: copia.id };
  };

  it('la siguiente la deja una vez y se puede deshacer', async () => {
    const { id } = await preparar(E(1));
    const { r } = await traerCarga(E(1), Object.values(ficherosEmpresaA()), AJUSTES_A);
    expect(await vivas(E(1))).toEqual(DOCUMENTOS_A);
    await prisma.invoicePayment.updateMany({ where: { companyId: E(1), invoiceId: id }, data: { estado: 'ANULADO' } });
    await deshacerCarga(E(1), 2027, r.carga.id, {}, USUARIO_PRUEBA);
    const primera = await prisma.cargaArranque.findFirstOrThrow({ where: { companyId: E(1), version: 1 } });
    expect(await prisma.partidaPendiente.findUniqueOrThrow({ where: { id } })).toMatchObject({ cargaId: primera.id, estado: 'PENDIENTE' });
  }, 120_000);

  it('con cobros en las dos, lo dice en el resumen y no deja confirmar', async () => {
    const { copia } = await preparar(E(2));
    await prisma.invoicePayment.create({ data: { companyId: E(2), invoiceType: 'PARTIDA', invoiceId: copia, fecha: '2027-01-21', importe: 500, cuentaTesoreria: '5720000001', estado: 'ACTIVO' } });
    const r = await analizar(E(2), Object.values(ficherosEmpresaA()), AJUSTES_A);
    expect(errores(r)).toMatch(/A-2026-002 \(4300000002\) está dos veces/);
    expect(r.vista.puedeConfirmar).toBe(false);
  }, 120_000);
});
