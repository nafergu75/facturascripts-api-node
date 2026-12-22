/**
 * FIS-04 con la BD: una factura de gasto con lineas al 50 % de IVA deducible se
 * guarda con su porcentaje, el asiento lleva a la 472 solo la parte deducible
 * (la otra es gasto), el 303 deduce lo mismo al centimo con la base de la parte
 * deducible (manual de IVA 2026 de la AEAT; el resto de la base va en la [232]
 * del 390) y el libro de recibidas (base y cuota enteras) avisa del IVA no
 * deducible que llevan sus cuotas. Un abono por
 * diferencias sin porcentaje hereda el de la original.
 *
 * Necesita MySQL (en GitHub Actions lo levanta el workflow de tests).
 */
import { describe, it, expect, beforeAll } from '@jest/globals';
import { prisma } from '../config/database';
import { proveedoresService } from '../services/proveedores.service';
import { registrarGasto } from '../services/expense-invoices.service';
import { asegurarPlanContableEmpresa } from '../services/chart-of-accounts.service';
import { calcularModelo303 } from '../services/impuestosCalculo.service';
import { taxDocumentsService } from '../services/tax-documents.service';
import { periodoFiscal } from '../services/nominas/fiscal';
import { aCentimos } from '../utils/money';
import { controlCif } from '../utils/nif';
import { AVISO_DEDUCIBLE_NO_ESTABLECIDA, TEXTO_SUSTITUCION_DEDUCIBLE } from '../schemas/factura-gasto.schemas';

const SUFIJO = Date.now();
let n = 0;
function cif(): string {
  const siete = String(1000000 + ((SUFIJO + n++ * 7919) % 8999999)).slice(0, 7);
  return `B${siete}${controlCif(siete).cifra}`;
}

async function empresa(nombre: string): Promise<string> {
  const id = `ivand-${nombre}-${SUFIJO}`;
  await prisma.company.create({ data: { id, name: `IVA no deducible ${nombre} SL`, fsBaseUrl: 'http://localhost', fsApiKeyEnc: 'k' } });
  await prisma.legalConfig.create({ data: { companyId: id, denominacion: `IVA no deducible ${nombre} SL`, nif: cif() } });
  await asegurarPlanContableEmpresa(id);
  return id;
}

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

async function saldo472(companyId: string): Promise<number> {
  const ls = await prisma.journalEntryLine.findMany({
    where: { companyId, accountCode: { startsWith: '472' }, entry: { estado: 'POSTED', fecha: { gte: new Date('2027-01-01'), lte: new Date('2027-03-31T23:59:59Z') } } },
    select: { debe: true, haber: true },
  });
  return ls.reduce((a, l) => a + aCentimos(Number(l.debe)) - aCentimos(Number(l.haber)), 0) / 100;
}

