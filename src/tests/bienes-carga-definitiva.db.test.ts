/**
 * Bienes de inmovilizado al repetir «Traer la contabilidad de 2026» con la definitiva:
 *  - dos con el mismo nombre se distinguen por su fecha de alta;
 *  - deshacer una carga avisa de las bajas que se pierden;
 *  - la ficha de un terreno (o de un bien sin porcentaje) se puede corregir;
 *  - avisa si un bien del fichero ya esta dado de alta a mano;
 *  - el porcentaje de amortizacion escrito a mano sigue si el fichero no lo trae.
 *
 * Necesita MySQL.
 */
import { describe, it, expect } from '@jest/globals';
import { prisma } from '../config/database';
import { subirYAnalizar, type RespuestaCarga } from '../services/arranque/cargas.service';
import { deshacerCarga } from '../services/arranque/deshacer.service';
import { actualizarActivo, anularDotacionMes, calcularDotaciones, crearActivo, darDeBaja, mesesSinDotar } from '../services/arranque/inmovilizado.service';
import { comprobacionesArranque } from '../services/arranque/seguimiento.service';
import type { HttpError } from '../utils/http-errors';
import { AJUSTES_A, ficherosEmpresaA, ficherosEmpresaADefinitiva, INMOVILIZADO_A, type AsientoPrueba, type FicheroPrueba } from './fixtures/arranque/generar';
import { empresaDePrueba, TODOS, traerCarga, USUARIO_PRUEBA as U } from './fixtures/arranque/importar';

const SUFIJO = Date.now();
const [TORNO, MESAS] = INMOVILIZADO_A;
type Bien = typeof TORNO;
/** La columna del porcentaje, vacia. */
const SIN_PORCENTAJE = '' as unknown as number;

const provisional = (bienes: Bien[]) => Object.values(ficherosEmpresaADefinitiva([], { inmovilizado: bienes }));
/** La definitiva: la gestoria ha apuntado `dotado` de amortizacion de 2026 en la 2813. */
const definitiva = (bienes: Bien[], dotado: number): { ficheros: FicheroPrueba[]; ajustes: unknown } => {
  const asiento: AsientoPrueba = { numero: 12, fecha: '2026-12-31', concepto: 'Amortización de 2026', lineas: [['6810000000', dotado, 0], ['2813000000', 0, dotado]] };
  return { ficheros: Object.values(ficherosEmpresaADefinitiva(dotado ? [asiento] : [], { inmovilizado: bienes })), ajustes: { ...AJUSTES_A, tipoCarga: 'DEFINITIVA', resultadoDeclarado: 7200 - dotado } };
};
const analizar = (companyId: string, ficheros: FicheroPrueba[], ajustes: unknown) =>
  subirYAnalizar(companyId, 2027, U, ficheros.map((f) => ({ nombre: f.nombre, contenido: f.contenido })), ajustes, TODOS);
const errores = (r: RespuestaCarga) => r.vista.comprobaciones.puntos.filter((p) => p.nivel === 'ERROR').map((p) => p.texto).join(' | ');
const bienes = (companyId: string, descripcion: string) =>
  prisma.activoFijo.findMany({ where: { companyId, descripcion, OR: [{ activo: true }, { fechaBaja: { not: null } }] }, orderBy: { fechaAlta: 'asc' } });
async function error(p: Promise<unknown>): Promise<HttpError> {
  try {
    await p;
  } catch (e) {
    return e as HttpError;
  }
  throw new Error('No ha fallado');
}

describe('dos bienes con el mismo nombre y distinta fecha de alta', () => {
  const E = (n: number) => `bienes-fecha${n}-${SUFIJO}`;
  const viejo = { ...TORNO, fechaAlta: '2022-01-01', coste: 5000, acumulada: 2000 };
  const nuevo = { ...TORNO, fechaAlta: '2024-01-01', coste: 5000, acumulada: 1000, coeficiente: 20 };
  const quedan = async (companyId: string) => (await bienes(companyId, 'Torno CNC')).map((t) => `${t.fechaAlta} ${Number(t.amortAcumuladaInicial)} ${t.fechaBaja ?? 'en uso'}`);

  it('el vendido no se queda con la amortización del otro: lo dice y, al corregir su ficha, cada uno con la suya', async () => {
    await empresaDePrueba(E(1));
    await traerCarga(E(1), provisional([viejo, nuevo, MESAS]), AJUSTES_A);
    const vendido = (await bienes(E(1), 'Torno CNC'))[0];
    await darDeBaja(E(1), vendido.id, '2027-02-10', U);
    // Con la amortización de 2026, el nuevo llega con los 2.000 que tenía el viejo.
    const { ficheros, ajustes } = definitiva([{ ...viejo, acumulada: 2500 }, { ...nuevo, acumulada: 2000 }, MESAS], 1500);
    expect(errores(await analizar(E(1), ficheros, ajustes))).toMatch(/Un bien que ya está de baja viene con otro coste u otra amortización en el inmovilizado nuevo: Torno CNC/);
    await actualizarActivo(E(1), vendido.id, { amortAcumuladaInicial: 2500 }, U);
    await traerCarga(E(1), ficheros, ajustes);
    expect(await quedan(E(1))).toEqual(['2022-01-01 2500 2027-02-10', '2024-01-01 2000 en uso']);
  }, 120_000);

  it('si la gestoría corrige la fecha de alta de un bien ya amortizado en 2027, sigue siendo el mismo', async () => {
    await empresaDePrueba(E(2));
    await traerCarga(E(2), provisional([TORNO, MESAS]), AJUSTES_A);
    const [torno] = await bienes(E(2), 'Torno CNC');
    await prisma.dotacionAmortizacion.create({ data: { companyId: E(2), activoFijoId: torno.id, periodo: '2027-01', importe: 84.93, journalEntryId: `prueba-${torno.id}` } });
    const { ficheros, ajustes } = definitiva([{ ...TORNO, fechaAlta: '2024-01-15' }, MESAS], 0);
    await traerCarga(E(2), ficheros, ajustes);
    expect((await bienes(E(2), 'Torno CNC')).map((t) => t.id)).toEqual([torno.id]);
  }, 120_000);
});

