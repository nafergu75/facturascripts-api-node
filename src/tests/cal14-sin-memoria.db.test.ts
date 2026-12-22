/**
 * CAL-14: sin almacenes en memoria ni andamiaje de tests (dbOk / tablaLista)
 * en el codigo de produccion. Auditoria, periodos, vencimientos y modelos de
 * impuestos van siempre contra la BD: sin ella fallan, no guardan en una lista
 * que se pierde con cada instancia. cobros.service.ts se retiro (el estado de
 * cobro lo lleva cobrosPagos.service).
 *
 * Necesita MySQL (tablas AuditLog, Periodo y Vencimiento).
 */
import { describe, it, expect, afterAll } from '@jest/globals';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { prisma } from '../config/database';
import { registrarAuditoria } from '../services/auditoria.service';
import { cambiarEstadoPeriodo, estadoPeriodoEnFecha, listarPeriodos } from '../services/periodos.service';
import { crearVencimientos, listarVencimientos, marcarComoLiquidado } from '../services/vencimientos.service';

const SERVICIOS = join(__dirname, '..', 'services');
const FICHEROS = ['auditoria.service.ts', 'periodos.service.ts', 'impuestosModulo.service.ts', 'vencimientos.service.ts'];
const E = `cal14-${Date.now()}`;

afterAll(async () => {
  await prisma.auditLog.deleteMany({ where: { companyId: E } });
  await prisma.periodo.deleteMany({ where: { companyId: E } });
  await prisma.vencimiento.deleteMany({ where: { companyId: E } });
  await prisma.$disconnect();
});

describe('CAL-14: sin andamiaje de tests en produccion', () => {
  it.each(FICHEROS)('%s no tiene dbOk, tablaLista ni almacen en memoria', (fichero) => {
    const codigo = readFileSync(join(SERVICIOS, fichero), 'utf8');
    expect(codigo).not.toMatch(/\bdbOk\b/);
    expect(codigo).not.toMatch(/\btablaLista\b/);
    expect(codigo).not.toMatch(/\bconst\s+memoria\b/);
    expect(codigo).not.toMatch(/memoria\.(get|set|push|filter|find|values)\(/);
  });

  it('cobros.service.ts ya no existe', () => {
    expect(existsSync(join(SERVICIOS, 'cobros.service.ts'))).toBe(false);
  });
});

describe('CAL-14: contra la BD', () => {
  it('la auditoria se guarda en la tabla AuditLog', async () => {
    await registrarAuditoria({ userId: 'u-cal14', companyId: E, action: 'CAL14_PRUEBA', resourceType: 'PRUEBA', resourceId: 'r1' });
    const fila = await prisma.auditLog.findFirst({ where: { companyId: E, action: 'CAL14_PRUEBA' } });
    expect(fila).toMatchObject({ userId: 'u-cal14', resourceType: 'PRUEBA', resourceId: 'r1' });
  });

  it('los periodos se crean y se cambian en la tabla Periodo', async () => {
    const periodos = await listarPeriodos(E, 2026);
    expect(periodos).toHaveLength(12);
    expect(await prisma.periodo.count({ where: { companyId: E, ejercicio: 2026 } })).toBe(12);

    await cambiarEstadoPeriodo(E, 2026, 3, 'bloqueado');
    const marzo = await prisma.periodo.findUnique({ where: { companyId_ejercicio_mes: { companyId: E, ejercicio: 2026, mes: 3 } } });
    expect(marzo?.estado).toBe('bloqueado');
    expect(await estadoPeriodoEnFecha(E, '2026-03-15')).toBe('bloqueado');
    expect(await estadoPeriodoEnFecha(E, '2026-04-15')).toBe('abierto');
  });

  it('sin la tabla de periodos no se inventa un mes abierto: falla', async () => {
    // Antes, un cliente sin `periodo` (BD simulada o caida) caia en la lista en memoria y respondia 'abierto'.
    const sinPeriodo = {} as unknown as Parameters<typeof estadoPeriodoEnFecha>[2];
    await expect(estadoPeriodoEnFecha(E, '2026-05-10', sinPeriodo)).rejects.toThrow();
  });

  it('los vencimientos se guardan en la tabla Vencimiento', async () => {
    const [v] = await crearVencimientos(E, 'fac-cal14', 'cobro', [{ fecha: '2026-07-01', importe: 121, formaPago: 'TRANSFERENCIA' }]);
    expect(await prisma.vencimiento.count({ where: { companyId: E } })).toBe(1);
    await marcarComoLiquidado(E, v.id, '2026-07-02');
    const lista = await listarVencimientos(E, { estado: 'liquidado' });
    expect(lista.map((x) => x.id)).toEqual([v.id]);
  });
});
