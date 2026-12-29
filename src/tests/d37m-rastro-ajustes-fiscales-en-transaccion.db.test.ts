/**
 * D37 (ajustes fiscales): guardar los ajustes de Configuración > Impuestos encadena varias
 * escrituras (el régimen de antes, los ajustes, los modelos del calendario y la fecha de efecto).
 * Todas van con su rastro UPDATE_AJUSTES_FISCALES en UNA transacción: si el rastro no se puede
 * grabar no cambia nada y el error llega a quien lo pidió; si va bien, queda UNA fila como siempre.
 * Guardar lo mismo que ya había no deja rastro.
 *
 * App REAL con sesión y permisos. Necesita MySQL. Datos inventados. Los casos van en orden.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, jest } from '@jest/globals';
import { prisma } from '../config/database';
import { guardarAjustesFiscales } from '../services/ajustesFiscales.service';
import { anioEspana } from '../utils/fechas';
import { empresaConAdmin, filas, limpiarEmpresas, rastroCaido, type EmpresaConAdmin } from './d37h-ayuda';

const A = anioEspana();
const ACCION = 'UPDATE_AJUSTES_FISCALES';
const MENSUAL = { periodicidadIva: 'MENSUAL', redeme: false, sii: true, granEmpresa: false };
const TRIMESTRAL = { periodicidadIva: 'TRIMESTRAL', redeme: false, sii: false, granEmpresa: false };
const DESDE_ENERO = { aplicarDesde: `${A}-01-01` };

let s: EmpresaConAdmin;
let nueva: EmpresaConAdmin;
const todas: string[] = [];

const guardar = (e: EmpresaConAdmin, cuerpo: object) => e.c.put(`/companies/${e.E}/ajustes-fiscales`, cuerpo);
const ajustes = (e: EmpresaConAdmin) => prisma.ajustesFiscales.findUnique({ where: { companyId: e.E } });
const vigencias = (e: EmpresaConAdmin) => prisma.ajustesFiscalesVigencia.findMany({ where: { companyId: e.E }, orderBy: { desde: 'asc' } });
const periodos303 = async (e: EmpresaConAdmin) =>
  (await prisma.modeloImpuesto.findMany({ where: { companyId: e.E, codigo: '303', ejercicio: A }, select: { periodo: true } })).map((f) => f.periodo).sort();

/** Todo lo que un guardado deshecho no puede mover. */
const foto = async (e: EmpresaConAdmin) =>
  JSON.stringify([
    await ajustes(e),
    await vigencias(e),
    await prisma.modeloImpuesto.findMany({ where: { companyId: e.E }, orderBy: { id: 'asc' } }),
    await prisma.auditLog.count({ where: { companyId: e.E } }),
  ]);

async function seDeshace(e: EmpresaConAdmin, cuerpo: object) {
  const antes = await foto(e);
  rastroCaido(ACCION);
  const r = await guardar(e, cuerpo);
  jest.restoreAllMocks();
  expect(r.status).toBe(500);
  expect(await foto(e)).toBe(antes);
}

