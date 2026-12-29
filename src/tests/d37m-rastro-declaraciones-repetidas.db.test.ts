/**
 * D37 (hallazgo L1): cancelar una rectificación o quitar un presentado varias veces a la vez.
 * Solo la petición que cambia algo deja rastro; las que llegan cuando ya está hecho, no.
 *
 * App REAL con sesión y permisos. Necesita MySQL. Datos inventados. Los casos van en orden.
 */
import { describe, it, expect, beforeAll, afterAll, jest } from '@jest/globals';
import { prisma } from '../config/database';
import * as auditoria from '../services/auditoria.service';
import { anularUltimaPresentacion, registrarPresentacion } from '../services/declaracionesAeat/declaraciones.service';
import { empresaConAdmin, filas, limpiarEmpresas, type EmpresaConAdmin } from './d37h-ayuda';
import { Y } from './b9-2-02-r3-ayuda';

let s: EmpresaConAdmin;
const DE_111 = { ejercicio: Y, periodo: '1T' };
const VECES = [1, 2, 3, 4, 5];

const declaraciones = (estado: string) => prisma.declaracionAeat.count({ where: { companyId: s.E, codigo: '111', ejercicio: Y, periodo: '1T', estado } });
const fila = (codigo = '111') => prisma.modeloImpuesto.findFirstOrThrow({ where: { companyId: s.E, codigo, ejercicio: Y, periodo: '1T' } });
const presentar = (numero: string) => s.c.post(`/companies/${s.E}/tax-models/111/presentado`, { ...DE_111, justificante: { numero, fecha: `${Y}-04-15` } });
const preparar = () => s.c.post(`/companies/${s.E}/tax-models/111/declaraciones/rectificacion`, { ...DE_111, tipo: 'C' });
const cancelar = () => s.c.delete(`/companies/${s.E}/tax-models/111/declaraciones/rectificacion?ejercicio=${Y}&periodo=1T`);
const noPresentado = (id: string) => s.c.post(`/companies/${s.E}/impuestos/modelos/${id}/no-presentado`);

