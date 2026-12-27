/**
 * B9-5-07-R1: para anotar el «antes» en el rastro, PUT /series/:id llamaba a listarSeries, que
 * no solo lee: siembra las series que falten (escribe), lee ajustes y configuración legal y trae
 * todas las series. Un cambio de serie no puede escribir series que nadie pidió, y el rastro no
 * puede romper el cambio: el «antes» se lee de la fila, y si esa lectura falla el cambio sigue.
 * App REAL (token con su sesión, empresa de la ruta y authorize). Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, jest } from '@jest/globals';
import { prisma } from '../config/database';
import * as seriesService from '../services/series.service';
import { BD_DE_PRUEBAS, empresaDePrueba, type EmpresaDePrueba } from './b9-ayuda-ventas';

const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

let e: EmpresaDePrueba;
let serieId = '';

const ultimoRastro = async () =>
  (await prisma.auditLog.findMany({ where: { companyId: e.id, resourceType: 'SERIE', resourceId: serieId, action: 'EDITAR_SERIE' }, orderBy: { timestamp: 'asc' } })).pop();

describeBd('B9-5-07-R1: el «antes» del rastro de series se lee de la fila, sin sembrar ni poder romper el cambio', () => {
  beforeAll(async () => {
    e = await empresaDePrueba('b9-5-07-r1');
    // Empresa sin sembrar, con una sola serie puesta a mano.
    await prisma.invoiceSeries.deleteMany({ where: { companyId: e.id } });
    serieId = (
      await prisma.invoiceSeries.create({
        data: { companyId: e.id, codigo: 'Q', descripcion: 'Serie Q', tipoDocumento: 'PRESUPUESTO', ultimoNumero: 41 },
        select: { id: true },
      })
    ).id;
  }, 120_000);

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    await e.limpiar();
  }, 120_000);

  it('cambiar una serie no crea las series que falten (el PUT no siembra)', async () => {
    const r = await e.pide('put', `/series/${serieId}`, { descripcion: 'Presupuestos Q' });
    expect(r.status).toBe(200);

    const series = await prisma.invoiceSeries.findMany({ where: { companyId: e.id }, select: { codigo: true } });
    expect(series.map((s) => s.codigo)).toEqual(['Q']);
    // El rastro sigue llevando el antes y el después, y solo de lo que cambió.
    expect((await ultimoRastro())?.meta).toEqual({
      codigo: 'Q',
      tipoDocumento: 'PRESUPUESTO',
      cambios: { descripcion: { antes: 'Serie Q', despues: 'Presupuestos Q' } },
    });
  }, 60_000);

  it('si la lista de series (con su siembra) falla, el cambio se hace igual y queda su rastro', async () => {
    jest.spyOn(seriesService, 'listarSeries').mockRejectedValue(new Error('la siembra ha fallado'));
    const r = await e.pide('put', `/series/${serieId}`, { numeroInicial: 90 });
    expect(r.status).toBe(200);
    expect((await prisma.invoiceSeries.findUniqueOrThrow({ where: { id: serieId } })).ultimoNumero).toBe(89);
    expect((await ultimoRastro())?.meta).toMatchObject({ cambios: { numeroSiguiente: { antes: 42, despues: 90 } } });
  }, 60_000);
});
