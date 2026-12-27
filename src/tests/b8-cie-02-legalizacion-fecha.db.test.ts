/**
 * B8-CIE-02 (BD real): anotar la presentacion del expediente de legalizacion sin fecha
 * guarda la de hoy, y esa tambien se valida (mismo hueco que B7-E2-F2 en cuentas anuales).
 * Un ejercicio cerrado antes de su ultimo dia quedaba presentado con fecha anterior a su fin,
 * y la fecha por defecto se guardaba como marca ISO con hora en vez de AAAA-MM-DD.
 */
import { describe, it, expect } from '@jest/globals';
import { prisma } from '../config/database';
import { legalizationService } from '../services/legalizationService';
import { hoyEspana } from '../utils/fechas';

const SUFIJO = Date.now();

async function empresa(nombre: string, anio: number) {
  const companyId = `b8cie02-${nombre}-${SUFIJO}`;
  await prisma.company.create({ data: { id: companyId, name: `B8 CIE02 ${nombre} SL`, fsBaseUrl: 'http://localhost:8080', fsApiKeyEnc: 'k' } });
  const fy = await prisma.fiscalYear.create({
    data: { companyId, label: String(anio), fechaInicio: `${anio}-01-01`, fechaFin: `${anio}-12-31`, estado: 'CLOSED', closingDate: `${anio}-12-31` },
  });
  await prisma.legalBook.create({ data: { companyId, fiscalYearId: fy.id, type: 'DIARIO', filePath: 'storage/x/libro-DIARIO.pdf', hash: 'h', status: 'PACKAGE_READY' } });
  const paquete = await prisma.legalizationPackage.create({ data: { companyId, fiscalYearId: fy.id, zipPath: 'storage/x/exp.zip', hash: 'z', size: 3, status: 'CREATED' } });
  return { paqueteId: paquete.id };
}

describe('B8-CIE-02: fecha por defecto de la presentacion del expediente', () => {
  it('sin fecha y con el ejercicio aun sin terminar: 400 y el expediente sigue CREATED', async () => {
    const anio = Number(hoyEspana().slice(0, 4)) + 1;
    const { paqueteId } = await empresa('futuro', anio);
    await expect(legalizationService.actualizarPresentacion(paqueteId, { status: 'FILED' })).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining('no puede ser anterior al cierre'),
    });
    expect((await prisma.legalizationPackage.findUnique({ where: { id: paqueteId } }))!.status).toBe('CREATED');
  });

  it('sin fecha y con el ejercicio terminado: se presenta con la de hoy en forma AAAA-MM-DD', async () => {
    const { paqueteId } = await empresa('pasado', 2024);
    const res = await legalizationService.actualizarPresentacion(paqueteId, { status: 'FILED' });
    expect(res.status).toBe('FILED');
    expect(res.filedAt).toBe(hoyEspana());
    expect(res.filedAt).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});
