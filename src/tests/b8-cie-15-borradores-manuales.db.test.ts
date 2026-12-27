/**
 * B8-CIE-15 (B7-E1-O2): el bloqueo del cierre por asientos en borrador mandaba a «anula la
 * factura o la amortización de la que sale» aunque el borrador fuera un asiento manual, que
 * se anula desde el propio asiento. El texto dice ahora las dos cosas. Necesita MySQL.
 */
import { describe, it, expect, afterAll } from '@jest/globals';
import { prisma } from '../config/database';
import { previsualizarCierre } from '../services/cierreEjercicio.service';
import { borrarEmpresas } from './b7-c1-limpieza';

const E = `b8cie15-${Date.now()}`;

describe('B8-CIE-15: texto del bloqueo por borradores', () => {
  afterAll(async () => borrarEmpresas([E]));

  it('dice cómo anular un asiento manual y cómo el que sale de una factura o una amortización', async () => {
    await prisma.company.create({ data: { id: E, name: 'B8 CIE15 SL', fsBaseUrl: '', fsApiKeyEnc: '', isActive: true } });
    await prisma.companyCierreConfig.create({ data: { companyId: E, exigirCuadreBancos: false, toleranciaCuadre: 0.01 } });
    await prisma.fiscalYear.create({ data: { companyId: E, label: '2024', fechaInicio: '2024-01-01', fechaFin: '2024-12-31', estado: 'OPEN' } });
    const linea = (accountCode: string, debe: number, haber: number) => ({ companyId: E, accountCode, accountName: accountCode, debe, haber });
    await prisma.journalEntry.create({
      data: { companyId: E, fecha: new Date('2024-02-01T00:00:00Z'), numeroAsiento: `C15-${E}-1`, descripcion: 'Capital', origen: 'AJUSTE_MANUAL', estado: 'POSTED', lineas: { create: [linea('572', 1000, 0), linea('100', 0, 1000)] } },
    });
    await prisma.journalEntry.create({
      data: { companyId: E, fecha: new Date('2024-12-15T00:00:00Z'), numeroAsiento: `AJUSTE-${E}`, descripcion: 'Ajuste a mano', origen: 'AJUSTE_MANUAL', estado: 'DRAFT', lineas: { create: [linea('628', 300, 0), linea('410', 0, 300)] } },
    });

    const vista = await previsualizarCierre(E, 2024);
    expect(vista.puedeCerrar).toBe(false);
    const motivo = vista.motivosBloqueo.find((m) => m.includes('asiento(s) en borrador'));
    expect(motivo).toContain(`AJUSTE-${E}`);
    expect(motivo).toContain('Apruébalos en el Motor contable antes de cerrar; si alguno no debe contar, anúlalo: el asiento manual, desde el propio asiento; el que sale de una factura o de una amortización, anulando esa factura o amortización.');
    expect(motivo).not.toContain('anula la factura o la amortización de la que sale');
  });
});