describe('deshacer una carga con un bien dado de baja después', () => {
  const E = `bienes-baja-${SUFIJO}`;
  const avisos = async (cargaId: string) => (await deshacerCarga(E, 2027, cargaId, { simular: true }, U)).acciones.filter((a) => /baja/.test(a));

  it('avisa de la baja que se pierde, con el nombre y la fecha; de la que sigue, no', async () => {
    await empresaDePrueba(E);
    const { r } = await traerCarga(E, Object.values(ficherosEmpresaA()), AJUSTES_A);
    expect(await avisos(r.carga.id)).toEqual([]);
    const [torno] = await bienes(E, 'Torno CNC');
    await darDeBaja(E, torno.id, '2027-01-15', U);
    expect(await avisos(r.carga.id)).toEqual([
      'Se pierde la baja de 1 bien (Torno CNC, el 15/01/2027). Si vuelve con otra carga, dale de baja otra vez en Contabilidad > Inmovilizado.',
    ]);
    // La siguiente lo trae igual: sigue de baja, pasa a esa carga y, al deshacerla, vuelve a la suya con su baja.
    const segunda = await traerCarga(E, Object.values(ficherosEmpresaA()), AJUSTES_A);
    expect(await avisos(segunda.r.carga.id)).toEqual([]);
    const [mesas] = await bienes(E, 'Mesas y sillas');
    await darDeBaja(E, mesas.id, '2027-03-01', U);
    expect(await avisos(segunda.r.carga.id)).toEqual([expect.stringContaining('(Mesas y sillas, el 01/03/2027)')]);
    await deshacerCarga(E, 2027, segunda.r.carga.id, {}, U);
    expect((await bienes(E, 'Torno CNC')).map((t) => t.fechaBaja)).toEqual(['2027-01-15']);
  }, 120_000);
});

describe('deshacer la definitiva con un bien vendido que la versión anterior trae en uso', () => {
  it('dice que vuelve en uso, y que hay que darlo de baja otra vez', async () => {
    const E = `bienes-vuelve-${SUFIJO}`;
    await empresaDePrueba(E);
    await traerCarga(E, Object.values(ficherosEmpresaA()), AJUSTES_A);
    const { r } = await traerCarga(E, Object.values(ficherosEmpresaA()), AJUSTES_A);
    const [mesas] = await bienes(E, 'Mesas y sillas');
    await darDeBaja(E, mesas.id, '2027-03-01', U);
    expect((await deshacerCarga(E, 2027, r.carga.id, { simular: true }, U)).acciones.filter((a) => /baja/.test(a))).toEqual([
      'Se pierde la baja de 1 bien (Mesas y sillas, el 01/03/2027), que vuelve en uso con la versión anterior: dale de baja otra vez en Contabilidad > Inmovilizado.',
    ]);
  }, 120_000);
});