describe('D37: las declaraciones, pedidas varias veces a la vez, dejan un solo rastro por cambio', () => {
  beforeAll(async () => {
    s = await empresaConAdmin('d37m-dec');
    expect((await presentar('1112025000001')).status).toBe(200);
  }, 120_000);
  afterAll(async () => {
    if (s) await prisma.declaracionAeat.deleteMany({ where: { companyId: s.E } });
    await limpiarEmpresas();
  }, 120_000);

  it('cancelar una rectificación cinco veces a la vez: una la cancela y las demás reciben el 400 de siempre', async () => {
    expect((await preparar()).status).toBe(201);
    const r = await Promise.all(VECES.map(cancelar));
    expect(r.map((x) => x.status).sort()).toEqual([200, 400, 400, 400, 400]);
    expect(await declaraciones('anulada')).toBe(1);
    expect(await filas(s.E, 'CANCELAR_RECTIFICACION_111')).toHaveLength(1);
    expect((await fila()).estado).toBe('presentado');
  });

  it('quitar un presentado cinco veces a la vez: responde bien a todas y queda una sola fila', async () => {
    const { id } = await fila();
    const r = await Promise.all(VECES.map(() => noPresentado(id)));
    expect(r.map((x) => x.status)).toEqual([200, 200, 200, 200, 200]);
    expect(await declaraciones('anulada')).toBe(2);
    expect(await declaraciones('presentada')).toBe(0);
    expect((await fila()).estado).toBe('vigente');
    expect(await filas(s.E, 'NO_PRESENTADO_111')).toHaveLength(1);
  });

  it('con una complementaria también presentada: tantas filas como presentaciones anuladas', async () => {
    expect((await presentar('1112025000002')).status).toBe(200);
    expect((await preparar()).status).toBe(201);
    // La instantánea es de mentira: la pantalla no deja presentar una complementaria que no sale a ingresar.
    const instantanea = { fila: { casillas: {}, datos: {} }, casillas: {}, resultado: 0, importes: {}, registros: null };
    await registrarPresentacion(s.E, s.admin, '111', Y, '1T', { numero: '1112025000003', fecha: `${Y}-04-16` }, instantanea as never);
    expect(await declaraciones('presentada')).toBe(2);
    const anuladasAntes = await declaraciones('anulada');
    const { id } = await fila();
    const r = await Promise.all(VECES.map(() => noPresentado(id)));
    expect(r.map((x) => x.status)).toEqual([200, 200, 200, 200, 200]);
    const anuladas = (await declaraciones('anulada')) - anuladasAntes;
    expect(anuladas).toBeGreaterThanOrEqual(1);
    expect(await filas(s.E, 'NO_PRESENTADO_111')).toHaveLength(1 + anuladas);
    expect((await fila()).estado).toBe((await declaraciones('presentada')) ? 'presentado' : 'vigente');
  });

  it('presentado de antes de existir el historial: quitarlo deja una fila y repetirlo ninguna más', async () => {
    await prisma.modeloImpuesto.create({ data: { companyId: s.E, codigo: '115', ejercicio: Y, periodo: '1T', estado: 'presentado' } });
    for (const _ of [1, 2]) await anularUltimaPresentacion(s.E, s.admin, '115', Y, '1T');
    expect((await fila('115')).estado).toBe('vigente');
    expect(await filas(s.E, 'NO_PRESENTADO_115')).toHaveLength(1);
  });

  // R4: la que presenta lee la complementaria aún «preparada», porque la cancelación no ha confirmado.
  it('presentar una complementaria que otra persona está cancelando: queda cancelada y la presentación recibe un 409', async () => {
    const DE = [s.E, s.admin, '111', Y, '2T'] as const;
    const instantanea = { fila: { casillas: {}, datos: {} }, casillas: {}, resultado: 0, importes: {}, registros: null } as never;
    const del2T = async () => (await prisma.declaracionAeat.findMany({ where: { companyId: s.E, codigo: '111', ejercicio: Y, periodo: '2T' }, orderBy: { secuencia: 'asc' } })).map((d) => [d.secuencia, d.tipo, d.estado]);
    await registrarPresentacion(...DE, { numero: '1112025000011', fecha: `${Y}-07-15` }, instantanea);
    expect((await s.c.post(`/companies/${s.E}/tax-models/111/declaraciones/rectificacion`, { ejercicio: Y, periodo: '2T', tipo: 'C' })).status).toBe(201);
    const presentadas = (await filas(s.E, 'MARCAR_111_PRESENTADO')).length;
    const canceladas = (await filas(s.E, 'CANCELAR_RECTIFICACION_111')).length;

    const grabar = auditoria.registrarAuditoriaEnTransaccion;
    let avisar = () => {};
    const dentro = new Promise<void>((r) => (avisar = r));
    const espia = jest.spyOn(auditoria, 'registrarAuditoriaEnTransaccion').mockImplementation(async (tx, linea) => {
      if (linea.action === 'CANCELAR_RECTIFICACION_111') {
        avisar();
        await new Promise((r) => setTimeout(r, 1_500));
      }
      await grabar(tx, linea);
    });
    try {
      const [cancelada, presentada] = await Promise.all([
        s.c.delete(`/companies/${s.E}/tax-models/111/declaraciones/rectificacion?ejercicio=${Y}&periodo=2T`).then((r) => r.status),
        dentro.then(() => registrarPresentacion(...DE, { numero: '1112025000012', fecha: `${Y}-07-16` }, instantanea)).then(
          () => 200,
          (e: { statusCode?: number }) => e.statusCode,
        ),
      ]);
      expect(cancelada).toBe(200);
      expect(await del2T()).toEqual([[1, 'N', 'presentada'], [2, 'C', 'anulada']]);
      expect(presentada).toBe(409);
    } finally {
      espia.mockRestore();
    }
    expect(await filas(s.E, 'CANCELAR_RECTIFICACION_111')).toHaveLength(canceladas + 1);
    expect(await filas(s.E, 'MARCAR_111_PRESENTADO')).toHaveLength(presentadas);
    const { estado } = await prisma.modeloImpuesto.findFirstOrThrow({ where: { companyId: s.E, codigo: '111', ejercicio: Y, periodo: '2T' } });
    expect(estado).toBe('presentado');
  }, 60_000);
});
