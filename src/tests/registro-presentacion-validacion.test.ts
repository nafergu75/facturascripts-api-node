/**
 * ARI-07: los datos de la presentacion en el Registro se validan antes de
 * guardarse. Fecha AAAA-MM-DD no futura (hora de Espana) ni anterior al cierre,
 * longitudes maximas, status del expediente solo FILED o REJECTED (ACCEPTED
 * solo por la diligencia) y la diligencia tiene que ser un PDF.
 */
jest.mock('../services/legalizationService', () => ({
  legalizationService: {
    obtener: jest.fn(async () => ({ id: 'p1', companyId: 'c1', fiscalYearId: 'fy1', status: 'CREATED' })),
    actualizarPresentacion: jest.fn(async () => ({ id: 'p1', status: 'FILED' })),
    guardarDiligencia: jest.fn(async () => ({ id: 'p1', status: 'ACCEPTED' })),
  },
}));
jest.mock('../services/annualAccountsService', () => ({
  annualAccountsService: {
    obtener: jest.fn(async () => ({ id: 'a1', companyId: 'c1', fiscalYearId: 'fy1', status: 'READY' })),
    registrarPresentacion: jest.fn(async () => ({ id: 'a1', status: 'FILED' })),
  },
}));
jest.mock('../services/fiscalYears.service', () => ({
  fiscalYearsService: {
    obtener: jest.fn(async () => ({ id: 'fy1', companyId: 'c1', label: '2025', fechaFin: '2025-12-31', closingDate: '2025-12-31', estado: 'CLOSED' })),
  },
}));
jest.mock('../services/auditoria.service', () => ({ registrarAuditoria: jest.fn(async () => undefined) }));

import { legalizationPackagesController } from '../controllers/legalizationPackages.controller';
import { annualAccountsController } from '../controllers/annualAccounts.controller';
import { legalizationService } from '../services/legalizationService';
import { annualAccountsService } from '../services/annualAccountsService';
import { hoyEspana, sumarDiasISO } from '../utils/fechas';

type Handler = (req: unknown, res: unknown, next: (e?: unknown) => void) => void;

async function llamar(h: Handler, params: Record<string, string>, body: unknown, file?: { buffer: Buffer }) {
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
  const req = { params, body, file, user: { userId: 'u1', companies: ['c1'], esAdminGlobal: false } };
  const error = await new Promise<unknown>((resolve) => {
    res.json.mockImplementation(() => {
      resolve(undefined);
      return res;
    });
    h(req, res, (e?: unknown) => resolve(e));
  });
  return { error: error as { statusCode?: number; message?: string } | undefined, res };
}

const manana = sumarDiasISO(hoyEspana(), 1);

describe('ARI-07 PATCH del expediente de legalizacion', () => {
  beforeEach(() => jest.clearAllMocks());
  const patch = (body: unknown) => llamar(legalizationPackagesController.actualizar as Handler, { packageId: 'p1' }, body);

  it('V1 fecha futura -> 400', async () => {
    const { error } = await patch({ status: 'FILED', filedAt: manana, registryEntryNumber: '123' });
    expect(error?.statusCode).toBe(400);
    expect(legalizationService.actualizarPresentacion).not.toHaveBeenCalled();
  });

  it('V2 status ACCEPTED -> 400 (solo se acepta subiendo la diligencia)', async () => {
    const { error } = await patch({ status: 'ACCEPTED', filedAt: '2026-01-10' });
    expect(error?.statusCode).toBe(400);
    expect(legalizationService.actualizarPresentacion).not.toHaveBeenCalled();
  });

  it('V3 fecha anterior al cierre del ejercicio -> 400', async () => {
    const { error } = await patch({ status: 'FILED', filedAt: '2025-06-30' });
    expect(error?.statusCode).toBe(400);
  });

  it('V4 fecha mal formada o textos demasiado largos -> 400', async () => {
    expect((await patch({ filedAt: '10/01/2026' })).error?.statusCode).toBe(400);
    expect((await patch({ filedAt: '2026-01-10', registryEntryNumber: 'x'.repeat(101) })).error?.statusCode).toBe(400);
    expect((await patch({ filedAt: '2026-01-10', registryOffice: 'x'.repeat(201) })).error?.statusCode).toBe(400);
    expect((await patch({ filedAt: '2026-01-10', csvJustificante: 'x'.repeat(101) })).error?.statusCode).toBe(400);
  });

  it('V5 datos correctos: se guardan', async () => {
    const { error } = await patch({ status: 'FILED', filedAt: '2026-01-10', registryEntryNumber: ' 2026/123 ', csvJustificante: 'ABC' });
    expect(error).toBeUndefined();
    expect(legalizationService.actualizarPresentacion).toHaveBeenCalledWith(
      'p1',
      expect.objectContaining({ status: 'FILED', filedAt: '2026-01-10', registryEntryNumber: '2026/123', csvJustificante: 'ABC' }),
      'u1', // D37: quien la anota, para el rastro que graba el servicio.
    );
  });
});

describe('ARI-07 diligencia', () => {
  beforeEach(() => jest.clearAllMocks());
  const subir = (buffer: Buffer) =>
    llamar(legalizationPackagesController.diligencia as Handler, { packageId: 'p1' }, {}, { buffer });

  it('V6 un PNG no se acepta como diligencia -> 400', async () => {
    const { error } = await subir(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    expect(error?.statusCode).toBe(400);
    expect(legalizationService.guardarDiligencia).not.toHaveBeenCalled();
  });

  it('V7 un PDF si', async () => {
    const { error } = await subir(Buffer.from('%PDF-1.7\n...'));
    expect(error).toBeUndefined();
    expect(legalizationService.guardarDiligencia).toHaveBeenCalled();
  });
});

describe('ARI-07 presentacion de cuentas anuales', () => {
  beforeEach(() => jest.clearAllMocks());
  const filing = (body: unknown) => llamar(annualAccountsController.filing as Handler, { id: 'a1' }, body);

  it('V8 fecha futura -> 400', async () => {
    const { error } = await filing({ filedAt: manana, registryEntryNumber: '1' });
    expect(error?.statusCode).toBe(400);
    expect(annualAccountsService.registrarPresentacion).not.toHaveBeenCalled();
  });

  it('V9 fecha anterior al cierre o numero demasiado largo -> 400', async () => {
    expect((await filing({ filedAt: '2025-12-30' })).error?.statusCode).toBe(400);
    expect((await filing({ filedAt: '2026-05-10', registryEntryNumber: 'x'.repeat(101) })).error?.statusCode).toBe(400);
  });

  it('V10 datos correctos: se guardan', async () => {
    const { error } = await filing({ filedAt: '2026-05-10', registryEntryNumber: '77', csv: 'CSV1' });
    expect(error).toBeUndefined();
    // D37: el controlador pasa tambien quien lo anota; el rastro lo graba el servicio en su transaccion.
    expect(annualAccountsService.registrarPresentacion).toHaveBeenCalledWith('a1', { filedAt: '2026-05-10', registryEntryNumber: '77', csv: 'CSV1' }, 'u1');
  });
});