describe('bienes que no se amortizan', () => {
  const E = `bienes-terreno-${SUFIJO}`;
  const terreno: Bien = { descripcion: 'Solar', cuenta: '2100000000', cuentaAmort: '', fechaAlta: '2020-05-01', coste: 20000, acumulada: 0, coeficiente: SIN_PORCENTAJE };
  const compra: AsientoPrueba = { numero: 12, fecha: '2026-02-01', concepto: 'Solar', lineas: [['2100000000', 20000, 0], ['1120000000', 0, 20000]] };
  /** Lo que manda la pantalla al guardar: las cuentas vacias no van; el porcentaje borrado, null. */
  const deLaPantalla = (a: { descripcion: string; subcuentaBien: string; fechaAlta: string; fechaInicioAmortizacion: string; coste: unknown }, cambios: object) => ({
    descripcion: a.descripcion,
    subcuentaBien: a.subcuentaBien,
    fechaAlta: a.fechaAlta,
    fechaInicioAmortizacion: a.fechaInicioAmortizacion,
    coste: Number(a.coste),
    valorResidual: 0,
    amortAcumuladaInicial: 0,
    coeficiente: 0,
    ...cambios,
  });

  it('la ficha de un terreno traído de la gestoría se puede corregir, sin porcentaje ni cuentas de amortización', async () => {
    await empresaDePrueba(E);
    await traerCarga(E, Object.values(ficherosEmpresaADefinitiva([compra], { inmovilizado: [...INMOVILIZADO_A, terreno] })), AJUSTES_A);
    const [solar] = await bienes(E, 'Solar');
    expect(solar).toMatchObject({ subcuentaAmortAcum: '', subcuentaDotacion: '' });
    const a = await actualizarActivo(E, solar.id, deLaPantalla(solar, { descripcion: 'Solar de la nave' }), U);
    expect(a).toMatchObject({ descripcion: 'Solar de la nave', subcuentaAmortAcum: '', subcuentaDotacion: '' });
    expect(Number(a.coeficiente)).toBe(0);
    await actualizarActivo(E, solar.id, deLaPantalla(a, { coeficiente: null }), U);
    // Si pasa a ser una construccion, hace falta el porcentaje y toma sus cuentas.
    expect((await error(actualizarActivo(E, solar.id, deLaPantalla(a, { subcuentaBien: '2110000000' }), U))).details).toMatchObject({ campo: 'coeficiente' });
    const nave = await actualizarActivo(E, solar.id, deLaPantalla(a, { subcuentaBien: '2110000000', coeficiente: 3 }), U);
    expect(nave).toMatchObject({ subcuentaAmortAcum: '2811000000', subcuentaDotacion: '6810000000' });
  }, 120_000);

  it('se puede dar de alta un terreno o una obra en curso, y no piden amortización', async () => {
    const T = `bienes-alta-${SUFIJO}`;
    await empresaDePrueba(T);
    for (const subcuentaBien of ['2100000000', '2310000000']) {
      const a = await crearActivo(T, { descripcion: `Bien ${subcuentaBien}`, subcuentaBien, fechaAlta: '2027-01-01', coste: 1000, coeficiente: null }, U);
      expect(a).toMatchObject({ subcuentaAmortAcum: '', subcuentaDotacion: '' });
    }
    expect(await mesesSinDotar(T, '2027-03')).toEqual([]);
    // Lo que sí se amortiza sigue pidiendo el porcentaje.
    for (const coeficiente of [null, 0]) {
      expect((await error(crearActivo(T, { descripcion: 'Torno', subcuentaBien: '2130000000', fechaAlta: '2027-01-01', coste: 1000, coeficiente }, U))).details).toMatchObject({ campo: 'coeficiente' });
    }
  }, 120_000);

  it('un bien que llegó sin porcentaje se puede corregir sin inventarse uno', async () => {
    const S = `bienes-sinpct-${SUFIJO}`;
    await empresaDePrueba(S);
    await traerCarga(S, provisional([{ ...TORNO, coeficiente: SIN_PORCENTAJE }, MESAS]), AJUSTES_A);
    const [torno] = await bienes(S, 'Torno CNC');
    const a = await actualizarActivo(S, torno.id, { descripcion: 'Torno grande', coeficiente: 0 }, U);
    expect(a).toMatchObject({ descripcion: 'Torno grande', subcuentaAmortAcum: '2813000000' });
  }, 120_000);
});

describe('un bien del fichero que ya se dio de alta a mano', () => {
  const E = `bienes-amano-${SUFIJO}`;
  const aviso = async () => (await analizar(E, Object.values(ficherosEmpresaA()), AJUSTES_A)).vista.comprobaciones.puntos.find((p) => p.clave === 'inmovilizado:a-mano');
  const aMano = (cambios: object) => crearActivo(E, { descripcion: 'Torno de control numérico', subcuentaBien: '2130000001', fechaAlta: '2024-01-10', coste: 10000, coeficiente: 10, ...cambios }, U);

  it('avisa, sin impedir la carga, y deja de avisar al dar de baja el repetido', async () => {
    await empresaDePrueba(E);
    await aMano({ descripcion: 'Otro torno', coste: 9000 });
    await aMano({ descripcion: 'Torno comprado en 2027', fechaAlta: '2027-01-05' });
    expect(await aviso()).toBeUndefined();
    const repetido = await aMano({});
    const punto = await aviso();
    expect(punto).toMatchObject({ nivel: 'AVISO', detalle: ['Torno de control numérico (2130000001, 10.000,00 €): en el fichero, Torno CNC'] });
    expect(punto!.texto).toMatch(/^1 bien dado de alta a mano parece estar también en el fichero: quedaría dos veces/);
    expect((await analizar(E, Object.values(ficherosEmpresaA()), AJUSTES_A)).vista.puedeConfirmar).toBe(true);
    await darDeBaja(E, repetido.id, '2026-12-31', U);
    expect(await aviso()).toBeUndefined();
  }, 120_000);

  it('dos bienes iguales en el fichero y uno a mano: avisa de uno', async () => {
    const D = `bienes-amano2-${SUFIJO}`;
    await empresaDePrueba(D);
    await crearActivo(D, { descripcion: 'Torno', subcuentaBien: '2130000000', fechaAlta: '2024-01-10', coste: 5000, coeficiente: 10 }, U);
    const r = await analizar(D, provisional([{ ...TORNO, coste: 5000, acumulada: 1500 }, { ...TORNO, coste: 5000, acumulada: 1500 }, MESAS]), AJUSTES_A);
    expect(r.vista.comprobaciones.puntos.find((p) => p.clave === 'inmovilizado:a-mano')?.detalle).toHaveLength(1);
  }, 120_000);
});

