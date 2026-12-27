/**
 * B8-CIE-17: el XBRL de una version de las cuentas que dejo de valer al
 * deshacerse el cierre (dataJson.cierreDeshecho) no se descarga: sus cifras son
 * las del cierre anterior y el fichero es justo lo que se importa en D2.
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
const version = (dataJson: Record<string, unknown>) => ({ id: 'a1', companyId: 'c1', fiscalYearId: 'fy1', status: 'DRAFT', modelo: 'PYMES', version: 1, isLatestVersion: true, dataJson });

describe('B8-CIE-17 XBRL de una versión retirada al deshacer el cierre', () => {
  beforeEach(() => jest.clearAllMocks());

  it('versión con cierreDeshecho → 409, sin servir el XML guardado', async () => {
    findUnique.mockResolvedValue(version({ ejercicio: 2025, xbrl: XML, cierreDeshecho: '2026-12-20T10:00:00.000Z' }));
    await expect(annualAccountsService.obtenerXbrl('a1')).rejects.toMatchObject({
      statusCode: 409,
      message: 'Esta versión dejó de valer al deshacerse el cierre: genera una versión nueva.',
    });
  });

  // Guarda: un borrador normal sigue pudiendo bajarse (cortarlo es decision del propietario).
  it('versión vigente → devuelve el XML', async () => {
    findUnique.mockResolvedValue(version({ ejercicio: 2025, xbrl: XML }));
    await expect(annualAccountsService.obtenerXbrl('a1')).resolves.toEqual({ companyId: 'c1', xml: XML, nombre: 'cuentas-anuales-2025-v1.xbrl' });
  });
});
