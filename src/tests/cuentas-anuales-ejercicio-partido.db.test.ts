/**
 * ARI-05, sobre BD real: el «ejercicio cerrado» que piden las cuentas anuales se
 * mide con las fechas del ejercicio configurado, no con el año natural.
 *
 * Regresion: con un ejercicio partido (01-07 a 30-06) se contaban los asientos
 * de cierre del año natural del label. El 2025 (01-07-2025 a 30-06-2026), cerrado
 * con sus asientos del 30-06-2026, salia ABIERTO; y el 2026 (01-07-2026 a
 * 30-06-2027), abierto, salia CERRADO por los asientos de cierre del anterior.
 */
import { describe, it, expect, beforeAll } from '@jest/globals';
import { prisma } from '../config/database';
import { annualAccountsService, estadoEjercicioCuentas, rangoFechasEjercicio } from '../services/annualAccountsService';

const SUFIJO = Date.now();
const EMPRESA = `cc-partido-${SUFIJO}`;
const LEGAL = `cc-partido-legal-${SUFIJO}`;
const ids: Record<string, string> = {};

async function asientoCierre(companyId: string, fecha: string, numero: string) {
  await prisma.journalEntry.create({
    data: { companyId, fecha: new Date(`${fecha}T00:00:00Z`), numeroAsiento: numero, descripcion: 'Cierre', origen: 'CIERRE', estado: 'POSTED' },
  });
}

const cuentasLista = (fiscalYearId: string, companyId = EMPRESA) =>
  prisma.annualAccounts
    .create({ data: { companyId, fiscalYearId, filePath: 'x.pdf', hash: 'h', status: 'READY', version: 1, isLatestVersion: true, dataJson: { bloqueos: [] } } })
    .then((c) => c.id);

beforeAll(async () => {
  for (const id of [EMPRESA, LEGAL]) {
    await prisma.company.create({ data: { id, name: id, fsBaseUrl: 'http://localhost:8080', fsApiKeyEnc: 'k' } });
  }
  ids.cerrado = (
    await prisma.fiscalYear.create({ data: { companyId: EMPRESA, label: '2025', fechaInicio: '2025-07-01', fechaFin: '2026-06-30', estado: 'OPEN' } })
  ).id;
  ids.abierto = (
    await prisma.fiscalYear.create({ data: { companyId: EMPRESA, label: '2026', fechaInicio: '2026-07-01', fechaFin: '2027-06-30', estado: 'OPEN' } })
  ).id;
  await asientoCierre(EMPRESA, '2026-06-30', `REG-${SUFIJO}`);
  await asientoCierre(EMPRESA, '2026-06-30', `CIE-${SUFIJO}`);

  // Sin fechas propias: se toman las de la configuracion legal (MM-DD).
  await prisma.legalConfig.create({ data: { companyId: LEGAL, ejercicioInicio: '07-01', ejercicioFin: '06-30' } });
  ids.legal = (await prisma.fiscalYear.create({ data: { companyId: LEGAL, label: '2024', fechaInicio: '', fechaFin: '', estado: 'OPEN' } })).id;
  await asientoCierre(LEGAL, '2024-06-30', `CIE-L-${SUFIJO}`);

  ids.cuentasCerrado = await cuentasLista(ids.cerrado);
  ids.cuentasAbierto = await cuentasLista(ids.abierto);
});

describe('cuentas anuales: ejercicio partido', () => {
  it('el ejercicio partido cerrado con sus asientos de cierre esta CERRADO; el siguiente, abierto, ABIERTO', async () => {
    const cerrado = await prisma.fiscalYear.findUniqueOrThrow({ where: { id: ids.cerrado } });
    const abierto = await prisma.fiscalYear.findUniqueOrThrow({ where: { id: ids.abierto } });
    expect(await estadoEjercicioCuentas(cerrado)).toBe('CERRADO');
    expect(await estadoEjercicioCuentas(abierto)).toBe('ABIERTO');
  });

  it('sin fechas en el ejercicio usa las de la configuracion legal (01-07 a 30-06)', async () => {
    const fy = await prisma.fiscalYear.findUniqueOrThrow({ where: { id: ids.legal } });
    const r = await rangoFechasEjercicio(fy);
    expect(r.gte.toISOString().slice(0, 10)).toBe('2023-07-01');
    expect(r.lt.toISOString().slice(0, 10)).toBe('2024-07-01');
    expect(await estadoEjercicioCuentas(fy)).toBe('CERRADO');
  });

  it('se anota la presentacion de las del ejercicio partido cerrado', async () => {
    const r = await annualAccountsService.registrarPresentacion(ids.cuentasCerrado, { registryEntryNumber: 'E-1', filedAt: '2026-10-01' });
    expect(r.status).toBe('FILED');
  });

  it('no se anota la de un ejercicio partido abierto (409), aunque el anterior se cerrara en su año natural', async () => {
    await expect(annualAccountsService.registrarPresentacion(ids.cuentasAbierto, { registryEntryNumber: 'E-2' })).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining('no está cerrado'),
    });
    const c = await prisma.annualAccounts.findUniqueOrThrow({ where: { id: ids.cuentasAbierto } });
    expect(c.status).toBe('READY');
  });
});