describe('el aviso de un bien repetido dice la verdad en cada caso', () => {
  const E = (n: string) => `bienes-rep${n}-${SUFIJO}`;
  const A_MANO = { descripcion: 'Torno a mano', subcuentaBien: '2130000001', fechaAlta: '2026-01-10', coste: 10000, coeficiente: 10 };
  const delResumen = async (companyId: string, ficheros = Object.values(ficherosEmpresaA())) =>
    (await analizar(companyId, ficheros, AJUSTES_A)).vista.comprobaciones.puntos.find((p) => p.clave === 'inmovilizado:a-mano');
  const yaImportada = async (companyId: string) => (await comprobacionesArranque(companyId))!.puntos.find((p) => p.clave === 'inmovilizado:a-mano');

  it('pide la baja cuando termine la importación; sigue avisando hasta que se hace, y al deshacer lo recuerda', async () => {
    await empresaDePrueba(E('1'));
    const mio = await crearActivo(E('1'), A_MANO, U);
    expect((await delResumen(E('1')))!.texto).toBe(
      '1 bien dado de alta a mano parece estar también en el fichero: quedaría dos veces, con doble amortización. Si es el mismo, cuando termine la importación da de baja el que apuntaste tú con fecha 31/12/2026, en Contabilidad > Inmovilizado (anula antes su amortización de 2027, si la tiene).',
    );
    const { r } = await traerCarga(E('1'), Object.values(ficherosEmpresaA()), AJUSTES_A);
    expect((await yaImportada(E('1')))!.texto).toBe(
      '1 bien dado de alta a mano parece estar también entre los de la gestoría: está dos veces, con doble amortización. Si es el mismo, da de baja el que apuntaste tú con fecha 31/12/2026, en Contabilidad > Inmovilizado (anula antes su amortización de 2027, si la tiene).',
    );
    await darDeBaja(E('1'), mio.id, '2026-12-31', U);
    expect(await yaImportada(E('1'))).toBeUndefined();
    expect((await deshacerCarga(E('1'), 2027, r.carga.id, { simular: true }, U)).acciones).toContain(
      'Te quedas sin ninguna ficha en uso de 1 bien que apuntaste tú y diste de baja a 31/12/2026 por estar repetido (Torno a mano). Si lo sigues teniendo, dalo de alta otra vez en Contabilidad > Inmovilizado, con la amortización empezando el 01/01/2027 y lo ya amortizado hasta 31/12/2026. Si no, cambia su fecha de baja a la de verdad.',
    );
  }, 120_000);

  it('si el de la gestoría ya está de baja, no avisa: no hay dos', async () => {
    await empresaDePrueba(E('2'));
    await crearActivo(E('2'), A_MANO, U);
    await traerCarga(E('2'), Object.values(ficherosEmpresaA()), AJUSTES_A);
    await darDeBaja(E('2'), (await bienes(E('2'), 'Torno CNC'))[0].id, '2026-12-31', U);
    expect(await yaImportada(E('2'))).toBeUndefined();
    expect(await delResumen(E('2'))).toBeUndefined();
  }, 120_000);

  it('si el tuyo ya está de baja en 2027, también sobra: su baja pasa a 31/12/2026 y la de verdad, al de la gestoría', async () => {
    await empresaDePrueba(E('3'));
    const mio = await crearActivo(E('3'), A_MANO, U);
    await darDeBaja(E('3'), mio.id, '2027-02-10', U);
    const punto = await delResumen(E('3'));
    expect(punto!.texto).toBe(
      '1 bien dado de alta a mano parece estar también en el fichero: quedaría dos veces, con doble amortización. Si es el mismo, cuando termine la importación haz dos cosas en Contabilidad > Inmovilizado, con «Ver también los dados de baja» marcado: primero, si ya no lo tienes, pon en el de la gestoría la fecha de baja del tuyo; después, cambia a 31/12/2026 la del que apuntaste tú (anula antes su amortización de 2027, si la tiene).',
    );
    expect(punto!.detalle).toEqual(['Torno a mano (2130000001, 10.000,00 €, de baja el 10/02/2027): en el fichero, Torno CNC']);
    await traerCarga(E('3'), Object.values(ficherosEmpresaA()), AJUSTES_A);
    const [suyo] = await bienes(E('3'), 'Torno CNC');
    await darDeBaja(E('3'), suyo.id, '2027-02-10', U);
    // Los dos de baja en 2027: enero y febrero siguen dobles.
    expect((await yaImportada(E('3')))!.texto).toMatch(/Si es el mismo, haz dos cosas .* después, cambia a 31\/12\/2026 la del que apuntaste tú/);
    await darDeBaja(E('3'), mio.id, '2026-12-31', U);
    expect(await yaImportada(E('3'))).toBeUndefined();
    expect((await mesesSinDotar(E('3'), '2027-06')).map((m) => [m.periodo, m.bienes])).toEqual([['2027-01', 2], ['2027-02', 2], ['2027-03', 1], ['2027-04', 1], ['2027-05', 1], ['2027-06', 1]]);
  }, 120_000);

  it('nombra el que se llama igual, no el primero con el mismo coste; y cuenta el que ya tenía amortización aunque su fecha sea de 2027', async () => {
    await empresaDePrueba(E('4'));
    await crearActivo(E('4'), { ...A_MANO, descripcion: 'Torno de Luis', subcuentaBien: '2130000000', fechaAlta: '2027-01-02', coste: 5000, amortAcumuladaInicial: 1500 }, U);
    const punto = await delResumen(E('4'), provisional([{ ...TORNO, descripcion: 'Torno de Marta', coste: 5000, acumulada: 1500 }, { ...TORNO, descripcion: 'Torno de Luis', coste: 5000, acumulada: 1500 }, MESAS]));
    expect(punto!.detalle).toEqual(['Torno de Luis (2130000000, 5.000,00 €): en el fichero, Torno de Luis']);
    expect(punto!.texto).toMatch(/con fecha 31\/12\/2026, en Contabilidad > Inmovilizado \(antes, anula su amortización de 2027, si la tiene, y corrige su fecha de alta, que es de 2027\)\.$/);
  }, 120_000);

  it('el tuyo, con fecha de 2027 y su amortización ya apuntada: lo que pide se puede hacer, y en ese orden', async () => {
    await empresaDePrueba(E('8'));
    const mio = await crearActivo(E('8'), { ...A_MANO, subcuentaBien: '2130000000', fechaAlta: '2027-01-02', amortAcumuladaInicial: 1500 }, U);
    await darDeBaja(E('8'), mio.id, '2027-02-10', U);
    await traerCarga(E('8'), Object.values(ficherosEmpresaA()), AJUSTES_A);
    await calcularDotaciones(E('8'), '2027-01', U);
    expect((await yaImportada(E('8')))!.texto).toMatch(/la del que apuntaste tú \(antes, anula su amortización de 2027, si la tiene, y corrige su fecha de alta, que es de 2027\)\.$/);
    await darDeBaja(E('8'), (await bienes(E('8'), 'Torno CNC'))[0].id, '2027-02-10', U);
    await anularDotacionMes(E('8'), '2027-01', U);
    await actualizarActivo(E('8'), mio.id, { fechaAlta: '2026-01-10' }, U);
    await darDeBaja(E('8'), mio.id, '2026-12-31', U);
    expect(await yaImportada(E('8'))).toBeUndefined();
  }, 120_000);

  it('uno en uso y otro de baja: las dos cosas, cuando termine la importación', async () => {
    await empresaDePrueba(E('9'));
    await crearActivo(E('9'), { ...A_MANO, coste: 5000 }, U);
    const otro = await crearActivo(E('9'), { ...A_MANO, coste: 5000, descripcion: 'Torno vendido' }, U);
    const medio = { ...TORNO, coste: 5000, acumulada: 1500 };
    await darDeBaja(E('9'), otro.id, '2027-02-10', U);
    const { texto } = (await delResumen(E('9'), provisional([medio, { ...medio, descripcion: 'Torno CNC 2' }, MESAS])))!;
    expect(texto).toMatch(/Si son los mismos, cuando termine la importación da de baja el que apuntaste tú .* Si el tuyo ya está de baja, cuando termine la importación haz dos cosas/);
  }, 120_000);

  it('al deshacer, uno igual comprado en 2027 no cuenta; uno de antes en uso cubre a uno, no a todos', async () => {
    await empresaDePrueba(E('10'));
    const sinFicha = async (cargaId: string) => (await deshacerCarga(E('10'), 2027, cargaId, { simular: true }, U)).acciones.filter((a) => /^Te quedas sin/.test(a));
    const mio = { ...A_MANO, coste: 5000 };
    const medio = { ...TORNO, coste: 5000, acumulada: 1500 };
    const a = await crearActivo(E('10'), { ...mio, descripcion: 'Torno A' }, U);
    await crearActivo(E('10'), { ...mio, descripcion: 'Torno de 2027', fechaAlta: '2027-01-05' }, U);
    const { r } = await traerCarga(E('10'), provisional([medio, { ...medio, descripcion: 'Torno CNC 2' }, MESAS]), AJUSTES_A);
    await darDeBaja(E('10'), a.id, '2026-12-31', U);
    expect(await sinFicha(r.carga.id)).toEqual([expect.stringMatching(/de 1 bien .* \(Torno A\)\./)]);
    const b = await crearActivo(E('10'), { ...mio, descripcion: 'Torno B' }, U);
    await darDeBaja(E('10'), b.id, '2026-12-31', U);
    await crearActivo(E('10'), { ...mio, descripcion: 'Torno C' }, U);
    expect(await sinFicha(r.carga.id)).toEqual([expect.stringMatching(/de 1 bien /)]);
  }, 120_000);

  it('si el de la gestoría se vende en 2027, sigue avisando del apuntado a mano, ya importada y al repetir', async () => {
    await empresaDePrueba(E('6'));
    await crearActivo(E('6'), A_MANO, U);
    await traerCarga(E('6'), Object.values(ficherosEmpresaA()), AJUSTES_A);
    await darDeBaja(E('6'), (await bienes(E('6'), 'Torno CNC'))[0].id, '2027-02-10', U);
    expect((await yaImportada(E('6')))!.texto).toMatch(/da de baja el que apuntaste tú con fecha 31\/12\/2026/);
    expect((await delResumen(E('6')))!.texto).toMatch(/da de baja el que apuntaste tú con fecha 31\/12\/2026/);
  }, 120_000);

  it('al deshacer la definitiva, el que vuelve con la versión anterior no se pierde, aunque haya dos a mano de baja', async () => {
    await empresaDePrueba(E('11'));
    const mios = [await crearActivo(E('11'), A_MANO, U), await crearActivo(E('11'), { ...A_MANO, descripcion: 'Torno repetido' }, U)];
    await traerCarga(E('11'), Object.values(ficherosEmpresaA()), AJUSTES_A);
    for (const m of mios) await darDeBaja(E('11'), m.id, '2026-12-31', U);
    const { ficheros, ajustes } = definitiva([{ ...TORNO, acumulada: 4000 }, MESAS], 1000);
    const { r } = await traerCarga(E('11'), ficheros, ajustes);
    const { acciones } = await deshacerCarga(E('11'), 2027, r.carga.id, { simular: true }, U);
    expect(acciones).toContain('Vuelven 2 bienes de inmovilizado de la carga anterior.');
    expect(acciones.filter((a) => /^Te quedas sin/.test(a))).toEqual([]);
  }, 120_000);

  it('deshacer dos veces el mismo bien: cuenta uno, no dos', async () => {
    await empresaDePrueba(E('7'));
    for (const vez of [1, 2]) {
      const mio = await crearActivo(E('7'), A_MANO, U);
      const { r } = await traerCarga(E('7'), Object.values(ficherosEmpresaA()), AJUSTES_A);
      await darDeBaja(E('7'), mio.id, '2026-12-31', U);
      const { acciones } = await deshacerCarga(E('7'), 2027, r.carga.id, vez === 2 ? { simular: true } : {}, U);
      expect(acciones.filter((a) => /^Te quedas sin/.test(a))).toEqual([expect.stringMatching(/de 1 bien que apuntaste tú .* \(Torno a mano\)\./)]);
    }
  }, 120_000);

  it('el que se da de baja a 31/12/2026 no pide la amortización de los años que llevó la gestoría', async () => {
    await empresaDePrueba(E('5'));
    const mio = await crearActivo(E('5'), { ...A_MANO, fechaAlta: '2024-01-10' }, U);
    await traerCarga(E('5'), Object.values(ficherosEmpresaA()), AJUSTES_A);
    await darDeBaja(E('5'), mio.id, '2026-12-31', U);
    expect((await mesesSinDotar(E('5'), '2027-01')).map((m) => m.periodo)).toEqual(['2027-01']);
  }, 120_000);
});

