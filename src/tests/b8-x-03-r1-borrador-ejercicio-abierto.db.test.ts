/**
 * B8-X-03-R1: la comprobacion «version anterior al cierre vigente» iba en forzarLista antes que
 * la de los bloqueos que no se pueden saltar. Un borrador generado con el ejercicio ABIERTO, al
 * cerrar despues por primera vez, respondia «…(el cierre se deshizo después)…» cuando ningun
 * cierre se habia deshecho. Vuelve a dar su motivo de siempre: el que guardo al generarse.
 * Necesita MySQL; escribe en storage/.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { rm } from 'fs/promises';
import { prisma } from '../config/database';
import { annualAccountsService } from '../services/annualAccountsService';
import { ejecutarCierreEjercicio } from '../services/cierreEjercicio.service';
import { borrarEmpresas } from './b7-c1-limpieza';

const E = `b8x03r1-${Date.now()}`;
let fyId = '';
let n = 0;

async function asiento(fecha: string, lineas: Array<[string, number, number]>) {
  n += 1;
  await prisma.journalEntry.create({
    data: {
      companyId: E,
      fecha: new Date(`${fecha}T00:00:00Z`),
      numeroAsiento: `X03R1-${E}-${n}`,
      descripcion: `Asiento ${n}`,
      origen: 'AJUSTE_MANUAL',
      estado: 'POSTED',
      lineas: { create: lineas.map(([accountCode, debe, haber]) => ({ companyId: E, accountCode, accountName: accountCode, debe, haber })) },
    },
  });
}

describe('B8-X-03-R1: forzar «lista» un borrador generado con el ejercicio abierto', () => {
  beforeAll(async () => {
    await prisma.company.create({ data: { id: E, name: 'B8 X03R1 SL', fsBaseUrl: '', fsApiKeyEnc: '', isActive: true } });
    await prisma.companyCierreConfig.create({ data: { companyId: E, exigirCuadreBancos: false, toleranciaCuadre: 0.01 } });
    await prisma.legalConfig.create({ data: { companyId: E, tipoSociedad: 'SL', pais: 'ES', denominacion: 'B8 X03R1 SL', nif: 'A58818501' } });
    fyId = (await prisma.fiscalYear.create({ data: { companyId: E, label: '2024', fechaInicio: '2024-01-01', fechaFin: '2024-12-31', estado: 'OPEN' } })).id;
    await asiento('2024-01-02', [['572', 10000, 0], ['100', 0, 10000]]);
    await asiento('2024-03-10', [['572', 1000, 0], ['700', 0, 1000]]);
  });

  afterAll(async () => {
    await borrarEmpresas([E]);
    await rm(`storage/registro-mercantil/${E}`, { recursive: true, force: true });
  });

  it('cerrado despues por primera vez: 409 con el motivo guardado, sin hablar de un cierre deshecho', async () => {
    const abierta = await annualAccountsService.generar(fyId, 'PYME');
    await new Promise((r) => setTimeout(r, 1100)); // el cierre se graba despues que la version
    await ejecutarCierreEjercicio(E, 2024);

    const error = await annualAccountsService.forzarLista(abierta.accountId, 'usuario-prueba').catch((e) => e);
    expect(error).toMatchObject({ statusCode: 409 });
    expect(error.message).toMatch(/^No se puede marcar como lista: El ejercicio 2024 está abierto/);
    expect(error.message).not.toMatch(/se deshizo/);
    expect((await prisma.annualAccounts.findUniqueOrThrow({ where: { id: abierta.accountId } })).status).toBe('DRAFT');
  });
});
