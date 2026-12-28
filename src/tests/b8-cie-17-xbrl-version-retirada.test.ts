/**
 * B8-CIE-17: el XBRL de una version de las cuentas que dejo de valer al
 * deshacerse el cierre (dataJson.cierreDeshecho) no se descarga: sus cifras son
 * las del cierre anterior y el fichero es justo lo que se importa en D2.
 *
 * D11: tampoco se descarga el de NINGÚN borrador (409): es el fichero que se importa en el
 * programa del Registro y no debe poder presentarse uno con cifras provisionales. Antes un
 * borrador normal sí se bajaba (esta prueba lo fijaba con una versión DRAFT; ahora usa READY).
 */
jest.mock('../config/database', () => ({
  prisma: { annualAccounts: { findUnique: jest.fn() }, journalEntry: { count: jest.fn(async () => 0) } },
  connectDatabase: jest.fn(),
  disconnectDatabase: jest.fn(),
}));
jest.mock('../services/fiscalYears.service', () => ({
  ...jest.requireActual('../services/fiscalYears.service'),
  fiscalYearsService: { obtener: jest.fn() },
}));

import { prisma } from '../config/database';
import { annualAccountsService } from '../services/annualAccountsService';

const findUnique = (prisma as unknown as { annualAccounts: { findUnique: jest.Mock } }).annualAccounts.findUnique;
const XML = '<xbrl>cifras</xbrl>';
const version = (dataJson: Record<string, unknown>, status = 'DRAFT') => ({ id: 'a1', companyId: 'c1', fiscalYearId: 'fy1', status, modelo: 'PYMES', version: 1, isLatestVersion: true, dataJson });
const BORRADOR = 'Estas cuentas están en borrador: el fichero XBRL se descarga cuando estén listas para presentar.';

describe('B8-CIE-17 XBRL de una versión retirada al deshacer el cierre', () => {
  beforeEach(() => jest.clearAllMocks());

  it('versión con cierreDeshecho → 409, sin servir el XML guardado', async () => {
    findUnique.mockResolvedValue(version({ ejercicio: 2025, xbrl: XML, cierreDeshecho: '2026-12-20T10:00:00.000Z' }));
    await expect(annualAccountsService.obtenerXbrl('a1')).rejects.toMatchObject({
      statusCode: 409,
      message: 'Esta versión dejó de valer al deshacerse el cierre: genera una versión nueva.',
    });
  });

  it('D11: un borrador vigente con su XBRL guardado → 409, sin servir el XML', async () => {
    findUnique.mockResolvedValue(version({ ejercicio: 2025, xbrl: XML }));
    await expect(annualAccountsService.obtenerXbrl('a1')).rejects.toMatchObject({ statusCode: 409, message: BORRADOR });
  });

  it('D11: un borrador cuyo XBRL no se generó también responde que está en borrador', async () => {
    findUnique.mockResolvedValue(version({ ejercicio: 2025, xbrl: null, xbrlNoGenerado: 'el balance no cuadra.' }));
    await expect(annualAccountsService.obtenerXbrl('a1')).rejects.toMatchObject({ statusCode: 409, message: BORRADOR });
  });

  it('una retirada al deshacer el cierre (también en borrador) conserva su mensaje propio', async () => {
    findUnique.mockResolvedValue(version({ ejercicio: 2025, xbrl: XML, cierreDeshecho: '2026-12-20T10:00:00.000Z' }, 'DRAFT'));
    await expect(annualAccountsService.obtenerXbrl('a1')).rejects.toMatchObject({ message: 'Esta versión dejó de valer al deshacerse el cierre: genera una versión nueva.' });
  });

  // Guarda: lo que ya no es borrador se sigue bajando.
  it.each(['READY', 'FILED', 'APROBADO', 'DEFECTOS', 'RECHAZADO'])('versión vigente en estado %s → devuelve el XML', async (status) => {
    findUnique.mockResolvedValue(version({ ejercicio: 2025, xbrl: XML }, status));
    await expect(annualAccountsService.obtenerXbrl('a1')).resolves.toEqual({ companyId: 'c1', xml: XML, nombre: 'cuentas-anuales-2025-v1.xbrl' });
  });
});