describe('el porcentaje de amortización escrito a mano', () => {
  const E = (n: number) => `bienes-pct${n}-${SUFIJO}`;
  const porcentajes = async (companyId: string) => (await bienes(companyId, 'Torno CNC')).map((t) => [t.fechaAlta, Number(t.coeficiente)]);

  it('sigue al repetir la carga si el fichero no lo trae, y el del fichero manda si lo trae', async () => {
    const torno = { ...TORNO, coeficiente: SIN_PORCENTAJE };
    await empresaDePrueba(E(1));
    await traerCarga(E(1), provisional([torno, MESAS]), AJUSTES_A);
    await actualizarActivo(E(1), (await bienes(E(1), 'Torno CNC'))[0].id, { coeficiente: 12 }, U);
    const sin = definitiva([{ ...torno, acumulada: 4000 }, MESAS], 1000);
    const { pasos } = await traerCarga(E(1), sin.ficheros, sin.ajustes);
    expect(await porcentajes(E(1))).toEqual([['2024-01-01', 12]]);
    expect(pasos.map((p) => JSON.stringify(p)).join(' ')).toMatch(/1 bien conserva el porcentaje de amortización que tenía/);
    const con = definitiva([{ ...TORNO, acumulada: 4000, coeficiente: 15 }, MESAS], 1000);
    await traerCarga(E(1), con.ficheros, con.ajustes);
    expect(await porcentajes(E(1))).toEqual([['2024-01-01', 15]]);
  }, 120_000);

  it('con dos del mismo nombre, cada uno con el suyo', async () => {
    const a = { ...TORNO, fechaAlta: '2022-01-01', coste: 5000, acumulada: 2000, coeficiente: SIN_PORCENTAJE };
    const b = { ...a, fechaAlta: '2024-01-01', acumulada: 1000 };
    await empresaDePrueba(E(2));
    await traerCarga(E(2), provisional([a, b, MESAS]), AJUSTES_A);
    const [viejo, nuevo] = await bienes(E(2), 'Torno CNC');
    await actualizarActivo(E(2), viejo.id, { coeficiente: 10 }, U);
    await actualizarActivo(E(2), nuevo.id, { coeficiente: 20 }, U);
    const { ficheros, ajustes } = definitiva([{ ...a, acumulada: 2500 }, { ...b, acumulada: 2000 }, MESAS], 1500);
    await traerCarga(E(2), ficheros, ajustes);
    expect(await porcentajes(E(2))).toEqual([['2022-01-01', 10], ['2024-01-01', 20]]);
  }, 120_000);
});

