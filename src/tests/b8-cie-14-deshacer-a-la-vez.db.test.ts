/**
 * B8-CIE-14: deshacer el cierre no bloqueaba la fila del ejercicio (solo lo hacia el cierre,
 * B7-E1-01). Dos «deshacer» a la vez pasaban los dos: el segundo anulaba otra vez (o nada) y
 * respondia 200, y la auditoria anotaba dos deshacer del mismo cierre.
 *
 * Ahora el deshacer bloquea la fila con FOR UPDATE, va en READ COMMITTED (en TiDB, sin eso, el
 * que espera leeria la foto del inicio de su transaccion) y, con la fila bloqueada, relee los
 * asientos de cierre: si ya no hay, 400 «El ejercicio no está cerrado.».
 *
 * En MariaDB se fija lo que se puede: el aislamiento con el que se abre la transaccion y que de
 * dos llamadas a la vez entra una sola. En TiDB no se puede probar aqui. Necesita MySQL.
 *
 * B8-CIE-14-R1: el 400 de dentro de la transaccion y el de la vista previa llevan el mismo texto.
 * Si la segunda llamada hacia su vista previa con la primera ya confirmada, la prueba pasaba sin
 * tocar el bloqueo. Ahora ninguna abre su transaccion hasta que las dos han pasado la vista
 * previa (se espia prisma.$transaction): la que pierde solo puede recibir el 400 de dentro, con
 * la fila bloqueada y los asientos releidos. No retiene ninguna conexion mientras espera, asi que
 * vale tambien con connection_limit=1 (alli la segunda espera la conexion en vez del bloqueo).
 */
import { describe, it, expect, beforeAll, jest } from '@jest/globals';
import { prisma } from '../config/database';
import { deshacerCierreEjercicio } from '../services/cierreEjercicio.service';

const SUFIJO = Date.now();
let n = 0;

async function empresaCerrada(nombre: string) {
  const companyId = `b8cie14-${nombre}-${SUFIJO}`;
  await prisma.company.create({ data: { id: companyId, name: `B8 CIE14 ${nombre} SL`, fsBaseUrl: 'http://localhost:8080', fsApiKeyEnc: 'k' } });
  await prisma.companyCierreConfig.create({ data: { companyId, exigirCuadreBancos: false, toleranciaCuadre: 0.01 } });
  const fy = await prisma.fiscalYear.create({
    data: { companyId, label: '2024', fechaInicio: '2024-01-01', fechaFin: '2024-12-31', estado: 'CLOSED', closingDate: '2024-12-31', asientosBloqueados: true },
  });
  for (const [fecha, origen] of [['2024-12-31', 'REGULARIZACION'], ['2024-12-31', 'CIERRE'], ['2025-01-01', 'APERTURA']]) {
    n += 1;
    await prisma.journalEntry.create({
      data: { companyId, fecha: new Date(`${fecha}T00:00:00Z`), numeroAsiento: `C14-${SUFIJO}-${n}`, descripcion: `${origen} 2024`, origen, estado: 'POSTED' },
    });
  }
  const cuentas = await prisma.annualAccounts.create({
    data: { companyId, fiscalYearId: fy.id, filePath: '', hash: 'h', status: 'READY', version: 1, isLatestVersion: true, dataJson: { bloqueos: [] } },
  });
  return { companyId, fyId: fy.id, cuentasId: cuentas.id };
}

describe('B8-CIE-14: deshacer el cierre bloquea la fila del ejercicio', () => {
  let a: Awaited<ReturnType<typeof empresaCerrada>>;
  let b: Awaited<ReturnType<typeof empresaCerrada>>;

  beforeAll(async () => {
    a = await empresaCerrada('a');
    b = await empresaCerrada('b');
  });

  it('abre su transaccion con READ COMMITTED', async () => {
    const espia = jest.spyOn(prisma, '$transaction');
    try {
      const r = await deshacerCierreEjercicio(a.companyId, 2024);
      expect(r.anulados).toBe(3);
      const vistos = espia.mock.calls.filter((c) => typeof c[0] === 'function').map((c) => (c[1] as { isolationLevel?: string } | undefined)?.isolationLevel);
      expect(vistos).toEqual(['ReadCommitted']);
    } finally {
      espia.mockRestore();
    }
    // Deshacer otra vez, ya abierto: 400, como siempre.
    await expect(deshacerCierreEjercicio(a.companyId, 2024)).rejects.toMatchObject({ statusCode: 400, message: 'El ejercicio no está cerrado.' });
  });

  it('dos deshacer a la vez: entra uno solo; el otro recibe 400 «no está cerrado» y nada se retira dos veces', async () => {
    // Las dos llegan a abrir su transaccion (vista previa pasada, nada confirmado) antes de que entre ninguna.
    const abrir = prisma.$transaction.bind(prisma) as (...args: unknown[]) => Promise<unknown>;
    let llegadas = 0;
    let llegadasAlEntrar = 0;
    let soltar: () => void = () => undefined;
    const lasDos = new Promise<void>((resolve) => (soltar = resolve));
    const reloj = setTimeout(soltar, 15_000); // si una no llega, la prueba falla abajo en vez de colgarse
    const espia = jest.spyOn(prisma, '$transaction').mockImplementation((async (...args: unknown[]) => {
      if (typeof args[0] === 'function') {
        llegadas += 1;
        if (llegadas === 2) soltar();
        await lasDos;
        llegadasAlEntrar = llegadas;
      }
      return abrir(...args);
    }) as never);
    let r: PromiseSettledResult<Awaited<ReturnType<typeof deshacerCierreEjercicio>>>[];
    try {
      r = await Promise.allSettled([deshacerCierreEjercicio(b.companyId, 2024), deshacerCierreEjercicio(b.companyId, 2024)]);
    } finally {
      clearTimeout(reloj);
      espia.mockRestore();
    }
    expect(llegadasAlEntrar).toBe(2);
    const bien = r.filter((x): x is PromiseFulfilledResult<Awaited<ReturnType<typeof deshacerCierreEjercicio>>> => x.status === 'fulfilled');
    const mal = r.filter((x): x is PromiseRejectedResult => x.status === 'rejected');
    expect(bien).toHaveLength(1);
    expect(mal).toHaveLength(1);
    expect(mal[0].reason).toMatchObject({ statusCode: 400, message: 'El ejercicio no está cerrado.' });
    expect(bien[0].value.anulados).toBe(3);
    expect(bien[0].value.cuentasAnualesRetiradas).toMatchObject([{ id: b.cuentasId, version: 1, estadoAnterior: 'READY' }]);

    expect(await prisma.journalEntry.count({ where: { companyId: b.companyId, estado: 'REVERSED' } })).toBe(3);
    expect(await prisma.journalEntry.count({ where: { companyId: b.companyId, estado: 'POSTED' } })).toBe(0);
    expect((await prisma.fiscalYear.findUniqueOrThrow({ where: { id: b.fyId } })).estado).toBe('OPEN');
    const cuentas = await prisma.annualAccounts.findUniqueOrThrow({ where: { id: b.cuentasId } });
    const datos = cuentas.dataJson as { bloqueos: string[]; cierreDeshecho: { estadoAnterior: string } };
    expect(cuentas.status).toBe('DRAFT');
    // El bloqueo de «se deshizo el cierre» entra una sola vez y lo que era (READY) no se pisa con DRAFT.
    expect(datos.bloqueos.filter((x) => x.startsWith('Se deshizo el cierre'))).toHaveLength(1);
    expect(datos.cierreDeshecho.estadoAnterior).toBe('READY');
  });
});
