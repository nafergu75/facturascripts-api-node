// ARI-05: generar() ya no da por «Lista para presentar» (READY) unas cuentas con
// el ejercicio abierto, el balance descuadrado, sin NIF o con la memoria
// incompleta. Se quedan en borrador (DRAFT), que no se puede anotar como
// presentado, y el XBRL no se genera si D2 lo iba a rechazar.
import type { AsientoSimple } from '../services/contabilidadDatos.service';
import type { NotasMemoria } from '../services/memoria.service';

jest.mock('../config/database', () => {
  // D37: marcar como lista y su rastro van en una transaccion; aqui la transaccion es el mismo cliente simulado.
  const prisma: Record<string, unknown> = {
    annualAccounts: {
      findFirst: jest.fn(async () => null),
      updateMany: jest.fn(async () => ({ count: 0 })),
      create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => ({ id: 'aa1', ...data, format: 'PDF+JSON' })),
      findUnique: jest.fn(),
      update: jest.fn(),
    },
    journalEntry: { count: jest.fn(async () => 0) },
    auditLog: { create: jest.fn(async () => ({})) },
  };
  prisma.$transaction = jest.fn(async (fn: (tx: unknown) => unknown) => fn(prisma));
  return { prisma, connectDatabase: jest.fn(), disconnectDatabase: jest.fn() };
});
jest.mock('../services/fiscalYears.service', () => ({
  ...jest.requireActual('../services/fiscalYears.service'),
  fiscalYearsService: { obtener: jest.fn() },
}));
jest.mock('../services/cuentasAnuales.service', () => ({
  ...jest.requireActual('../services/cuentasAnuales.service'),
  generarCuentasAnualesDetalle: jest.fn(),
}));
// B8-CIE-18: los avisos de impuesto e IVA leen de la base (tienen su prueba en b8-cie-18-*.db.test.ts).
jest.mock('../services/liquidaciones/avisosCierre', () => ({ avisosLiquidaciones: jest.fn(async () => []) }));
jest.mock('../utils/pdf-a', () => ({ generarPdfA: jest.fn(async () => Buffer.from('%PDF')) }));
jest.mock('../services/registroMercantil.helpers', () => ({ guardarArtefacto: jest.fn(async () => 'c1/fy1/x.pdf') }));

import { prisma } from '../config/database';
import { fiscalYearsService } from '../services/fiscalYears.service';
import { generarCuentasAnualesDetalle, proponerAplicacion } from '../services/cuentasAnuales.service';
import { generarPdfA } from '../utils/pdf-a';
import { annualAccountsService } from '../services/annualAccountsService';
import { saldosDelEjercicio } from '../services/contabilidadDatos.service';
import { calcularEstadosDesdeSaldos } from '../services/impuestoSociedadesCalculo.service';

let n = 0;
const asiento = (fecha: string, lineas: Array<[string, number, number]>): AsientoSimple => ({
  numero: ++n,
  fecha,
  concepto: '',
  tipo: 'NORMAL',
  lineas: lineas.map(([subcuenta, debe, haber]) => ({ subcuenta, debe, haber })),
});
// Los asientos de memoria.test.ts (cuadran).
const ASIENTOS = [
  asiento('2025-01-10', [['5720001', 3000, 0], ['1000000', 0, 3000]]),
  asiento('2025-06-01', [['2170000', 1000, 0], ['5720001', 0, 1000]]),
  asiento('2025-12-31', [['6810000', 200, 0], ['2817000', 0, 200]]),
  asiento('2026-03-01', [['2170000', 1500, 0], ['5720001', 0, 1500]]),
  asiento('2026-05-01', [['6400000', 1000, 0], ['6420000', 300, 0], ['4650000', 0, 1300]]),
  asiento('2026-06-01', [['6280000', 120, 0], ['6230000', 80, 0], ['4000001', 0, 200]]),
  asiento('2026-12-31', [['6810000', 500, 0], ['2817000', 0, 500]]),
];
const NIF_OK = 'B12345674';
const SOCIEDAD = {
  denominacion: 'Ejemplo SL',
  formaJuridica: 'Sociedad de Responsabilidad Limitada',
  domicilioSocial: 'Calle Mayor 1',
  codigoPostal: '46001',
  municipio: 'Valencia',
  provincia: 'Valencia',
  actividad: 'la fabricación de muebles',
  cnae: '3109',
  registroMercantilProvincia: 'Valencia',
  datosRegistrales: 'tomo 1, folio 2, hoja V-3',
  fechaConstitucion: '2025-01-10',
};
const NOTAS_OK: NotasMemoria & { capitalTitulos?: string } = {
  plantillaMedia: 2,
  periodoMedioPago: 35,
  remuneracionAdministradores: 'no han percibido remuneración.',
  partesVinculadas: 'No hay operaciones con partes vinculadas.',
  hechosPosteriores: 'no se han producido.',
  capitalTitulos: '3.000 participaciones de 1 €',
};