describe('lo escrito a mano, cuando no está claro o el fichero dice otra cosa', () => {
  const E = (n: number) => `bienes-dato${n}-${SUFIJO}`;
  const sinDato = { ...TORNO, coeficiente: SIN_PORCENTAJE };
  const inmovilizado = (pasos: Array<{ fase: string; hecho: string }>) => pasos.find((p) => p.fase === 'INMOVILIZADO')!.hecho;
  const ponerPorcentaje = async (companyId: string, descripcion: string, ...valores: number[]) => {
    const suyos = await prisma.activoFijo.findMany({ where: { companyId, descripcion, activo: true }, orderBy: { amortAcumuladaInicial: 'desc' } });
    for (const [i, coeficiente] of valores.entries()) await actualizarActivo(companyId, suyos[i].id, { coeficiente }, U);
  };

  it('dos iguales sin fecha en el fichero: no se cambian el porcentaje; lo deja sin poner y lo dice', async () => {
    const a = { ...sinDato, fechaAlta: '', coste: 5000, acumulada: 2000 };
    const b = { ...a, acumulada: 1000 };
    await empresaDePrueba(E(1));
    await traerCarga(E(1), provisional([a, b, MESAS]), AJUSTES_A);
    await ponerPorcentaje(E(1), 'Torno CNC', 10, 20);
    const { ficheros, ajustes } = definitiva([{ ...a, acumulada: 2500 }, { ...b, acumulada: 2000 }, MESAS], 1500);
    const { pasos } = await traerCarga(E(1), ficheros, ajustes);
    expect((await bienes(E(1), 'Torno CNC')).map((t) => Number(t.coeficiente))).toEqual([0, 0]);
    expect(inmovilizado(pasos)).toMatch(/Escribe otra vez el porcentaje de Torno CNC en Contabilidad > Inmovilizado: hay varios con ese nombre y el fichero no deja claro cuál es cada uno/);
    // Y sigue a la vista, con la carga ya importada, hasta que se pone.
    const sinPorcentaje = async () => (await comprobacionesArranque(E(1)))!.puntos.find((p) => p.clave === 'inmovilizado:sin-porcentaje');
    expect(await sinPorcentaje()).toMatchObject({ nivel: 'AVISO', texto: expect.stringMatching(/^2 bienes de la gestoría no tienen porcentaje de amortización: no se están amortizando/), detalle: ['Torno CNC (2130000000, 5.000,00 €)', 'Torno CNC (2130000000, 5.000,00 €)'] });
    await ponerPorcentaje(E(1), 'Torno CNC', 10, 20);
    expect(await sinPorcentaje()).toBeUndefined();
  }, 120_000);

  it('un 0 escrito y nada amortizado: el fichero ya dice que no se amortiza, y no lo pide', async () => {
    await empresaDePrueba(E(4));
    const sinPorcentaje = async () => (await comprobacionesArranque(E(4)))!.puntos.find((p) => p.clave === 'inmovilizado:sin-porcentaje');
    await traerCarga(E(4), provisional([{ ...TORNO, coste: 7000 }, { ...TORNO, descripcion: 'Cuadro de la entrada', cuentaAmort: '', coste: 3000, acumulada: 0, coeficiente: 0 }, MESAS]), AJUSTES_A);
    expect((await bienes(E(4), 'Cuadro de la entrada')).map((t) => [Number(t.coeficiente), t.subcuentaAmortAcum])).toEqual([[0, '']]);
    expect(await sinPorcentaje()).toBeUndefined();
  }, 120_000);

  it('un 0 escrito en el fichero manda: deja de amortizarse, y lo dice', async () => {
    await empresaDePrueba(E(2));
    await traerCarga(E(2), provisional([TORNO, MESAS]), AJUSTES_A);
    const { ficheros, ajustes } = definitiva([{ ...TORNO, acumulada: 4000, coeficiente: 0 }, MESAS], 1000);
    const { pasos } = await traerCarga(E(2), ficheros, ajustes);
    expect((await bienes(E(2), 'Torno CNC')).map((t) => [Number(t.coeficiente), t.subcuentaAmortAcum])).toEqual([[0, '2813000000']]);
    expect(inmovilizado(pasos)).toMatch(/Torno CNC deja de amortizarse: el fichero no le pone porcentaje/);
  }, 120_000);

  it('el valor residual escrito a mano también sigue, si el fichero no lo trae', async () => {
    await empresaDePrueba(E(3));
    await traerCarga(E(3), provisional([sinDato, MESAS]), AJUSTES_A);
    await actualizarActivo(E(3), (await bienes(E(3), 'Torno CNC'))[0].id, { coeficiente: 12, valorResidual: 2000 }, U);
    const { ficheros, ajustes } = definitiva([{ ...sinDato, acumulada: 4000 }, MESAS], 1000);
    await traerCarga(E(3), ficheros, ajustes);
    expect((await bienes(E(3), 'Torno CNC')).map((t) => [Number(t.coeficiente), Number(t.valorResidual)])).toEqual([[12, 2000]]);
    // Si ya no cabe (la gestoría trae 8.500 amortizados de 10.000), lo quita y lo dice.
    const otra = definitiva([{ ...sinDato, acumulada: 8500 }, MESAS], 5500);
    const { pasos } = await traerCarga(E(3), otra.ficheros, otra.ajustes);
    expect((await bienes(E(3), 'Torno CNC')).map((t) => Number(t.valorResidual))).toEqual([0]);
    expect(inmovilizado(pasos)).toMatch(/Revisa el valor residual de Torno CNC en Contabilidad > Inmovilizado: el que tenía no se ha podido conservar/);
  }, 120_000);
});

