/**
 * Bloque 7, C1 — formato de miles (PR 20, commit 3b3cc61), los cuatro formateadores a
 * los que solo se llega con datos en la base: el aviso de las cuotas a compensar del
 * 303, el de los resumenes antiguos de nominas, el de la apertura desde un balance y
 * el texto de la amortizacion. Importes de cuatro cifras: sin `useGrouping: true`
 * saldrian sin el punto («2100,00»).
 *
 * Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { randomBytes } from 'crypto';
import { prisma } from '../config/database';
import { calcularDotaciones, crearActivo } from '../services/arranque/inmovilizado.service';
import { expenseInvoicesService } from '../services/expense-invoices.service';
import { cuotasACompensar303 } from '../services/impuestosModulo.service';
import { periodoFiscal, retencionesTrabajo } from '../services/nominas/fiscal';
import { leerBalance } from '../services/puestaEnMarcha/lectorContable';
import { previsualizarApertura } from '../services/puestaEnMarcha/puestaEnMarcha.service';
import { letraNif } from '../utils/nif';
import { borrarEmpresas } from './b7-c1-limpieza';

const SUFIJO = `${Date.now()}-${randomBytes(3).toString('hex')}`;
const E = `b7c1-miles-${SUFIJO}`;
const INM = `b7c1-miles-inm-${SUFIJO}`;

beforeAll(async () => {
  // Alta en enero de 2026: el 3T no queda antes de empezar a llevar la empresa en la app.
  await prisma.company.create({ data: { id: E, createdAt: new Date('2026-01-02T10:00:00Z'), name: 'Miles Turia SL', fsBaseUrl: 'http://localhost:8080', fsApiKeyEnc: 'k' } });
  await prisma.legalConfig.create({ data: { companyId: E, denominacion: 'Miles Turia, S.L.', nif: 'B46000006', telefono: '961 23 45 67', personaContacto: 'García Pérez Ana' } });
  await prisma.company.create({ data: { id: INM, name: 'Miles Inmovilizado SL', fsBaseUrl: 'http://localhost:8080', fsApiKeyEnc: 'k' } });
}, 60_000);

afterAll(async () => {
  await borrarEmpresas([E, INM]);
}, 60_000);

describe('importes de cuatro cifras con el punto de los miles (con base de datos)', () => {
  it('303: lo que sale a compensar en el trimestre anterior', async () => {
    const proveedor = (await prisma.supplier.create({ data: { companyId: E, nombreFiscal: 'Proveedor Miles', nifCif: `30000004${letraNif(30000004)}`, cp: '46001' } })).id;
    // 3T de 2026: solo una compra de 10.000 + 2.100 de IVA -> a compensar 2.100, sin guardar.
    await expenseInvoicesService.crearGasto(
      {
        companyId: E,
        proveedor: { id: proveedor },
        numeroFacturaProveedor: 'P-3T',
        fechaEmision: '2026-08-12',
        tipoGasto: 'COMPRA',
        lineas: [{ descripcion: 'Género', cantidad: 1, precioUnitario: 10000, tipoIva: 21 }],
      } as never,
      { contabilizar: 'POSTED' },
    );
    const r = await cuotasACompensar303(E, { ejercicio: 2026, periodo: '4T' });
    expect(r).toMatchObject({ origen: 'calculado-sin-guardar', propuesta: 2100 });
    expect(r.aviso).toContain('sale a compensar 2.100,00 € y no consta guardado');
  });

  it('nóminas: dos resúmenes antiguos en el mismo mes', async () => {
    await prisma.nominaResumen.create({ data: { companyId: E, ejercicio: 2026, mes: 7, totalBruto: 9000, totalIRPF: 1500, createdAt: new Date('2026-08-01T10:00:00Z') } });
    await prisma.nominaResumen.create({ data: { companyId: E, ejercicio: 2026, mes: 7, totalBruto: 9500, totalIRPF: 2500, createdAt: new Date('2026-08-02T10:00:00Z') } });
    const t = await retencionesTrabajo(E, periodoFiscal(2026, '3T'));
    expect(t.avisos.join(' ')).toMatch(/julio de 2026 tiene 2 resúmenes antiguos de nóminas \(IRPF 1\.500,00 €, 2\.500,00 €, .*solo cuenta el último grabado \(2\.500,00 €\)/);
  });

  it('apertura desde un balance: el resultado que se lleva a la 129', async () => {
    const csv = [
      'Cuenta;Descripción;Saldo deudor;Saldo acreedor',
      '1000000000;Capital social;;3.000,00',
      '4300000001;Cliente Uno SL;1.210,00;',
      '4000000099;Proveedor nuevo SL;;500,00',
      '5720000001;Banco Demo;4.290,00;',
      '6000000000;Compras de mercaderías;1.000,00;',
      '7000000000;Ventas de mercaderías;;3.000,00',
    ].join('\n');
    const v = await previsualizarApertura(E, { lectura: leerBalance(Buffer.from(csv, 'utf8'), 'balance.csv') }, { ejercicio: 2025 });
    expect(v.pyg.resultado).toBe(2000);
    expect(v.avisos.join(' ')).toContain('Su resultado, 2.000,00 € (beneficio), se lleva a la cuenta');
  });

  it('inmovilizado: el total de la amortización calculada', async () => {
    await crearActivo(INM, { descripcion: 'Prensa', subcuentaBien: '2130000000', fechaAlta: '2027-01-01', coste: 120000, coeficiente: 10 }, 'u-b7c1');
    const r = await calcularDotaciones(INM, '2027-01', 'u-b7c1');
    expect(r.meses).toHaveLength(1);
    const total = r.meses[0].importe;
    // Un mes de 12.000 al año: algo más de 1.000 (cuatro cifras).
    expect(total).toBeGreaterThanOrEqual(1000);
    expect(total).toBeLessThan(10000);
    const [entero, decimales] = total.toFixed(2).split('.');
    expect(r.texto).toBe(`Amortización de el mes 01/2027: ${entero[0]}.${entero.slice(1)},${decimales} €. Los asientos están en borrador: apruébalos en el Motor contable.`);
  });
});
