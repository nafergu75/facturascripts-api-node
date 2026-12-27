/**
 * B8-CIE-05-R1: la pantalla decia siempre, al deshacer el cierre, «sus meses siguen bloqueados».
 * Solo es verdad si los bloqueo el cierre de la app: con un cierre que entro con el diario
 * importado (o si ya se desbloquearon) los meses estan abiertos y se mandaba a desbloquear lo
 * que no esta bloqueado. El deshacer devuelve ahora `mesesBloqueados` (los meses del ejercicio
 * que quedan en estado «bloqueado») y la pantalla solo lo dice si es mayor que 0. Necesita MySQL.
 */
import { describe, it, expect, afterAll } from '@jest/globals';
import { prisma } from '../config/database';
import { deshacerCierreEjercicio, ejecutarCierreEjercicio } from '../services/cierreEjercicio.service';
import { borrarEmpresas } from './b7-c1-limpieza';

const SUFIJO = Date.now();
const empresas: string[] = [];
let n = 0;

async function empresa(nombre: string, asientos: Array<[string, string, Array<[string, number, number]>]>) {
  const E = `b8cie05-${nombre}-${SUFIJO}`;
  empresas.push(E);
  await prisma.company.create({ data: { id: E, name: `B8 CIE05 ${nombre} SL`, fsBaseUrl: '', fsApiKeyEnc: '', isActive: true } });
  await prisma.companyCierreConfig.create({ data: { companyId: E, exigirCuadreBancos: false, toleranciaCuadre: 0.01 } });
  await prisma.fiscalYear.create({ data: { companyId: E, label: '2024', fechaInicio: '2024-01-01', fechaFin: '2024-12-31', estado: 'OPEN' } });
  for (const [fecha, origen, lineas] of asientos) {
    n += 1;
    await prisma.journalEntry.create({
      data: {
        companyId: E,
        fecha: new Date(`${fecha}T00:00:00Z`),
        numeroAsiento: `C05-${SUFIJO}-${n}`,
        descripcion: `${origen} ${n}`,
        origen,
        estado: 'POSTED',
        lineas: { create: lineas.map(([accountCode, debe, haber]) => ({ companyId: E, accountCode, accountName: accountCode, debe, haber })) },
      },
    });
  }
  return E;
}

describe('B8-CIE-05-R1: deshacer el cierre dice cuántos meses quedan bloqueados', () => {
  afterAll(async () => {
    await borrarEmpresas(empresas);
  });

  it('cierre hecho en la app: los 12 meses siguen bloqueados; con dos desbloqueados antes, 10', async () => {
    const E = await empresa('app', [
      ['2024-01-02', 'AJUSTE_MANUAL', [['572', 10000, 0], ['100', 0, 10000]]],
      ['2024-03-10', 'AJUSTE_MANUAL', [['572', 1000, 0], ['700', 0, 1000]]],
    ]);
    await ejecutarCierreEjercicio(E, 2024);
    expect(await deshacerCierreEjercicio(E, 2024)).toMatchObject({ anulados: 3, mesesBloqueados: 12 });

    await ejecutarCierreEjercicio(E, 2024);
    await prisma.periodo.updateMany({ where: { companyId: E, ejercicio: 2024, mes: { in: [3, 4] } }, data: { estado: 'abierto' } });
    expect(await deshacerCierreEjercicio(E, 2024)).toMatchObject({ mesesBloqueados: 10 });
  });

  it('cierre que entró con el diario importado, con los meses abiertos: 0', async () => {
    const E = await empresa('importado', [
      ['2024-01-02', 'AJUSTE_MANUAL', [['572', 10000, 0], ['100', 0, 10000]]],
      ['2024-12-31', 'REGULARIZACION', []],
      ['2024-12-31', 'CIERRE', [['100', 10000, 0], ['572', 0, 10000]]],
    ]);
    expect(await deshacerCierreEjercicio(E, 2024)).toMatchObject({ anulados: 2, mesesBloqueados: 0 });
  });
});
