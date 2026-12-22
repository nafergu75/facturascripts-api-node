/**
 * MC-06 sobre BD real: el Nº correlativo por ejercicio sale en el libro diario
 * (pantalla/PDF/Excel, con la referencia en su columna), en el Libro Diario
 * del Registro Mercantil y en el listado de asientos. Asientos con fechas
 * desordenadas (creados en otro orden) y en dos ejercicios.
 *
 * Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { prisma } from '../config/database';
import { informeDiario } from '../services/informesContables.service';
import { generarLibroDiario } from '../services/cuentasAnuales.service';
import { accountingEngineController } from '../controllers/accounting-engine.controller';

const C = `mc06-${Date.now()}`;

async function asiento(numeroAsiento: string, fecha: string, createdAt: string, estado = 'POSTED', origen = 'AJUSTE_MANUAL') {
  return prisma.journalEntry.create({
    data: {
      companyId: C,
      fecha: new Date(`${fecha}T00:00:00Z`),
      numeroAsiento,
      descripcion: `Asiento ${numeroAsiento}`,
      origen,
      estado,
      createdAt: new Date(createdAt),
      lineas: {
        create: [
          { accountCode: '572', accountName: 'Bancos', debe: 10, haber: 0, companyId: C },
          { accountCode: '700', accountName: 'Ventas', debe: 0, haber: 10, companyId: C },
        ],
      },
    },
  });
}

beforeAll(async () => {
  await prisma.company.create({ data: { id: C, name: 'MC06 Test SL', fsBaseUrl: 'http://localhost:8080', fsApiKeyEnc: 'k' } });
  // Creados en un orden distinto al de sus fechas.
  await asiento('FAC-ING-7', '2026-03-10', '2026-03-10T09:00:00Z');
  await asiento('AJ-0009', '2025-12-31', '2026-01-05T10:00:00Z');
  await asiento('ZZ-0001', '2026-01-15', '2026-01-15T08:00:00Z');
  await asiento('AA-0099', '2026-01-15', '2026-01-15T12:00:00Z');
  await asiento('FAC-GAST-3', '2025-02-01', '2025-02-01T09:00:00Z');
  await asiento('AJ-0002', '2025-06-30', '2025-06-30T09:00:00Z');
  // No cuentan: borrador y anulado.
  await asiento('BORR-1', '2026-01-10', '2026-01-10T09:00:00Z', 'DRAFT');
  await asiento('ANUL-1', '2026-01-12', '2026-01-12T09:00:00Z', 'REVERSED');
}, 60000);

afterAll(async () => {
  await prisma.journalEntry.deleteMany({ where: { companyId: C } });
  await prisma.company.deleteMany({ where: { id: C } });
});

describe('MC-06 Nº de asiento correlativo', () => {
  it('libro diario: Nº 1..N de cada ejercicio y la referencia en su columna', async () => {
    const d25 = await informeDiario(C, { desde: '2025-01-01', hasta: '2025-12-31', ejercicio: 2025 }, true);
    expect(d25.asientos.map((a) => [a.orden, a.numero])).toEqual([
      [1, 'FAC-GAST-3'],
      [2, 'AJ-0002'],
      [3, 'AJ-0009'],
    ]);
    const d26 = await informeDiario(C, { desde: '2026-01-01', hasta: '2026-12-31', ejercicio: 2026 }, true);
    expect(d26.asientos.map((a) => [a.orden, a.numero])).toEqual([
      [1, 'ZZ-0001'],
      [2, 'AA-0099'],
      [3, 'FAC-ING-7'],
    ]);
    const titulos = d26.tabla.columnas.map((c) => c.titulo);
    expect(titulos[1]).toBe('Nº');
    expect(titulos[2]).toMatch(/^Referencia/);
    const cabecera = d26.tabla.filas.find((f) => f.estilo === 'seccion')!;
    expect(cabecera.celdas.slice(1, 3)).toEqual(['1', 'ZZ-0001']);
  });

  it('periodo parcial: el Nº es el del ejercicio completo', async () => {
    const marzo = await informeDiario(C, { desde: '2026-03-01', hasta: '2026-03-31', ejercicio: 2026 }, false);
    expect(marzo.asientos.map((a) => [a.orden, a.numero])).toEqual([[3, 'FAC-ING-7']]);
  });

  it('Libro Diario del Registro Mercantil: el mismo Nº', async () => {
    const ld = await generarLibroDiario(C, 2026);
    expect(ld.asientos.map((a) => [a.orden, a.numero])).toEqual([
      [1, 'ZZ-0001'],
      [2, 'AA-0099'],
      [3, 'FAC-ING-7'],
    ]);
  });

  it('listado de asientos: Nº en los contabilizados y null en borradores y anulados', async () => {
    const r = await accountingEngineController.listarAsientosPagina(C, {}, { limit: 50, offset: 0, page: 1 });
    const porRef = new Map(r.items.map((a: { numeroAsiento: string; numeroOrden: number | null }) => [a.numeroAsiento, a.numeroOrden]));
    expect(Object.fromEntries(porRef)).toEqual({
      'FAC-GAST-3': 1,
      'AJ-0002': 2,
      'AJ-0009': 3,
      'ZZ-0001': 1,
      'AA-0099': 2,
      'FAC-ING-7': 3,
      'BORR-1': null,
      'ANUL-1': null,
    });
    const antiguo = await accountingEngineController.listarAsientosConTope(C, { estados: ['POSTED'] });
    expect(antiguo.asientos.find((a: { numeroAsiento: string }) => a.numeroAsiento === 'AA-0099')?.numeroOrden).toBe(2);
  });
});