/** Detalle como el de generarCuentasAnualesDetalle; el NIF va en los dos sitios (B4/XBRL y memoria). */
function detalle({ nif = NIF_OK, descuadre, asientos = ASIENTOS }: { nif?: string; descuadre?: number; asientos?: AsientoSimple[] } = {}) {
  const saldos = saldosDelEjercicio(asientos, 2026);
  const saldosAnterior = saldosDelEjercicio(asientos, 2025);
  const est = calcularEstadosDesdeSaldos(saldos, saldosAnterior);
  const cuentas = {
    sociedad: { denominacion: 'Ejemplo SL', nif, domicilio: '', ejercicio: 2026, formaJuridica: 'Sociedad de Responsabilidad Limitada' },
    ...est,
    aplicacionResultado: proponerAplicacion(est.pyg.resultadoEjercicio, est.ecpn.capital, 0),
    notasMemoria: '',
  };
  if (descuadre !== undefined) cuentas.balance = { ...cuentas.balance, descuadre };
  return {
    cuentas,
    sociedad: { ...SOCIEDAD, nif },
    saldos,
    saldosAnterior,
    asientos: asientos.filter((a) => a.fecha.startsWith('2026')),
  };
}

const create = prisma.annualAccounts.create as unknown as jest.Mock;
const count = prisma.journalEntry.count as unknown as jest.Mock;
const pdf = generarPdfA as unknown as jest.Mock;

function preparar({ estado = 'CLOSED', notas = NOTAS_OK, asientosCierre = 0, ...d }: { estado?: string; notas?: object; asientosCierre?: number; nif?: string; descuadre?: number; asientos?: AsientoSimple[] } = {}) {
  (fiscalYearsService.obtener as jest.Mock).mockResolvedValue({ id: 'fy1', companyId: 'c1', label: '2026', fechaInicio: '2026-01-01', fechaFin: '2026-12-31', estado, memoriaNotas: notas });
  (generarCuentasAnualesDetalle as jest.Mock).mockResolvedValue(detalle(d));
  count.mockResolvedValue(asientosCierre);
}
const guardado = () => create.mock.calls[0][0].data as { status: string; dataJson: Record<string, unknown> };

beforeEach(() => jest.clearAllMocks());

