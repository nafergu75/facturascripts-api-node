/**
 * FIS-05 de extremo a extremo: una compra de 2026 a un proveedor de la UE dado
 * de alta en la app (pais en ISO-2, 'DE') es una adquisicion intracomunitaria,
 * igual que la de una ficha antigua en ISO-3 ('DEU'): va al 303 ([10]/[11] y
 * [36]/[37]), al asiento (472/477) y al 349. En el 349 de antes de 2027 la
 * ficha ISO-2 lleva A o I como desde 2027 (la ISO-3 sigue con A) y el borrador
 * avisa de que esas compras antes no salian.
 *
 * Necesita MySQL.
 */
import { describe, it, expect, beforeAll } from '@jest/globals';
import { prisma } from '../config/database';
import { proveedoresService } from '../services/proveedores.service';
import { registrarGasto } from '../services/expense-invoices.service';
import { asegurarPlanContableEmpresa } from '../services/chart-of-accounts.service';
import { AVISO_303_RECUPERADAS_ISO2, AVISO_349_RECUPERADAS_ISO2, calcularModelo303 } from '../services/impuestosCalculo.service';
import { calcularBorrador349 } from '../services/borradoresAeat/borrador349.service';
import { periodoFiscal } from '../services/nominas/fiscal';
import { aCentimos } from '../utils/money';
import { controlCif } from '../utils/nif';

const SUFIJO = Date.now();
const siete = String(1000000 + (SUFIJO % 8999999)).slice(0, 7);
const E = `intra-iso2-${SUFIJO}`;
let muller = '';
let schmidt = '';

const gasto = (supplierId: string, numero: string, fecha: string, precio: number, tipoGasto = 'COMPRA') => ({
  proveedor: { id: supplierId },
  numeroFacturaProveedor: numero,
  fechaEmision: fecha,
  tipoGasto,
  lineas: [{ descripcion: 'Mercancía', cantidad: 1, precioUnitario: precio, tipoIva: 0 }],
});

async function lados(asientoId: string) {
  const ls = await prisma.journalEntryLine.findMany({ where: { entryId: asientoId } });
  const c: Record<string, [number, number]> = {};
  for (const l of ls) {
    const k = l.accountCode.slice(0, 3);
    const [d, h] = c[k] ?? [0, 0];
    c[k] = [d + aCentimos(Number(l.debe)), h + aCentimos(Number(l.haber))];
  }
  return Object.fromEntries(Object.entries(c).map(([k, [d, h]]) => [k, [d / 100, h / 100]]));
}

const operadores = async (ejercicio: number, periodo: string) => {
  const b = await calcularBorrador349(E, ejercicio, periodo);
  return { b, ops: b.entrada.operadores.map((o) => [o.clave, o.nombre, o.base, o.pais ?? null]) };
};

beforeAll(async () => {
  await prisma.company.create({ data: { id: E, name: 'Intra ISO2 SL', fsBaseUrl: 'http://localhost', fsApiKeyEnc: 'k' } });
  await prisma.legalConfig.create({ data: { companyId: E, denominacion: 'Intra ISO2 SL', nif: `B${siete}${controlCif(siete).cifra}` } });
  await asegurarPlanContableEmpresa(E);
  muller = (await proveedoresService.create(E, { nombreFiscal: 'Müller GmbH', nifCif: 'DE123456789', pais: 'DE' })).id;
  schmidt = (await prisma.supplier.create({ data: { companyId: E, nombreFiscal: 'Schmidt AG', nifCif: 'DE987654321', pais: 'DEU' } })).id;
});

describe('compras de 2026 a proveedores de la UE con el país en dos letras (FIS-05)', () => {
  let de1 = '';

  it('la ficha ISO-2 cuenta como la ISO-3: [10]/[11] y [36]/[37] del 4T-2026, con aviso', async () => {
    const r1 = await registrarGasto(E, gasto(muller, 'DE-1', '2026-11-15', 2000), { contabilizar: 'POSTED' });
    de1 = r1.asientoId;
    await registrarGasto(E, gasto(schmidt, 'DE-2', '2026-11-20', 700), { contabilizar: 'POSTED' });
    const m = await calcularModelo303(E, periodoFiscal(2026, '4T'));
    expect(m.casillasOficiales).toMatchObject({ '10': 2700, '11': 567, '36': 2700, '37': 567 });
    expect(m.advertencias).toContain(AVISO_303_RECUPERADAS_ISO2);
  });

  it('el asiento de la compra a la ficha ISO-2 lleva la autoliquidación (472/477)', async () => {
    expect(await lados(de1)).toEqual({ '600': [2000, 0], '472': [420, 0], '477': [0, 420], '400': [0, 2000] });
  });

  it('el 349 del 4T-2026 lleva los dos proveedores con clave A, y avisa', async () => {
    const { b, ops } = await operadores(2026, '4T');
    expect(ops).toEqual(
      expect.arrayContaining([
        ['A', 'Müller GmbH', 2000, 'DE'],
        ['A', 'Schmidt AG', 700, null],
      ]),
    );
    expect(ops).toHaveLength(2);
    expect(b.avisos).toContain(AVISO_349_RECUPERADAS_ISO2);
  });

  it('un servicio de la ficha ISO-2 va con clave I; el de la ficha ISO-3 sigue con A (lo de siempre)', async () => {
    await registrarGasto(E, gasto(muller, 'DE-S1', '2026-12-01', 300, 'SERVICIO_PROFESIONAL'), { contabilizar: 'POSTED' });
    await registrarGasto(E, gasto(schmidt, 'DE-S2', '2026-12-02', 150, 'SERVICIO_PROFESIONAL'), { contabilizar: 'POSTED' });
    const { ops } = await operadores(2026, '4T');
    expect(ops).toEqual(
      expect.arrayContaining([
        ['A', 'Müller GmbH', 2000, 'DE'],
        ['I', 'Müller GmbH', 300, 'DE'],
        ['A', 'Schmidt AG', 850, null],
      ]),
    );
    expect(ops).toHaveLength(3);
  });

  it('desde 2027 no hay aviso (la regla de siempre ya es la de 2027)', async () => {
    await registrarGasto(E, gasto(muller, 'DE-3', '2027-02-10', 500), { contabilizar: 'POSTED' });
    const { b, ops } = await operadores(2027, '1T');
    expect(ops).toEqual([['A', 'Müller GmbH', 500, 'DE']]);
    expect(b.avisos).not.toContain(AVISO_349_RECUPERADAS_ISO2);
    expect((await calcularModelo303(E, periodoFiscal(2027, '1T'))).advertencias).not.toContain(AVISO_303_RECUPERADAS_ISO2);
  });
});
