/**
 * FIS-06 en servicios: un servicio de un proveedor de otro pais de la UE (art.
 * 84.Uno.2.o y 69 LIVA) se autoliquida igual que una adquisicion de bienes, al
 * tipo que indica la factura (tipoIvaIntra: 4, 10 o 21; sin el, el 21 %).
 * Las lineas siguen al 0 %: el total no cambia; la 472/477, [10]/[11] y
 * [36]/[37] del 303 y las casillas de servicios del 390 van a ese tipo.
 *
 * Necesita MySQL (en GitHub Actions lo levanta el workflow de tests).
 */
import { describe, it, expect, beforeAll } from '@jest/globals';
import { prisma } from '../config/database';
import { proveedoresService } from '../services/proveedores.service';
import { registrarGasto } from '../services/expense-invoices.service';
import { asegurarPlanContableEmpresa } from '../services/chart-of-accounts.service';
import { calcularModelo303 } from '../services/impuestosCalculo.service';
import { borrador390 } from '../services/borradoresAeat.service';
import { periodoFiscal } from '../services/nominas/fiscal';
import { aCentimos } from '../utils/money';
import { controlCif } from '../utils/nif';

const SUFIJO = Date.now();
let n = 0;
function cif(): string {
  const siete = String(1000000 + ((SUFIJO + n++ * 7919) % 8999999)).slice(0, 7);
  return `B${siete}${controlCif(siete).cifra}`;
}

async function empresa(nombre: string): Promise<string> {
  const id = `intra-serv-${nombre}-${SUFIJO}`;
  await prisma.company.create({ data: { id, name: `Servicios UE ${nombre} SL`, fsBaseUrl: 'http://localhost', fsApiKeyEnc: 'k' } });
  await prisma.legalConfig.create({ data: { companyId: id, denominacion: `Servicios UE ${nombre} SL`, nif: cif() } });
  await asegurarPlanContableEmpresa(id);
  return id;
}

/** Debe y haber por cuenta (prefijo de 3 cifras) de un asiento. */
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

describe('servicio de un proveedor de la UE con el tipo autoliquidado (FIS-06)', () => {
  let E: string;
  let aleman: string;
  const servicio = (numero: string, fecha: string, precio: number, extra: Record<string, unknown> = {}) => ({
    proveedor: { id: aleman },
    numeroFacturaProveedor: numero,
    fechaEmision: fecha,
    tipoGasto: 'SERVICIO_PROFESIONAL',
    lineas: [{ descripcion: 'Acceso a la plataforma', cantidad: 1, precioUnitario: precio, tipoIva: 0 }],
    ...extra,
  });

  beforeAll(async () => {
    E = await empresa('tipos');
    aleman = (await proveedoresService.create(E, { nombreFiscal: 'Schmidt Software GmbH', nifCif: 'DE123456789', pais: 'DE' })).id;
  });

  it('al 10 %: 472/477 por 100, la ficha lo guarda, el total no cambia y el 303 lo lleva a [10]/[11] y [36]/[37]', async () => {
    const r = await registrarGasto(E, servicio('DE-S-10', '2027-02-10', 1000, { tipoIvaIntra: 10 }), { contabilizar: 'POSTED' });
    expect(r.factura.tipoIvaIntra).toBe(10);
    expect(Number(r.factura.totalFactura)).toBe(1000);
    expect(await lados(r.asientoId)).toEqual({ '623': [1000, 0], '472': [100, 0], '477': [0, 100], '410': [0, 1000] });
    const m = await calcularModelo303(E, periodoFiscal(2027, '1T'));
    expect(m.casillasOficiales).toMatchObject({ '10': 1000, '11': 100, '36': 1000, '37': 100 });
    expect(m.casillasOficiales?.['12'] ?? 0).toBe(0);
    expect((m.advertencias ?? []).some((a) => /sin IVA en la factura/.test(a))).toBe(false);
  });

  it('sin indicar el tipo: al 21 % (472/477 por 420 y [10]/[11] y [36]/[37])', async () => {
    const r = await registrarGasto(E, servicio('DE-S-21', '2027-05-10', 2000), { contabilizar: 'POSTED' });
    expect(r.factura.tipoIvaIntra).toBeNull();
    expect(await lados(r.asientoId)).toEqual({ '623': [2000, 0], '472': [420, 0], '477': [0, 420], '410': [0, 2000] });
    const m = await calcularModelo303(E, periodoFiscal(2027, '2T'));
    expect(m.casillasOficiales).toMatchObject({ '10': 2000, '11': 420, '36': 2000, '37': 420 });
  });

  it('390: el servicio al 10 % va a [547]/[548] y [635]/[636]; el del 21 %, a [551]/[552] y [637]/[638]; nada en bienes', async () => {
    const b = await borrador390(E, 2027);
    expect(b.casillas).toMatchObject({
      '547': 1000,
      '548': 100,
      '551': 2000,
      '552': 420,
      '635': 1000,
      '636': 100,
      '637': 2000,
      '638': 420,
      '597': 3000,
      '598': 520,
    });
    // Ninguna en las casillas de adquisiciones intracomunitarias de bienes al 10 % o al 21 %.
    for (const c of ['23', '24', '25', '26', '627', '628', '629', '630']) expect(Number(b.casillas[c] ?? 0)).toBe(0);
  });
});
