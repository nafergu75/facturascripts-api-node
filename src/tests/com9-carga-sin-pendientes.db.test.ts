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
import { confirmarCarga } from '../services/arranque/aplicar.service';
import { subirYAnalizar, type RespuestaCarga } from '../services/arranque/cargas.service';
import { deshacerCarga } from '../services/arranque/deshacer.service';
import { AJUSTES_A, CARTERA_A, DIARIO_A, filasDiario, ficherosEmpresaA, ficherosEmpresaADefinitiva, libro, PLAN_A, SALDOS_A, type AsientoPrueba, type FicheroPrueba } from './fixtures/arranque/generar';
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

  it('al deshacerla vuelven como estaban', async () => {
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
