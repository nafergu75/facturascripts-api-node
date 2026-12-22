/**
 * FIS-13: el libro de facturas recibidas anota el IVA autoliquidado de las
 * adquisiciones intracomunitarias y de la inversion del sujeto pasivo (la
 * cuota que el asiento lleva a la 472 y a la 477 y el 303 a sus casillas),
 * con su marca en tipoOperacion (AUTOLIQ_INTRACOMUNITARIA o AUTOLIQ_ISP).
 * Antes iba una fila al 0 % sin cuota y el autoliquidado solo en una nota.
 *
 * Necesita MySQL (en GitHub Actions lo levanta el workflow de tests).
 */
import { describe, it, expect, beforeAll } from '@jest/globals';
import { Prisma } from '@prisma/client';
import { prisma } from '../config/database';
import { proveedoresService } from '../services/proveedores.service';
import { anularGasto, registrarGasto } from '../services/expense-invoices.service';
import { asegurarPlanContableEmpresa } from '../services/chart-of-accounts.service';
import { taxDocumentsService } from '../services/tax-documents.service';
import { controlCif } from '../utils/nif';
import { esperarCuadre } from './ayuda-cuadre-recibidas';

const SUFIJO = Date.now();
let n = 0;
function cif(): string {
  const siete = String(1000000 + ((SUFIJO + n++ * 7919) % 8999999)).slice(0, 7);
  return `B${siete}${controlCif(siete).cifra}`;
}

async function empresa(nombre: string): Promise<string> {
  const id = `fis13-${nombre}-${SUFIJO}`;
  await prisma.company.create({ data: { id, name: `FIS-13 ${nombre} SL`, fsBaseUrl: 'http://localhost', fsApiKeyEnc: 'k' } });
  await prisma.legalConfig.create({ data: { companyId: id, denominacion: `FIS-13 ${nombre} SL`, nif: cif() } });
  await asegurarPlanContableEmpresa(id);
  return id;
}

const compra = (supplierId: string, numero: string, fecha: string, lineas: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}) => ({
  proveedor: { id: supplierId },
  numeroFacturaProveedor: numero,
  fechaEmision: fecha,
  tipoGasto: 'COMPRA',
  lineas,
  ...extra,
});
const linea = (precio: number) => ({ descripcion: 'Género', cantidad: 1, precioUnitario: precio, tipoIva: 0 });

const filas = async (companyId: string, asientoId: string) =>
  (await prisma.vATBook.findMany({ where: { companyId, asientoId }, orderBy: { tipoIva: 'asc' } })).map((v) => ({
    tipoIva: v.tipoIva,
    base: Number(v.baseImponible),
    cuota: Number(v.cuotaIva),
    tipoOperacion: v.tipoOperacion,
    observaciones: v.observaciones,
  }));

describe('FIS-13: el libro de recibidas lleva la cuota autoliquidada', () => {
  let E: string;
  let italiano: string;
  let nacional: string;

  beforeAll(async () => {
    E = await empresa('auto');
    italiano = (await proveedoresService.create(E, { nombreFiscal: 'Rossi SpA', nifCif: 'IT12345678901', pais: 'IT' })).id;
    nacional = (await proveedoresService.create(E, { nombreFiscal: 'Reformas Turia SL', nifCif: cif() })).id;
  });

  it('adquisición intracomunitaria: una fila al 21 % con la cuota autoliquidada y su marca, y el libro cuadra con la 472 y el 303', async () => {
    const r = await registrarGasto(E, compra(italiano, 'IT-001', '2027-02-10', [linea(1000), linea(100.05)]), { contabilizar: 'POSTED' });
    expect(await filas(E, r.asientoId)).toEqual([
      { tipoIva: 21, base: 1100.05, cuota: 231.01, tipoOperacion: 'AUTOLIQ_INTRACOMUNITARIA', observaciones: 'IVA autoliquidado: adquisición intracomunitaria.' },
    ]);
    const libro = await taxDocumentsService.obtenerLibroIVARecibidas(E, 'Q1-2027');
    expect(libro).toMatchObject({ totalBases: 1100.05, totalCuotas: 231.01, autoliquidado: 231.01, nota: null });
    // La cuota: libro, 472 y los dos 303 (la base del 303 de Impuestos va en [10], no en la de deducibles).
    await esperarCuadre(expect, E, 2027, 1, 231.01);
  });

  it('inversión del sujeto pasivo: la fila al tipo marcado, con la marca AUTOLIQ_ISP', async () => {
    const r = await registrarGasto(E, compra(nacional, 'N-ISP', '2027-04-10', [linea(2000)], { tipoIvaIsp: 10 }), { contabilizar: 'POSTED' });
    expect(await filas(E, r.asientoId)).toEqual([
      { tipoIva: 10, base: 2000, cuota: 200, tipoOperacion: 'AUTOLIQ_ISP', observaciones: 'IVA autoliquidado: inversión del sujeto pasivo.' },
    ]);
    const libro = await taxDocumentsService.obtenerLibroIVARecibidas(E, 'Q2-2027');
    expect(libro).toMatchObject({ totalCuotas: 200, autoliquidado: 200, nota: null });
  });

  it('anulada con contraasiento: la fila negativa conserva la marca', async () => {
    const r = await registrarGasto(E, compra(italiano, 'IT-003', '2027-07-05', [linea(300)]), { contabilizar: 'POSTED' });
    await prisma.modeloImpuesto.create({ data: { companyId: E, codigo: '303', ejercicio: 2027, periodo: '3T', estado: 'presentado' } });
    const a = await anularGasto(E, r.factura.id, { motivo: 'Mercancía no recibida', fecha: '2027-10-05' });
    expect(a.contraasiento).toBe(true);
    const neg = await filas(E, a.asientoAnulacionId!);
    expect(neg).toEqual([{ tipoIva: 21, base: -300, cuota: -63, tipoOperacion: 'AUTOLIQ_INTRACOMUNITARIA', observaciones: 'Anulación de la factura del 05/07/2027' }]);
  });

  it('el esquema tiene la clave única con tipoOperacion', () => {
    const modelo = Prisma.dmmf.datamodel.models.find((m) => m.name === 'VATBook');
    expect(modelo?.uniqueFields).toContainEqual(['companyId', 'tipoLibro', 'numeroFactura', 'tipoIva', 'tipoOperacion']);
  });
});
