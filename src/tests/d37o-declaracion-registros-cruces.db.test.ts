/**
 * D37 (L2): elegir los registros de una complementaria mientras otra persona la marca como presentada
 * o la cancela. La declaración se leía «en preparación» y se escribía después solo por su id: se
 * borraba lo guardado al presentarla (casillas, fichero y registros). Ahora la que llega tarde recibe
 * un 409 y la declaración queda como estaba.
 *
 * Necesita MySQL. Datos inventados.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, jest } from '@jest/globals';
import { prisma } from '../config/database';
import { cancelarRectificacion, guardarRegistros, registrarPresentacion } from '../services/declaracionesAeat/declaraciones.service';
import { empresaConAdmin, limpiarEmpresas, type EmpresaConAdmin } from './d37h-ayuda';
import { Y } from './b9-2-02-r3-ayuda';

let s: EmpresaConAdmin;
const DEL = ['347', Y, '0A'] as const;
const instantanea = { fila: { casillas: { a: 1 }, datos: {} }, casillas: { a: 1 }, resultado: null, importes: {}, registros: [{ clave: 'k1' }], fichero: { nombre: '347.txt', contenido: 'inventado' } } as never;

/** La última declaración, solo sus datos (el cliente le añade una función de consola que no se puede comparar). */
const ultima = async () => Object.fromEntries(Object.entries(await prisma.declaracionAeat.findFirstOrThrow({ where: { companyId: s.E, codigo: '347', ejercicio: Y }, orderBy: { secuencia: 'desc' } })));
const preparar = async () => expect((await s.c.post(`/companies/${s.E}/tax-models/347/declaraciones/rectificacion`, { ejercicio: Y, tipo: 'C' })).status).toBe(201);
const guardar = (registros: string[]) => guardarRegistros(s.E, ...DEL, registros, ['k1', 'k2']);
const codigoDe = (p: Promise<unknown>) =>
  p.then(
    () => 200,
    (e: { statusCode?: number }) => e.statusCode,
  );

/** `otra` ocurre con la declaración ya leída en preparación y antes de escribirla. */
function trasLeerla(otra: () => Promise<unknown>): void {
  const leer = prisma.declaracionAeat.findFirst.bind(prisma.declaracionAeat) as (a: unknown) => Promise<unknown>;
  jest.spyOn(prisma.declaracionAeat, 'findFirst').mockImplementationOnce((async (a: unknown) => {
    const fila = await leer(a);
    await otra();
    return fila;
  }) as never);
}

describe('D37: elegir los registros no pisa una declaración que ya no está en preparación', () => {
  beforeAll(async () => {
    s = await empresaConAdmin('d37o-reg');
    await registrarPresentacion(s.E, s.admin, ...DEL, { numero: '3472025000001', fecha: `${Y + 1}-02-15` }, instantanea);
  }, 120_000);
  afterEach(() => {
    jest.restoreAllMocks();
  });
  afterAll(async () => {
    if (s) await prisma.declaracionAeat.deleteMany({ where: { companyId: s.E } });
    await limpiarEmpresas();
  }, 120_000);

  it('si se cancela entretanto: 409 y sigue anulada, sin los registros', async () => {
    await preparar();
    let antes: unknown;
    trasLeerla(async () => {
      await cancelarRectificacion(s.E, s.admin, ...DEL);
      antes = await ultima();
    });
    const codigo = await codigoDe(guardar(['k1']));
    expect(await ultima()).toEqual(antes);
    expect(antes).toMatchObject({ estado: 'anulada' });
    expect(codigo).toBe(409);
  }, 60_000);

  it('en preparación se guardan como siempre', async () => {
    await preparar();
    const r = await guardar(['k1', 'k1']);
    expect(r).toMatchObject({ tipo: 'C', estado: 'preparada', registros: ['k1'], datos: { vistos: ['k1', 'k2'] } });
    expect(await ultima()).toMatchObject({ id: r.id, estado: 'preparada', registros: ['k1'] });
  }, 60_000);

  it('si se presenta entretanto: 409 y conserva lo que se presentó', async () => {
    let antes: unknown;
    trasLeerla(async () => {
      await registrarPresentacion(s.E, s.admin, ...DEL, { numero: '3472025000002', fecha: `${Y + 1}-02-16` }, instantanea);
      antes = await ultima();
    });
    const codigo = await codigoDe(guardar(['k2']));
    expect(await ultima()).toEqual(antes);
    expect(antes).toMatchObject({ estado: 'presentada', datos: { fichero: { nombre: '347.txt' } } });
    expect(codigo).toBe(409);
  }, 60_000);
});