describe('generar cuentas anuales: borrador o lista para presentar', () => {
  it('G1 ejercicio abierto: se guarda en DRAFT, con un bloqueo, y el XBRL se genera para revisarlo', async () => {
    preparar({ estado: 'OPEN' });
    const r = await annualAccountsService.generar('fy1', 'PYME');
    expect(guardado().status).toBe('DRAFT');
    expect(r.status).toBe('DRAFT');
    expect(r.bloqueos).toHaveLength(1);
    expect(r.bloqueos[0]).toContain('está abierto');
    expect(typeof guardado().dataJson.xbrl).toBe('string');
    // Cuenta los asientos de cierre de la empresa en el año del ejercicio.
    expect(count.mock.calls[0][0].where).toEqual(expect.objectContaining({ companyId: 'c1', estado: 'POSTED' }));
  });

  it('G1b ejercicio partido (ARI-06): el XBRL lleva las fechas del ejercicio, no las del año natural', async () => {
    preparar({ estado: 'CLOSED', asientosCierre: 2 });
    (fiscalYearsService.obtener as jest.Mock).mockResolvedValue({ id: 'fy1', companyId: 'c1', label: '2027', fechaInicio: '2026-07-01', fechaFin: '2027-06-30', estado: 'CLOSED', memoriaNotas: NOTAS_OK });
    await annualAccountsService.generar('fy1', 'PYME');
    const xml = guardado().dataJson.xbrl as string;
    expect(xml).toContain('<xbrli:instant>2027-06-30</xbrli:instant>');
    expect(xml).toContain('<xbrli:instant>2026-06-30</xbrli:instant>');
    expect(xml).toContain('<xbrli:startDate>2026-07-01</xbrli:startDate>');
    expect(xml).toContain('<xbrli:startDate>2025-07-01</xbrli:startDate>');
    expect(xml).not.toContain('-12-31<');
  });

  it('G2 cerrado y completo: READY, sin bloqueos, con el XBRL del NIF de la sociedad', async () => {
    preparar({ estado: 'CLOSED', asientosCierre: 2 });
    const r = await annualAccountsService.generar('fy1', 'PYME');
    expect(guardado().status).toBe('READY');
    expect(r.status).toBe('READY');
    expect(r.bloqueos).toEqual([]);
    expect(r.avisos).toEqual([]);
    expect(guardado().dataJson.xbrl).toContain(`<xbrli:identifier scheme="urn:es:nif">${NIF_OK}`);
    expect(guardado().dataJson.xbrlNoGenerado).toBeNull();
    expect(pdf.mock.calls[0][1][0].texto).not.toBe('BORRADOR: NO PRESENTAR');
  });

  it('G3 balance descuadrado: DRAFT, sin XBRL y el PDF empieza por BORRADOR', async () => {
    preparar({ descuadre: 100 });
    const r = await annualAccountsService.generar('fy1', 'PYME');
    const d = guardado();
    expect(d.status).toBe('DRAFT');
    expect(d.dataJson.xbrl).toBeNull();
    expect(d.dataJson.xbrlNoGenerado).toContain('no cuadra');
    expect(pdf.mock.calls[0][1][0]).toEqual({ texto: 'BORRADOR: NO PRESENTAR' });
    expect(pdf.mock.calls[0][1][1].texto).toContain('no cuadra');
    // El aviso del XBRL sobre el mismo descuadre no se repite en avisos.
    expect(r.avisos.some((a: string) => a.includes('no cuadra'))).toBe(false);
  });

  it("G4 sin NIF: DRAFT y sin XBRL (no se genera con 'SIN-NIF')", async () => {
    preparar({ nif: '' });
    const r = await annualAccountsService.generar('fy1', 'PYME');
    const d = guardado();
    expect(d.status).toBe('DRAFT');
    expect(d.dataJson.xbrl).toBeNull();
    expect(JSON.stringify(d.dataJson)).not.toContain('SIN-NIF');
    expect(r.bloqueos.filter((b: string) => b.includes('NIF')).length).toBeGreaterThanOrEqual(1);
  });

  it('G5 sin el numero y valor nominal de las participaciones: DRAFT', async () => {
    const { capitalTitulos: _sinTitulos, ...notas } = NOTAS_OK;
    preparar({ notas });
    const r = await annualAccountsService.generar('fy1', 'PYME');
    expect(guardado().status).toBe('DRAFT');
    expect(r.bloqueos.some((b: string) => b.includes('número y valor nominal'))).toBe(true);
  });

  it('G9 con una subvencion en la 130: sin la entidad y la finalidad DRAFT; con ellas READY', async () => {
    const asientos = [...ASIENTOS, asiento('2026-02-01', [['5720001', 5000, 0], ['1300000', 0, 5000]])];
    preparar({ asientos, asientosCierre: 2 });
    const sin = await annualAccountsService.generar('fy1', 'PYME');
    expect(sin.status).toBe('DRAFT');
    expect(sin.bloqueos.some((b: string) => b.includes('entidad que concede cada subvención y su finalidad'))).toBe(true);
    jest.clearAllMocks();
    preparar({ asientos, asientosCierre: 2, notas: { ...NOTAS_OK, subvencionesDetalle: 'Subvención de la Generalitat Valenciana para maquinaria' } });
    const con = await annualAccountsService.generar('fy1', 'PYME');
    expect(con.bloqueos).toEqual([]);
    expect(con.status).toBe('READY');
    expect(guardado().status).toBe('READY');
  });

  it('G8 estado OPEN pero con asientos de cierre: el ejercicio esta cerrado y sale READY', async () => {
    preparar({ estado: 'OPEN', asientosCierre: 2 });
    const r = await annualAccountsService.generar('fy1', 'PYME');
    expect(r.status).toBe('READY');
    expect(r.bloqueos).toEqual([]);
  });

  it('G6 obtenerXbrl de una version sin XBRL por un bloqueo: 409 con el motivo', async () => {
    (prisma.annualAccounts.findUnique as jest.Mock).mockResolvedValue({
      id: 'aa1',
      companyId: 'c1',
      modelo: 'PYME',
      version: 1,
      dataJson: { xbrl: null, xbrlNoGenerado: 'El balance de 2026 no cuadra (diferencia 100,00 €).' },
    });
    await expect(annualAccountsService.obtenerXbrl('aa1')).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining('No se generó el XBRL'),
    });
  });

  it('G7 una version en DRAFT no se puede anotar como presentada (400)', async () => {
    (prisma.annualAccounts.findUnique as jest.Mock).mockResolvedValue({ id: 'aa1', companyId: 'c1', status: 'DRAFT' });
    await expect(annualAccountsService.registrarPresentacion('aa1', {})).rejects.toMatchObject({ statusCode: 400 });
    expect(prisma.annualAccounts.update).not.toHaveBeenCalled();
  });

  it('G10 el administrador la marca como lista (memoria incompleta): READY y el PDF se rehace sin la portada BORRADOR', async () => {
    const { capitalTitulos: _sinTitulos, ...notas } = NOTAS_OK;
    preparar({ notas, asientosCierre: 2 });
    const r = await annualAccountsService.generar('fy1', 'PYME');
    expect(r.status).toBe('DRAFT');
    expect(pdf.mock.calls[0][1][0]).toEqual({ texto: 'BORRADOR: NO PRESENTAR' });
    const creada = { ...guardado(), id: 'aa1', companyId: 'c1', fiscalYearId: 'fy1' };
    (prisma.annualAccounts.findUnique as jest.Mock).mockResolvedValue(creada);
    (prisma.annualAccounts.updateMany as jest.Mock).mockResolvedValue({ count: 1 });
    // B8-X-03: forzar mira ademas si hay asientos de cierre grabados DESPUES de la version (createdAt): aqui ninguno.
    count.mockImplementation(async (q: { where: { createdAt?: unknown } }) => (q.where.createdAt ? 0 : 2));
    pdf.mockClear();
    const rastro = (prisma as unknown as { auditLog: { create: jest.Mock } }).auditLog.create;
    rastro.mockClear(); // D37: generar tambien deja su rastro en la transaccion; aqui se mira el de forzar.
    await annualAccountsService.forzarLista('aa1', 'u-admin');
    expect(pdf).toHaveBeenCalledTimes(1);
    expect(pdf.mock.calls[0][1][0].texto).not.toBe('BORRADOR: NO PRESENTAR');
    const upd = (prisma.annualAccounts.updateMany as jest.Mock).mock.calls.at(-1)[0];
    expect(upd.where).toEqual({ id: 'aa1', status: 'DRAFT' });
    expect(upd.data).toMatchObject({ status: 'READY', filePath: 'c1/fy1/x.pdf', dataJson: { forzadaLista: { userId: 'u-admin' } } });
    // D37: el rastro se graba con el cambio, una sola vez y con quien la marca.
    expect(rastro).toHaveBeenCalledTimes(1);
    expect(rastro.mock.calls[0][0].data).toMatchObject({ userId: 'u-admin', companyId: 'c1', action: 'FORCE_READY_ANNUAL_ACCOUNTS', resourceId: 'aa1' });
  });

  it('D36. Forzar con motivo: queda en forzadaLista y en el detalle del rastro; sin el parámetro (llamada interna) no se pide', async () => {
    const creada = { id: 'aa1', companyId: 'c1', fiscalYearId: 'fy1', version: 1, isLatestVersion: true, status: 'DRAFT', filePath: 'c1/fy1/x.pdf', hash: 'h', dataJson: { bloqueos: ['La memoria tiene 1 dato(s) pendiente(s): plantilla media.'], bloqueosNoForzables: [] } };
    (prisma.annualAccounts.findUnique as jest.Mock).mockResolvedValue(creada);
    (prisma.annualAccounts.updateMany as jest.Mock).mockResolvedValue({ count: 1 });
    count.mockImplementation(async (q: { where: { createdAt?: unknown } }) => (q.where.createdAt ? 0 : 2));
    const rastro = (prisma as unknown as { auditLog: { create: jest.Mock } }).auditLog.create;

    await annualAccountsService.forzarLista('aa1', 'u-admin', 'La plantilla media no aplica: sin trabajadores.');
    let upd = (prisma.annualAccounts.updateMany as jest.Mock).mock.calls.at(-1)[0];
    expect(upd.data.dataJson.forzadaLista).toMatchObject({ userId: 'u-admin', motivo: 'La plantilla media no aplica: sin trabajadores.' });
    expect(rastro.mock.calls.at(-1)[0].data.meta).toMatchObject({ version: 1, motivo: 'La plantilla media no aplica: sin trabajadores.' });

    // Quien llama desde la ruta pasa siempre el texto: vacío o corto, con la memoria incompleta, se rechaza sin tocar nada.
    const antes = (prisma.annualAccounts.updateMany as jest.Mock).mock.calls.length;
    await expect(annualAccountsService.forzarLista('aa1', 'u-admin', '')).rejects.toMatchObject({ statusCode: 400, details: { campo: 'motivo' } });
    await expect(annualAccountsService.forzarLista('aa1', 'u-admin', 'corto')).rejects.toMatchObject({ statusCode: 400, details: { campo: 'motivo' } });
    expect((prisma.annualAccounts.updateMany as jest.Mock).mock.calls.length).toBe(antes);

    await annualAccountsService.forzarLista('aa1', 'u-admin');
    upd = (prisma.annualAccounts.updateMany as jest.Mock).mock.calls.at(-1)[0];
    expect(upd.data.dataJson.forzadaLista).not.toHaveProperty('motivo');
    expect(rastro.mock.calls.at(-1)[0].data.meta).not.toHaveProperty('motivo');
  });
});