describe('D37: los ajustes fiscales, el calendario y el rastro van en una sola transacción', () => {
  beforeAll(async () => {
    s = await empresaConAdmin('d37m-aju');
    nueva = await empresaConAdmin('d37m-ajn');
    todas.push(s.E, nueva.E);
    // Con los modelos del año ya creados (trimestrales): el cambio de régimen los quita y crea los mensuales.
    expect((await guardar(s, { inicioEnApp: `${A}-01-01` })).status).toBe(200);
    expect((await s.c.get(`/companies/${s.E}/impuestos/modelos?ejercicio=${A}`)).status).toBe(200);
    expect(await periodos303(s)).toEqual(['1T', '2T', '3T', '4T']);
  }, 120_000);
  afterEach(() => {
    jest.restoreAllMocks();
  });
  afterAll(async () => {
    await prisma.ajustesFiscalesVigencia.deleteMany({ where: { companyId: { in: todas } } });
    await prisma.ajustesFiscales.deleteMany({ where: { companyId: { in: todas } } });
    await prisma.modeloImpuesto.deleteMany({ where: { companyId: { in: todas } } });
    await limpiarEmpresas();
  }, 120_000);

  it('el primer guardado (aquí, el inicio en la app) deja su fila', async () => {
    const rastro = await filas(s.E, ACCION);
    expect(rastro).toHaveLength(1);
    expect(rastro[0].meta).toMatchObject(TRIMESTRAL);
  });

  it('sin rastro no cambian los ajustes, ni el calendario, ni las fechas de efecto', () => seDeshace(s, { ...MENSUAL, ...DESDE_ENERO }));

  it('con rastro queda una fila con los ajustes y los cambios del calendario, y todo hecho', async () => {
    const r = await guardar(s, { ...MENSUAL, ...DESDE_ENERO });
    expect(r.status).toBe(200);
    expect(await ajustes(s)).toMatchObject({ ...MENSUAL, updatedBy: s.admin, inicioEnApp: `${A}-01-01` });
    expect(await periodos303(s)).toEqual(['01', '02', '03', '04', '05', '06', '07', '08', '09', '10', '11', '12']);
    expect((await vigencias(s)).find((v) => v.desde === `${A}-01-01`)).toMatchObject({ ...MENSUAL, creadoPor: s.admin });

    const rastro = await filas(s.E, ACCION);
    expect(rastro).toHaveLength(2);
    expect(rastro[1]).toMatchObject({ userId: s.admin, resourceType: 'AJUSTES_FISCALES', resourceId: s.E });
    const cambios = r.body.data.cambiosCalendario as Array<{ ejercicio: number; borradas: number; creadas: number }>;
    expect(cambios.find((c) => c.ejercicio === A)).toMatchObject({ borradas: 6, creadas: 12 }); // 303 1T..4T, 390 y 347
    expect(rastro[1].meta).toEqual({ ...MENSUAL, cambiosCalendario: cambios });
  });

  it('guardar lo mismo que ya hay responde 200 y no deja otra fila', async () => {
    expect((await guardar(s, MENSUAL)).status).toBe(200);
    expect(await filas(s.E, ACCION)).toHaveLength(2);
  });

  it('unos ajustes que no valen: 400, sin cambios y sin rastro', async () => {
    const antes = await foto(s);
    expect((await guardar(s, { periodicidadIva: 'TRIMESTRAL' })).status).toBe(400);
    expect((await guardar(s, { redeme: 'quizá' })).status).toBe(400);
    expect(await foto(s)).toBe(antes);
  });

  it('cambiar solo el inicio en la app: sin rastro no cambia; con rastro, una fila; repetirlo, ninguna más', async () => {
    const cuerpo = { inicioEnApp: `${A}-04-01` };
    await seDeshace(s, cuerpo);
    expect((await guardar(s, cuerpo)).status).toBe(200);
    expect((await guardar(s, cuerpo)).status).toBe(200);
    expect((await ajustes(s))!.inicioEnApp).toBe(`${A}-04-01`);
    expect(await filas(s.E, ACCION)).toHaveLength(3);
  });

  it('con los mismos ajustes, si se mueve el calendario también queda dicho', async () => {
    // Un 303 trimestral que se quedó de antes: aplicarlos desde enero lo cambia por los meses.
    await prisma.modeloImpuesto.deleteMany({ where: { companyId: s.E, codigo: '303', ejercicio: A } });
    await prisma.modeloImpuesto.create({ data: { companyId: s.E, codigo: '303', ejercicio: A, periodo: '1T', estado: 'vigente' } });
    await seDeshace(s, { ...MENSUAL, ...DESDE_ENERO });
    expect((await guardar(s, { ...MENSUAL, ...DESDE_ENERO })).status).toBe(200);
    expect(await periodos303(s)).toHaveLength(12);
    expect(await filas(s.E, ACCION)).toHaveLength(4);
  });

  it('unos ajustes de antes de existir las fechas de efecto: sin rastro no se apunta el régimen anterior', async () => {
    await prisma.ajustesFiscalesVigencia.deleteMany({ where: { companyId: s.E } });
    await seDeshace(s, { ...TRIMESTRAL, ...DESDE_ENERO });
    expect(await vigencias(s)).toEqual([]);
  });

  it('el mismo primer guardado tres veces a la vez: tres 200 y una sola fila', async () => {
    const r = await Promise.all([guardar(nueva, MENSUAL), guardar(nueva, MENSUAL), guardar(nueva, MENSUAL)]);
    expect(r.map((x) => x.status)).toEqual([200, 200, 200]);
    expect(await ajustes(nueva)).toMatchObject(MENSUAL);
    expect(await vigencias(nueva)).toHaveLength(1);
    expect(await filas(nueva.E, ACCION)).toHaveLength(1);
  });

  it('dos cambios distintos a la vez: valen los dos y cada uno con su fila', async () => {
    const r = await Promise.all([guardar(nueva, { granEmpresa: true }), guardar(nueva, { inicioEnApp: `${A}-01-01` })]);
    expect(r.map((x) => x.status)).toEqual([200, 200]);
    expect(await ajustes(nueva)).toMatchObject({ ...MENSUAL, granEmpresa: true, inicioEnApp: `${A}-01-01` });
    expect(await filas(nueva.E, ACCION)).toHaveLength(3);
  });

  it('sin usuario que lo pida (procesos internos) se guarda igual y no se deja rastro', async () => {
    const antes = await prisma.auditLog.count({ where: { companyId: nueva.E } });
    await guardarAjustesFiscales(nueva.E, 'proceso', { granEmpresa: false });
    expect(await ajustes(nueva)).toMatchObject({ granEmpresa: false, updatedBy: 'proceso' });
    expect(await prisma.auditLog.count({ where: { companyId: nueva.E } })).toBe(antes);
  });
});