describe('la fecha de baja y el mes ya apuntado', () => {
  const E = (n: number) => `bienes-mes${n}-${SUFIJO}`;
  const nuevo = async (companyId: string) => {
    await empresaDePrueba(companyId);
    return crearActivo(companyId, { descripcion: 'Torno', subcuentaBien: '2130000000', fechaAlta: '2024-01-01', fechaInicioAmortizacion: '2027-01-01', coste: 10000, amortAcumuladaInicial: 3000, coeficiente: 10 }, U);
  };
  const apuntado = async (companyId: string) =>
    (await prisma.dotacionAmortizacion.findMany({ where: { companyId, anulada: false }, orderBy: { periodo: 'asc' } })).map((d) => [d.periodo, Number(d.importe)]);

  it('al corregirla, el mes de la baja de antes se recalcula: pide anularlo', async () => {
    const t = await nuevo(E(1));
    await darDeBaja(E(1), t.id, '2027-02-10', U);
    await calcularDotaciones(E(1), '2027-02', U);
    expect(await apuntado(E(1))).toEqual([['2027-01', 84.93], ['2027-02', 27.4]]);
    const e = await error(darDeBaja(E(1), t.id, '2027-03-20', U));
    expect([e.statusCode, e.message]).toEqual([409, expect.stringMatching(/02\/2027 .*Anula/)]);
    await anularDotacionMes(E(1), '2027-02', U);
    await darDeBaja(E(1), t.id, '2027-03-20', U);
    await calcularDotaciones(E(1), '2027-03', U);
    expect(await apuntado(E(1))).toEqual([['2027-01', 84.93], ['2027-02', 76.71], ['2027-03', 54.8]]);
  }, 120_000);

  it('en la primera baja, el mes ya apuntado entero también; con el mes completo no pide nada', async () => {
    const t = await nuevo(E(2));
    await calcularDotaciones(E(2), '2027-02', U);
    expect((await error(darDeBaja(E(2), t.id, '2027-02-10', U))).statusCode).toBe(409);
    await darDeBaja(E(2), t.id, '2027-02-28', U);
    await anularDotacionMes(E(2), '2027-02', U);
    await darDeBaja(E(2), t.id, '2027-02-10', U);
    await calcularDotaciones(E(2), '2027-02', U);
    expect(await apuntado(E(2))).toEqual([['2027-01', 84.93], ['2027-02', 27.4]]);
  }, 120_000);

  it('con un mes anterior anulado y sin recalcular, no pide anular el último, que está bien', async () => {
    await empresaDePrueba(E(4));
    // Con 9.800 de 10.000 ya amortizados, marzo llega al tope: 38,36.
    const t = await crearActivo(E(4), { descripcion: 'Torno', subcuentaBien: '2130000000', fechaAlta: '2017-01-01', fechaInicioAmortizacion: '2027-01-01', coste: 10000, amortAcumuladaInicial: 9800, coeficiente: 10 }, U);
    await calcularDotaciones(E(4), '2027-03', U);
    await anularDotacionMes(E(4), '2027-02', U);
    await darDeBaja(E(4), t.id, '2027-03-31', U);
    await calcularDotaciones(E(4), '2027-03', U);
    expect(await apuntado(E(4))).toEqual([['2027-01', 84.93], ['2027-02', 76.71], ['2027-03', 38.36]]);
  }, 120_000);

  it('con el mes bloqueado no se puede anular: la baja se admite', async () => {
    const t = await nuevo(E(3));
    await calcularDotaciones(E(3), '2027-02', U);
    const mes = { companyId: E(3), ejercicio: 2027, mes: 2 };
    await prisma.periodo.upsert({ where: { companyId_ejercicio_mes: mes }, create: { ...mes, estado: 'bloqueado' }, update: { estado: 'bloqueado' } });
    expect((await darDeBaja(E(3), t.id, '2027-02-10', U)).fechaBaja).toBe('2027-02-10');
  }, 120_000);
});
