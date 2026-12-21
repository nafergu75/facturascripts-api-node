/**
 * Revision de ARI-04 + ARI-V1 (BD real): solo se presenta un expediente cuyo
 * ZIP sigue correspondiendo a los libros actuales. Si se deshizo el cierre o se
 * regeneraron los libros despues de prepararlo, anotar la presentacion responde
 * 409 y el expediente sigue CREATED (si no, los libros quedarian sin poder
 * regenerarse nunca). Y un POST con ids no devuelve a PACKAGE_READY libros ya
 * presentados o legalizados.
 */
import { describe, it, expect, beforeAll } from '@jest/globals';
import { prisma } from '../config/database';
import { deshacerCierreEjercicio } from '../services/cierreEjercicio.service';
import { legalizationService } from '../services/legalizationService';

const SUFIJO = Date.now();

async function empresaConEjercicio(nombre: string, estadoLibros: string) {
  const companyId = `leg-vigente-${nombre}-${SUFIJO}`;
  await prisma.company.create({ data: { id: companyId, name: `Leg ${nombre} SL`, fsBaseUrl: 'http://localhost:8080', fsApiKeyEnc: 'k' } });
  await prisma.companyCierreConfig.create({ data: { companyId, exigirCuadreBancos: false, toleranciaCuadre: 0.01 } });
  const fy = await prisma.fiscalYear.create({
    data: { companyId, label: '2024', fechaInicio: '2024-01-01', fechaFin: '2024-12-31', estado: 'CLOSED', closingDate: '2024-12-31' },
  });
  const libro = await prisma.legalBook.create({
    data: { companyId, fiscalYearId: fy.id, type: 'DIARIO', filePath: 'storage/x/libro-DIARIO.pdf', hash: 'h', status: estadoLibros },
  });
  const paquete = await prisma.legalizationPackage.create({
    data: { companyId, fiscalYearId: fy.id, zipPath: 'storage/x/exp.zip', hash: 'z', size: 3, status: 'CREATED' },
  });
  return { companyId, fyId: fy.id, libroId: libro.id, paqueteId: paquete.id };
}

async function asientosCierre(companyId: string) {
  for (const [fecha, descripcion] of [
    ['2024-12-31', 'Regularizacion ejercicio 2024'],
    ['2024-12-31', 'Cierre ejercicio 2024'],
    ['2025-01-01', 'Apertura ejercicio 2025'],
  ]) {
    await prisma.journalEntry.create({
      data: { companyId, fecha: new Date(`${fecha}T00:00:00Z`), numeroAsiento: `LV-${SUFIJO}-${companyId.length}-${descripcion}`, descripcion, origen: 'AJUSTE_MANUAL', estado: 'POSTED' },
    });
  }
}

const estadoPaquete = async (id: string) => (await prisma.legalizationPackage.findUnique({ where: { id } }))!.status;
const estadoLibro = async (id: string) => (await prisma.legalBook.findUnique({ where: { id } }))!.status;

describe('Presentar solo un expediente vigente', () => {
  let a: Awaited<ReturnType<typeof empresaConEjercicio>>;
  let b: Awaited<ReturnType<typeof empresaConEjercicio>>;
  let ok: Awaited<ReturnType<typeof empresaConEjercicio>>;
  let leg: Awaited<ReturnType<typeof empresaConEjercicio>>;

  beforeAll(async () => {
    a = await empresaConEjercicio('a', 'PACKAGE_READY');
    await asientosCierre(a.companyId);
    b = await empresaConEjercicio('b', 'PACKAGE_READY');
    ok = await empresaConEjercicio('ok', 'PACKAGE_READY');
    leg = await empresaConEjercicio('leg', 'ACCEPTED');
  });

  it('tras deshacer el cierre, anotar la presentacion responde 409 (abierto y vuelto a cerrar)', async () => {
    await deshacerCierreEjercicio(a.companyId, 2024);
    expect(await estadoLibro(a.libroId)).toBe('OBSOLETO');
    await expect(legalizationService.actualizarPresentacion(a.paqueteId, { status: 'FILED' })).rejects.toMatchObject({ statusCode: 409 });

    await prisma.fiscalYear.update({ where: { id: a.fyId }, data: { estado: 'CLOSED', closingDate: '2024-12-31' } });
    await expect(legalizationService.actualizarPresentacion(a.paqueteId, { status: 'FILED' })).rejects.toMatchObject({ statusCode: 409 });
    expect(await estadoPaquete(a.paqueteId)).toBe('CREATED');
  });

  it('con los libros regenerados despues del ZIP, anotar la presentacion responde 409', async () => {
    // Regenerar devuelve el libro a GENERATED con un PDF nuevo.
    await prisma.legalBook.update({ where: { id: b.libroId }, data: { status: 'GENERATED', filePath: 'storage/x/libro-DIARIO-2.pdf' } });
    await expect(legalizationService.actualizarPresentacion(b.paqueteId, { status: 'FILED' })).rejects.toMatchObject({ statusCode: 409 });
    expect(await estadoPaquete(b.paqueteId)).toBe('CREATED');
    expect(await estadoLibro(b.libroId)).toBe('GENERATED');
  });

  it('con un expediente preparado despues, el anterior ya no se presenta', async () => {
    const viejo = await prisma.legalizationPackage.create({
      data: { companyId: ok.companyId, fiscalYearId: ok.fyId, zipPath: 'storage/x/viejo.zip', hash: 'v', size: 3, status: 'CREATED', createdAt: new Date('2020-01-01T00:00:00Z') },
    });
    await expect(legalizationService.actualizarPresentacion(viejo.id, { status: 'FILED' })).rejects.toMatchObject({ statusCode: 409 });
    expect(await estadoPaquete(viejo.id)).toBe('CREATED');
  });

  it('con el ejercicio cerrado y sus libros en el expediente, se presenta', async () => {
    const res = await legalizationService.actualizarPresentacion(ok.paqueteId, { status: 'FILED', filedAt: '2025-03-01' });
    expect(res.status).toBe('FILED');
    expect(await estadoLibro(ok.libroId)).toBe('FILED');
  });

  it('un POST con ids de libros legalizados no los devuelve a PACKAGE_READY', async () => {
    await expect(legalizationService.crearPaquete(leg.fyId, [leg.libroId])).rejects.toMatchObject({ statusCode: 400 });
    expect(await estadoLibro(leg.libroId)).toBe('ACCEPTED');
  });
});
