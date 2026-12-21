/**
 * ARI-V1 (BD real): al deshacer el cierre, los libros ya generados (GENERATED o
 * PACKAGE_READY) pasan a OBSOLETO. Tras volver a cerrar no se pueden empaquetar
 * sin regenerarlos, ni aunque se pidan por id, y con el ejercicio abierto no se
 * prepara ningun expediente.
 */
import { describe, it, expect, beforeAll } from '@jest/globals';
import { prisma } from '../config/database';
import { deshacerCierreEjercicio } from '../services/cierreEjercicio.service';
import { legalizationService } from '../services/legalizationService';

const SUFIJO = Date.now();
const EMPRESA = `libros-obsoletos-${SUFIJO}`;
let fyId = '';
const libro: Record<string, string> = {};

async function asiento(fecha: string, descripcion: string) {
  await prisma.journalEntry.create({
    data: { companyId: EMPRESA, fecha: new Date(`${fecha}T00:00:00Z`), numeroAsiento: `LO-${SUFIJO}-${descripcion}`, descripcion, origen: 'AJUSTE_MANUAL', estado: 'POSTED' },
  });
}

beforeAll(async () => {
  await prisma.company.create({ data: { id: EMPRESA, name: 'Libros Obsoletos SL', fsBaseUrl: 'http://localhost:8080', fsApiKeyEnc: 'k' } });
  await prisma.companyCierreConfig.create({ data: { companyId: EMPRESA, exigirCuadreBancos: false, toleranciaCuadre: 0.01 } });
  const fy = await prisma.fiscalYear.create({
    data: { companyId: EMPRESA, label: '2024', fechaInicio: '2024-01-01', fechaFin: '2024-12-31', estado: 'CLOSED', closingDate: '2024-12-31' },
  });
  fyId = fy.id;
  await asiento('2024-12-31', 'Regularizacion ejercicio 2024');
  await asiento('2024-12-31', 'Cierre ejercicio 2024');
  await asiento('2025-01-01', 'Apertura ejercicio 2025');
  const crear = async (type: string, status: string, filePath: string) =>
    (await prisma.legalBook.create({ data: { companyId: EMPRESA, fiscalYearId: fyId, type, filePath, hash: filePath ? 'h' : '', status } })).id;
  libro.diario = await crear('DIARIO', 'GENERATED', 'storage/x/libro-DIARIO.pdf');
  libro.inventarios = await crear('INVENTARIOS_CUENTAS_ANUALES', 'PACKAGE_READY', 'storage/x/libro-INV.pdf');
  libro.actas = await crear('ACTAS', 'SIN_DATOS', '');
});

describe('ARI-V1 libros tras deshacer el cierre', () => {
  it('deshacer el cierre marca OBSOLETO los libros generados', async () => {
    await deshacerCierreEjercicio(EMPRESA, 2024);
    const libros = await prisma.legalBook.findMany({ where: { fiscalYearId: fyId }, orderBy: { type: 'asc' } });
    expect(libros.map((l) => [l.type, l.status])).toEqual([
      ['DIARIO', 'OBSOLETO'],
      ['INVENTARIOS_CUENTAS_ANUALES', 'OBSOLETO'],
    ]);
  });

  it('con el ejercicio abierto no se prepara el expediente', async () => {
    await expect(legalizationService.crearPaquete(fyId)).rejects.toMatchObject({ statusCode: 400 });
  });

  it('tras volver a cerrar, los libros obsoletos no se empaquetan (ni pidiendolos por id)', async () => {
    await prisma.fiscalYear.update({ where: { id: fyId }, data: { estado: 'CLOSED', closingDate: '2024-12-31' } });
    await expect(legalizationService.crearPaquete(fyId)).rejects.toMatchObject({ statusCode: 400 });
    await expect(legalizationService.crearPaquete(fyId, [libro.diario, libro.inventarios])).rejects.toMatchObject({ statusCode: 400 });
    expect(await prisma.legalizationPackage.count({ where: { fiscalYearId: fyId } })).toBe(0);
  });
});