describe('IVA no deducible por línea con la BD (FIS-04)', () => {
  let E: string;
  let nacional: string;

  beforeAll(async () => {
    E = await empresa('a');
    nacional = (await proveedoresService.create(E, { nombreFiscal: 'Renting Turia SL', nifCif: cif() })).id;
  });

  it('se guarda el %, el asiento y el 303 deducen lo mismo (base deducible en [28]), el libro lleva base y cuota enteras y lo avisa', async () => {
    const r = await registrarGasto(
      E,
      {
        proveedor: { id: nacional },
        numeroFacturaProveedor: 'R-001',
        fechaEmision: '2027-02-10',
        tipoGasto: 'COMPRA',
        lineas: [
          { descripcion: 'Renting turismo', cantidad: 1, precioUnitario: 1000, tipoIva: 21, porcentajeDeducible: 50 },
          { descripcion: 'Material', cantidad: 1, precioUnitario: 300, tipoIva: 21 },
        ],
      },
      { contabilizar: 'POSTED' },
    );
    expect(r.factura.lineas.map((l: { porcentajeDeducible: number }) => l.porcentajeDeducible)).toEqual([50, 100]);
    expect(await lados(r.asientoId)).toEqual({ '600': [1405, 0], '472': [168, 0], '400': [0, 1573] });
    const m = await calcularModelo303(E, periodoFiscal(2027, '1T'));
    expect([m.casillasOficiales?.['28'], m.casillasOficiales?.['29']]).toEqual([800, 168]);
    expect(await saldo472(E)).toBe(168);
    const libro = await taxDocumentsService.obtenerLibroIVARecibidas(E, 'Q1-2027');
    expect(libro).toMatchObject({ totalBases: 1300, totalCuotas: 273, noDeducible: 105 });
    expect(libro.nota).toBe('Las cuotas incluyen 105,00 € de IVA no deducible: no está en la 472 ni en el 303.');

    // Abono por diferencias sin porcentaje de esta factura (líneas al 50 y al 100 %): 100 y el aviso.
    const abono = await registrarGasto(
      E,
      {
        proveedor: { id: nacional },
        numeroFacturaProveedor: 'R-001-A',
        fechaEmision: '2027-02-20',
        tipoGasto: 'COMPRA',
        lineas: [{ descripcion: 'Devolución material', cantidad: 1, precioUnitario: -100, tipoIva: 21, cuenta: '608' }],
        rectificativa: { tipo: 'I', causa: 'DEVOLUCION', originales: [{ id: r.factura.id }] },
      },
      { contabilizar: 'POSTED' },
    );
    expect(abono.factura.lineas[0].porcentajeDeducible).toBe(100);
    expect(abono.factura.avisos).toContain('Comprueba el IVA deducible de las líneas: la factura que rectificas tiene líneas con distinto porcentaje.');
  });

  it('un abono sin porcentaje de una factura con todas sus líneas al 50 % hereda el 50 %', async () => {
    const r = await registrarGasto(
      E,
      {
        proveedor: { id: nacional },
        numeroFacturaProveedor: 'R-002',
        fechaEmision: '2027-02-11',
        tipoGasto: 'COMPRA',
        lineas: [{ descripcion: 'Renting turismo', cantidad: 1, precioUnitario: 200, tipoIva: 21, porcentajeDeducible: 50 }],
      },
      { contabilizar: 'POSTED' },
    );
    const abono = await registrarGasto(
      E,
      {
        proveedor: { id: nacional },
        numeroFacturaProveedor: 'R-002-A',
        fechaEmision: '2027-02-21',
        tipoGasto: 'COMPRA',
        lineas: [{ descripcion: 'Descuento', cantidad: 1, precioUnitario: -10.05, tipoIva: 21 }],
        rectificativa: { tipo: 'I', causa: 'DESCUENTO', originales: [{ id: r.factura.id }] },
      },
      { contabilizar: 'POSTED' },
    );
    expect(abono.factura.lineas[0].porcentajeDeducible).toBe(50);
    // -10,05 y -2,11 de cuota: a la 472 solo -1,06; el gasto, -10,05 - 1,05.
    expect(await lados(abono.asientoId)).toEqual({ '400': [12.16, 0], '472': [0, 1.06], '600': [0, 11.1] });
    // En el 303, [40] con la base deducible y [41] con la cuota deducible: este abono (-5,03 / -1,06)
    // más el de la prueba anterior (-100 / -21, al 100 %).
    const m = await calcularModelo303(E, periodoFiscal(2027, '1T'));
    expect([m.casillasOficiales?.['40'], m.casillasOficiales?.['41']]).toEqual([-105.03, -22.06]);
  });

  it('rev:FIS-04 (3): por sustitución con la original en la app, una corregida con % mezclados con la original da 400', async () => {
    const o = await registrarGasto(
      E,
      {
        proveedor: { id: nacional },
        numeroFacturaProveedor: 'R-003',
        fechaEmision: '2027-02-12',
        tipoGasto: 'COMPRA',
        lineas: [{ descripcion: 'Renting turismo', cantidad: 1, precioUnitario: 500, tipoIva: 21, porcentajeDeducible: 50 }],
      },
      { contabilizar: 'POSTED' },
    );
    const sustitucion = (lineas: Array<Record<string, unknown>>) => ({
      proveedor: { id: nacional },
      numeroFacturaProveedor: 'R-003-C',
      fechaEmision: '2027-02-22',
      tipoGasto: 'COMPRA',
      rectificativa: { tipo: 'S', causa: 'ANULACION_PRECIO', originales: [{ id: o.factura.id }], corregida: { lineas } },
    });
    const turismo = { descripcion: 'Renting turismo', cantidad: 1, precioUnitario: 400, tipoIva: 21 };
    await expect(
      registrarGasto(E, sustitucion([{ ...turismo, porcentajeDeducible: 50 }, { ...turismo, precioUnitario: 50, porcentajeDeducible: 100 }]), { contabilizar: 'POSTED' }),
    ).rejects.toMatchObject({ message: TEXTO_SUSTITUCION_DEDUCIBLE });
    // Sin % en la corregida: la diferencia hereda el 50 % de la original.
    const r = await registrarGasto(E, sustitucion([turismo]), { contabilizar: 'POSTED' });
    expect(r.factura.lineas.map((l: { porcentajeDeducible: number }) => l.porcentajeDeducible)).toEqual([50]);
  });

  it('rev:FIS-04 (2): empresa no establecida, sustitución con la original en la app y % en la corregida: 100 y el aviso, no 400', async () => {
    const EX = `ivand-us-${SUFIJO}`;
    await prisma.company.create({ data: { id: EX, name: 'IVA no deducible Inc', fsBaseUrl: 'http://localhost', fsApiKeyEnc: 'k' } });
    await prisma.legalConfig.create({ data: { companyId: EX, denominacion: 'IVA no deducible Inc', nif: '12-3456789', pais: 'US' } });
    await asegurarPlanContableEmpresa(EX);
    const sup = (await proveedoresService.create(EX, { nombreFiscal: 'Renting Turia SL', nifCif: cif() })).id;
    const o = await registrarGasto(
      EX,
      {
        proveedor: { id: sup },
        numeroFacturaProveedor: 'US-1',
        fechaEmision: '2027-02-10',
        tipoGasto: 'COMPRA',
        lineas: [{ descripcion: 'Renting turismo', cantidad: 1, precioUnitario: 500, tipoIva: 0, tipoRetencion: 0 }],
      },
      { contabilizar: 'POSTED' },
    );
    const r = await registrarGasto(
      EX,
      {
        proveedor: { id: sup },
        numeroFacturaProveedor: 'US-1-C',
        fechaEmision: '2027-02-20',
        tipoGasto: 'COMPRA',
        rectificativa: {
          tipo: 'S',
          causa: 'ANULACION_PRECIO',
          originales: [{ id: o.factura.id }],
          corregida: { lineas: [{ descripcion: 'Renting turismo', cantidad: 1, precioUnitario: 400, tipoIva: 0, tipoRetencion: 0, porcentajeDeducible: 50 }] },
        },
      },
      { contabilizar: 'POSTED' },
    );
    expect(r.factura.lineas.map((l: { porcentajeDeducible: number }) => l.porcentajeDeducible)).toEqual([100]);
    expect(r.factura.avisos).toContain(AVISO_DEDUCIBLE_NO_ESTABLECIDA);
  });

  it('intracomunitaria al 50 %: 477 entera, 472 la mitad y la nota del libro lo dice', async () => {
    const E2 = await empresa('b');
    const de = (await proveedoresService.create(E2, { nombreFiscal: 'Müller GmbH', nifCif: 'DE123456789', pais: 'DE' })).id;
    const r = await registrarGasto(
      E2,
      {
        proveedor: { id: de },
        numeroFacturaProveedor: 'DE-1',
        fechaEmision: '2027-02-10',
        tipoGasto: 'COMPRA',
        lineas: [{ descripcion: 'Género', cantidad: 1, precioUnitario: 1000, tipoIva: 0, porcentajeDeducible: 50 }],
      },
      { contabilizar: 'POSTED' },
    );
    expect(await lados(r.asientoId)).toEqual({ '600': [1105, 0], '472': [105, 0], '477': [0, 210], '400': [0, 1000] });
    const m = await calcularModelo303(E2, periodoFiscal(2027, '1T'));
    expect([m.casillasOficiales?.['10'], m.casillasOficiales?.['11'], m.casillasOficiales?.['36'], m.casillasOficiales?.['37']]).toEqual([1000, 210, 500, 105]);
    const libro = await taxDocumentsService.obtenerLibroIVARecibidas(E2, 'Q1-2027');
    // FIS-13: la fila lleva la cuota autoliquidada entera; la nota, la parte no deducible.
    expect(libro).toMatchObject({ totalCuotas: 210, autoliquidado: 210, autoliquidadoEnFilas: 210 });
    expect(libro.nota).toBe(
      'Del IVA autoliquidado, 105,00 € no es deducible: está en la 477 y en el IVA devengado del 303, pero no en la 472 ni en el IVA deducible del 303.',
    );
  });
});
