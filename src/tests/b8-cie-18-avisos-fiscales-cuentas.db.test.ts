/**
 * B8-CIE-18 (B7-E2-O3): los avisos de «Impuesto sobre Sociedades sin apuntar» e «IVA sin
 * liquidar» solo salian en la vista del cierre, y solo con el ejercicio abierto. Al generar las
 * cuentas anuales, ya cerrado, nadie los repetia: salian «listas» sin decir que el resultado era
 * antes de impuestos ni que la 472/477 seguian con saldo.
 *
 * Ahora generar() los añade a `avisos` (no bloquean ni cambian el estado), con los saldos de
 * ANTES del asiento de cierre: despues del cierre la 472 y la 477 estan saldadas por ese asiento
 * y el aviso no saldria nunca. Necesita MySQL; escribe en storage/ y lo borra al acabar.
 */
import { describe, it, expect, afterAll, jest } from '@jest/globals';
import { rm } from 'fs/promises';
import { prisma } from '../config/database';
import { annualAccountsService } from '../services/annualAccountsService';
import { ejecutarCierreEjercicio } from '../services/cierreEjercicio.service';
import * as contabilidadDatos from '../services/contabilidadDatos.service';
import { borrarEmpresas } from './b7-c1-limpieza';

const SUFIJO = Date.now();
const empresas: string[] = [];
let n = 0;

type L = [string, number, number];
async function empresaCerrada(nombre: string, asientos: Array<[string, L[]]>) {
  const E = `b8cie18-${nombre}-${SUFIJO}`;
  empresas.push(E);
  await prisma.company.create({ data: { id: E, name: `B8 CIE18 ${nombre} SL`, fsBaseUrl: '', fsApiKeyEnc: '', isActive: true } });
  await prisma.companyCierreConfig.create({ data: { companyId: E, exigirCuadreBancos: false, toleranciaCuadre: 0.01 } });
  await prisma.legalConfig.create({ data: { companyId: E, tipoSociedad: 'SL', pais: 'ES', denominacion: `B8 CIE18 ${nombre} SL`, nif: 'A58818501' } });
  const fy = await prisma.fiscalYear.create({ data: { companyId: E, label: '2024', fechaInicio: '2024-01-01', fechaFin: '2024-12-31', estado: 'OPEN' } });
  for (const [fecha, lineas] of asientos) {
    n += 1;
    await prisma.journalEntry.create({
      data: {
        companyId: E,
        fecha: new Date(`${fecha}T00:00:00Z`),
        numeroAsiento: `C18-${SUFIJO}-${n}`,
        descripcion: `Asiento ${n}`,
        origen: 'AJUSTE_MANUAL',
        estado: 'POSTED',
        lineas: { create: lineas.map(([accountCode, debe, haber]) => ({ companyId: E, accountCode, accountName: accountCode, debe, haber })) },
      },
    });
  }
  await ejecutarCierreEjercicio(E, 2024);
  return { E, fyId: fy.id };
}

describe('B8-CIE-18: avisos fiscales al generar las cuentas anuales', () => {
  afterAll(async () => {
    await borrarEmpresas(empresas);
    for (const E of empresas) await rm(`storage/registro-mercantil/${E}`, { recursive: true, force: true });
  });

  it('con beneficio sin Impuesto sobre Sociedades y la 477 con saldo, avisa de las dos cosas y no cambia el estado', async () => {
    const { fyId } = await empresaCerrada('avisa', [
      ['2024-01-02', [['572', 10000, 0], ['100', 0, 10000]]],
      ['2024-03-10', [['430', 1210, 0], ['700', 0, 1000], ['477', 0, 210]]],
      ['2024-04-15', [['600', 400, 0], ['472', 84, 0], ['400', 0, 484]]],
    ]);
    const r = await annualAccountsService.generar(fyId, 'PYME');
    const avisos = r.avisos.join(' | ');
    expect(avisos).toContain('No está apuntado el Impuesto sobre Sociedades de 2024: estas cuentas llevan el resultado antes de impuestos.');
    expect(avisos).toContain('La 472 o la 477 tienen saldo: hay IVA sin liquidar.');
    // Son avisos, no bloqueos: lo unico que la deja en borrador es la memoria.
    expect(r.bloqueos.join(' ')).not.toMatch(/Impuesto sobre Sociedades|IVA sin liquidar/);
    expect(r.bloqueos.every((b) => b.startsWith('La memoria tiene'))).toBe(true);
    // Quedan guardados con la version (la pantalla los lee de dataJson.avisos).
    const fila = await prisma.annualAccounts.findUniqueOrThrow({ where: { id: r.accountId } });
    expect((fila.dataJson as { avisos: string[] }).avisos).toEqual(r.avisos);
  });

  it('con pérdidas y sin IVA pendiente no avisa de ninguna (el asiento de cierre no cuenta como saldo)', async () => {
    const { fyId } = await empresaCerrada('calla', [
      ['2024-01-02', [['572', 10000, 0], ['100', 0, 10000]]],
      ['2024-04-15', [['600', 400, 0], ['572', 0, 400]]],
    ]);
    const r = await annualAccountsService.generar(fyId, 'PYME');
    expect(r.avisos.join(' | ')).not.toMatch(/Impuesto sobre Sociedades|IVA sin liquidar|472 o la 477/);
  });

  // B8-CIE-18-R1: el aviso solo reconocia el asiento hecho desde Fiscal > Modelo 200. Con el
  // impuesto apuntado a mano (o venido con el diario de la gestoria) decia «estas cuentas llevan
  // el resultado antes de impuestos», que era falso: el resultado ya llevaba el gasto de la 630.
  it('con el Impuesto sobre Sociedades apuntado a mano en la 630 no dice que falte', async () => {
    const { fyId } = await empresaCerrada('manual', [
      ['2024-01-02', [['572', 10000, 0], ['100', 0, 10000]]],
      ['2024-03-10', [['572', 1000, 0], ['700', 0, 1000]]],
      ['2024-04-15', [['600', 400, 0], ['572', 0, 400]]],
      ['2024-12-31', [['6300', 150, 0], ['4752', 0, 150]]],
    ]);
    const r = await annualAccountsService.generar(fyId, 'PYME');
    expect(r.avisos.join(' | ')).not.toMatch(/Impuesto sobre Sociedades/);
  });

  // B8-CIE-18-R2: para los avisos se volvia a leer el diario entero (todos los asientos de la
  // empresa con sus lineas), que el calculo de los estados ya habia leido. Los avisos salen de
  // los saldos ya calculados: una sola lectura por generacion, y los mismos avisos.
  it('generar las cuentas lee el diario una sola vez y sigue avisando', async () => {
    const { E, fyId } = await empresaCerrada('unavez', [
      ['2024-01-02', [['572', 10000, 0], ['100', 0, 10000]]],
      ['2024-03-10', [['430', 1210, 0], ['700', 0, 1000], ['477', 0, 210]]],
    ]);
    const lecturas = jest.spyOn(contabilidadDatos, 'obtenerAsientosHastaFinDe');
    try {
      const r = await annualAccountsService.generar(fyId, 'PYME');
      expect(lecturas.mock.calls).toEqual([[E, 2024]]);
      expect(r.avisos.join(' | ')).toContain('No está apuntado el Impuesto sobre Sociedades de 2024');
      expect(r.avisos.join(' | ')).toContain('La 472 o la 477 tienen saldo');
    } finally {
      lecturas.mockRestore();
    }
  });
});
