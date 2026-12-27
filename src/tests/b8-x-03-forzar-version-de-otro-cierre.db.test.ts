/**
 * B8-X-03: forzarLista no comprobaba que la version fuera posterior al cierre vigente. Un
 * borrador generado antes de deshacer el cierre y que no lleve el bloqueo de «cierre deshecho»
 * en sus datos (los de antes del arreglo B7-E1-02) se podia marcar «lista» tras volver a cerrar:
 * la presentacion la frenaba con 409, pero quedaba una «lista» con cifras viejas y su PDF sin
 * portada. Ahora forzar responde el mismo 409 que presentar. Necesita MySQL; escribe en storage/.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { rm } from 'fs/promises';
import { prisma } from '../config/database';
import { annualAccountsService } from '../services/annualAccountsService';
import { deshacerCierreEjercicio, ejecutarCierreEjercicio } from '../services/cierreEjercicio.service';
import { borrarEmpresas } from './b7-c1-limpieza';

const E = `b8x03-${Date.now()}`;
let fyId = '';
let n = 0;

async function asiento(fecha: string, lineas: Array<[string, number, number]>) {
  n += 1;
  await prisma.journalEntry.create({
    data: {
      companyId: E,
      fecha: new Date(`${fecha}T00:00:00Z`),
      numeroAsiento: `X03-${E}-${n}`,
      descripcion: `Asiento ${n}`,
      origen: 'AJUSTE_MANUAL',
      estado: 'POSTED',
      lineas: { create: lineas.map(([accountCode, debe, haber]) => ({ companyId: E, accountCode, accountName: accountCode, debe, haber })) },
    },
  });
}

describe('B8-X-03: forzar «lista» una version anterior al cierre vigente', () => {
  beforeAll(async () => {
    await prisma.company.create({ data: { id: E, name: 'B8 X03 SL', fsBaseUrl: '', fsApiKeyEnc: '', isActive: true } });
    await prisma.companyCierreConfig.create({ data: { companyId: E, exigirCuadreBancos: false, toleranciaCuadre: 0.01 } });
    await prisma.legalConfig.create({ data: { companyId: E, tipoSociedad: 'SL', pais: 'ES', denominacion: 'B8 X03 SL', nif: 'A58818501' } });
    fyId = (await prisma.fiscalYear.create({ data: { companyId: E, label: '2024', fechaInicio: '2024-01-01', fechaFin: '2024-12-31', estado: 'OPEN' } })).id;
    await asiento('2024-01-02', [['572', 10000, 0], ['100', 0, 10000]]);
    await asiento('2024-03-10', [['572', 1000, 0], ['700', 0, 1000]]);
  });

  afterAll(async () => {
    await borrarEmpresas([E]);
    await rm(`storage/registro-mercantil/${E}`, { recursive: true, force: true });
  });

  it('un borrador de antes del cierre actual no se marca como lista: 409 y sigue en borrador', async () => {
    await ejecutarCierreEjercicio(E, 2024);
    const vieja = await annualAccountsService.generar(fyId, 'PYME');
    const antes = await prisma.annualAccounts.findUniqueOrThrow({ where: { id: vieja.accountId } });
    expect(antes.status).toBe('DRAFT');

    // Se deshace el cierre, entra un gasto que faltaba y se vuelve a cerrar.
    await deshacerCierreEjercicio(E, 2024);
    await prisma.periodo.updateMany({ where: { companyId: E, ejercicio: 2024 }, data: { estado: 'abierto' } });
    await asiento('2024-11-20', [['600', 100, 0], ['572', 0, 100]]);
    // Como una version de antes del arreglo B7-E1-02: sin el bloqueo de «cierre deshecho» en sus datos.
    await prisma.annualAccounts.update({ where: { id: vieja.accountId }, data: { dataJson: antes.dataJson as object } });
    await new Promise((r) => setTimeout(r, 1100)); // el cierre nuevo se graba despues que la version
    await ejecutarCierreEjercicio(E, 2024);

    await expect(annualAccountsService.forzarLista(vieja.accountId, 'usuario-prueba')).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringMatching(/antes del cierre actual del ejercicio.*genera una versión nueva/),
    });
    const despues = await prisma.annualAccounts.findUniqueOrThrow({ where: { id: vieja.accountId } });
    expect(despues.status).toBe('DRAFT');
    expect(despues.hash).toBe(antes.hash);
  });

  it('una version generada tras el cierre actual sí se puede marcar como lista', async () => {
    const nueva = await annualAccountsService.generar(fyId, 'PYME');
    const r = await annualAccountsService.forzarLista(nueva.accountId, 'usuario-prueba');
    expect(r.cuentas.status).toBe('READY');
  });
});
