/**
 * Asiento de una adquisicion intracomunitaria: el 303 y el 390 autoliquidan su
 * IVA ([10]/[11] y [36]/[37]) y el asiento tiene que llevarlo tambien, con la
 * 472 al debe y la 477 al haber por la cuota autoliquidada (PGC). Asi el mayor
 * de la 472 y de la 477 cuadra con los modelos, tambien al corregir la factura
 * y al anularla (con el periodo abierto o con contraasiento).
 *
 * Necesita MySQL (en GitHub Actions lo levanta el workflow de tests).
 */
import { describe, it, expect, beforeAll } from '@jest/globals';
import { prisma } from '../config/database';
import { proveedoresService } from '../services/proveedores.service';
import { anularGasto, editarGasto, registrarGasto } from '../services/expense-invoices.service';
import { asegurarPlanContableEmpresa } from '../services/chart-of-accounts.service';
import { calcularModelo303, calcularModelo347 } from '../services/impuestosCalculo.service';
import { taxDocumentsService } from '../services/tax-documents.service';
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
  const id = `autoliq-${nombre}-${SUFIJO}`;
  await prisma.company.create({ data: { id, name: `Autoliquidación ${nombre} SL`, fsBaseUrl: 'http://localhost', fsApiKeyEnc: 'k' } });
  await prisma.legalConfig.create({ data: { companyId: id, denominacion: `Autoliquidación ${nombre} SL`, nif: cif() } });
  await asegurarPlanContableEmpresa(id);
  return id;
}

const compra = (supplierId: string, numero: string, fecha: string, lineas: Array<Record<string, unknown>>) => ({
  proveedor: { id: supplierId },
  numeroFacturaProveedor: numero,
  fechaEmision: fecha,
  tipoGasto: 'COMPRA',
  lineas,
});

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

/** Saldo (debe - haber) de las cuentas que empiezan por `prefijo` en asientos POSTED entre dos fechas. */
async function saldo(companyId: string, prefijo: string, desde: string, hasta: string): Promise<number> {
  const ls = await prisma.journalEntryLine.findMany({
    where: { companyId, accountCode: { startsWith: prefijo }, entry: { estado: 'POSTED', fecha: { gte: new Date(desde), lte: new Date(`${hasta}T23:59:59Z`) } } },
    select: { debe: true, haber: true },
  });
  return ls.reduce((a, l) => a + aCentimos(Number(l.debe)) - aCentimos(Number(l.haber)), 0) / 100;
}

describe('asiento de una adquisición intracomunitaria', () => {
  let E: string;
  let italiano: string;
  let nacional: string;

  beforeAll(async () => {
    E = await empresa('intra');
    italiano = (await proveedoresService.create(E, { nombreFiscal: 'Rossi SpA', nifCif: 'IT12345678901', pais: 'IT' })).id;
    nacional = (await proveedoresService.create(E, { nombreFiscal: 'Mayorista Turia SL', nifCif: cif() })).id;
  });

  it('lleva la 472 al debe y la 477 al haber por la cuota autoliquidada, y el mayor cuadra con el 303', async () => {
    const r = await registrarGasto(
      E,
      compra(italiano, 'IT-001', '2027-02-10', [
        { descripcion: 'Género', cantidad: 1, precioUnitario: 1000, tipoIva: 0 },
        { descripcion: 'Portes', cantidad: 1, precioUnitario: 100.05, tipoIva: 0 },
      ]),
      { contabilizar: 'POSTED' },
    );
    // 1000 al 21 % = 210,00; 100,05 al 21 % = 21,01 (por linea, como el 303).
    expect(await lados(r.asientoId)).toEqual({
      '600': [1100.05, 0],
      '472': [231.01, 0],
      '477': [0, 231.01],
      '400': [0, 1100.05],
    });
    const m = await calcularModelo303(E, periodoFiscal(2027, '1T'));
    expect(m.casillasOficiales?.['11']).toBe(231.01);
    expect(m.casillasOficiales?.['37']).toBe(231.01);
    expect(await saldo(E, '472', '2027-01-01', '2027-03-31')).toBe(231.01);
    expect(await saldo(E, '477', '2027-01-01', '2027-03-31')).toBe(-231.01);
    // El libro de recibidas lleva la fila al 0 % y da aparte el IVA autoliquidado (el que falta para cuadrar con la 472).
    const libro = await taxDocumentsService.obtenerLibroIVARecibidas(E, 'Q1-2027');
    expect(libro).toMatchObject({ totalCuotas: 0, autoliquidado: 231.01 });
    expect(libro.nota).toBe('Las cuotas no incluyen 231,01 € de IVA autoliquidado (adquisiciones intracomunitarias e inversión del sujeto pasivo): está en la 472 (y en la 477) y en el 303.');
  });

  it('una compra nacional no lleva autoliquidación', async () => {
    const r = await registrarGasto(E, compra(nacional, 'N-001', '2027-02-11', [{ descripcion: 'Género', cantidad: 1, precioUnitario: 100, tipoIva: 21 }]), {
      contabilizar: 'POSTED',
    });
    expect(await lados(r.asientoId)).toEqual({ '600': [100, 0], '472': [21, 0], '400': [0, 121] });
  });

  it('al corregirla, el asiento nuevo vuelve a llevar la autoliquidación', async () => {
    const r = await registrarGasto(E, compra(italiano, 'IT-002', '2027-04-10', [{ descripcion: 'Género', cantidad: 1, precioUnitario: 500, tipoIva: 0 }]), {
      contabilizar: 'POSTED',
    });
    await editarGasto(E, r.factura.id, compra(italiano, 'IT-002', '2027-04-10', [{ descripcion: 'Género', cantidad: 1, precioUnitario: 800, tipoIva: 0 }]));
    const vigente = await prisma.journalEntry.findFirstOrThrow({ where: { companyId: E, invoiceId: r.factura.id, estado: 'POSTED' } });
    expect(await lados(vigente.id)).toEqual({ '600': [800, 0], '472': [168, 0], '477': [0, 168], '400': [0, 800] });
    const m = await calcularModelo303(E, periodoFiscal(2027, '2T'));
    expect(m.casillasOficiales?.['11']).toBe(168);
    expect(await saldo(E, '477', '2027-04-01', '2027-06-30')).toBe(-168);
  });

  it('al anularla con el 303 presentado, el contraasiento devuelve también la 477', async () => {
    const r = await registrarGasto(E, compra(italiano, 'IT-003', '2027-07-05', [{ descripcion: 'Género', cantidad: 1, precioUnitario: 300, tipoIva: 0 }]), {
      contabilizar: 'POSTED',
    });
    await prisma.modeloImpuesto.create({
      data: { companyId: E, codigo: '303', ejercicio: 2027, periodo: '3T', estado: 'presentado' },
    });
    const a = await anularGasto(E, r.factura.id, { motivo: 'Mercancía no recibida', fecha: '2027-10-05' });
    expect(a.contraasiento).toBe(true);
    expect(await lados(a.asientoAnulacionId!)).toEqual({ '600': [0, 300], '472': [0, 63], '477': [63, 0], '400': [300, 0] });
    const m = await calcularModelo303(E, periodoFiscal(2027, '4T'));
    // La anulacion resta el autodevengo en [14]/[15] y el deducible en [40]/[41].
    expect(m.casillasOficiales?.['15']).toBe(-63);
    expect(m.casillasOficiales?.['41']).toBe(-63);
    expect(await saldo(E, '477', '2027-10-01', '2027-12-31')).toBe(63);
    expect(await saldo(E, '472', '2027-10-01', '2027-12-31')).toBe(-63);
  });
});

/**
 * FIS-02 / MC-04: compra con inversion del sujeto pasivo (art. 84.Uno.2.o LIVA).
 * El proveedor no cobra IVA (lineas al 0 %) y la empresa lo autoliquida al tipo
 * marcado: 472 al debe y 477 al haber, [12]/[13] y [28]/[29] del 303.
 */
describe('asiento de una compra con inversión del sujeto pasivo', () => {
  let E: string;
  let usa: string;
  let nacional: string;
  let italiano: string;
  let alemanAntiguo: string;
  const servicio = (supplierId: string, numero: string, fecha: string, lineas: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}) => ({
    ...compra(supplierId, numero, fecha, lineas),
    tipoGasto: 'SERVICIO_PROFESIONAL',
    ...extra,
  });
  const linea = (precio: number, tipoIva = 0) => ({ descripcion: 'Licencia de software', cantidad: 1, precioUnitario: precio, tipoIva });

  beforeAll(async () => {
    E = await empresa('isp');
    usa = (await proveedoresService.create(E, { nombreFiscal: 'Acme Inc', nifCif: '123456789', pais: 'US' })).id;
    nacional = (await proveedoresService.create(E, { nombreFiscal: 'Reformas Turia SL', nifCif: cif() })).id;
    italiano = (await proveedoresService.create(E, { nombreFiscal: 'Rossi SpA', nifCif: 'IT12345678901', pais: 'IT' })).id;
    alemanAntiguo = (await proveedoresService.create(E, { nombreFiscal: 'Müller GmbH', nifCif: 'DE123456789', pais: 'DE' })).id;
  });

  it('servicio de fuera de la UE al 21 %: 472 y 477 por la cuota, [12]/[13] y [28]/[29], y la ficha la devuelve', async () => {
    const r = await registrarGasto(E, servicio(usa, 'US-001', '2027-02-10', [linea(1000)], { tipoIvaIsp: 21 }), { contabilizar: 'POSTED' });
    expect(r.factura.tipoIvaIsp).toBe(21);
    expect(await lados(r.asientoId)).toEqual({ '623': [1000, 0], '472': [210, 0], '477': [0, 210], '410': [0, 1000] });
    const m = await calcularModelo303(E, periodoFiscal(2027, '1T'));
    expect(m.casillasOficiales).toMatchObject({ '12': 1000, '13': 210, '28': 1000, '29': 210, '27': 210, '45': 210, '46': 0 });
    expect((m.advertencias ?? []).some((a) => a.includes('fuera de la UE'))).toBe(false);
    expect(await saldo(E, '472', '2027-01-01', '2027-03-31')).toBe(210);
    expect(await saldo(E, '477', '2027-01-01', '2027-03-31')).toBe(-210);
    const libro = await taxDocumentsService.obtenerLibroIVARecibidas(E, 'Q1-2027');
    expect(libro).toMatchObject({ totalCuotas: 0, autoliquidado: 210 });
  });

  it('la cuota se redondea por línea, igual en el asiento y en el 303', async () => {
    const r = await registrarGasto(E, servicio(usa, 'US-002', '2027-04-10', [linea(1000), linea(100.05)], { tipoIvaIsp: 21 }), { contabilizar: 'POSTED' });
    expect(await lados(r.asientoId)).toMatchObject({ '472': [231.01, 0], '477': [0, 231.01] });
    const m = await calcularModelo303(E, periodoFiscal(2027, '2T'));
    expect(m.casillasOficiales).toMatchObject({ '12': 1100.05, '13': 231.01 });
  });

  it('inversión del sujeto pasivo nacional al 10 %; el 347 la separa y sin cuota', async () => {
    const r = await registrarGasto(E, { ...compra(nacional, 'N-ISP', '2027-07-10', [linea(2000)]), tipoIvaIsp: 10 }, { contabilizar: 'POSTED' });
    expect(await lados(r.asientoId)).toEqual({ '600': [2000, 0], '472': [200, 0], '477': [0, 200], '400': [0, 2000] });
    const m = await calcularModelo303(E, periodoFiscal(2027, '3T'));
    expect(m.casillasOficiales).toMatchObject({ '12': 2000, '13': 200, '28': 2000, '29': 200 });
    await registrarGasto(E, { ...compra(nacional, 'N-ISP-2', '2027-08-10', [linea(5000)]), tipoIvaIsp: 21 }, { contabilizar: 'POSTED' });
    const m347 = await calcularModelo347(E, 2027);
    const reg = m347.operaciones.filter((o) => o.tipo === 'proveedor' && o.inversionSujetoPasivo);
    expect(reg).toHaveLength(1);
    expect(reg[0].baseAnual).toBe(7000);
  });

  it('rechazos: proveedor de la UE (también con la clasificación de 2026) y líneas con IVA', async () => {
    const campo = async (p: Promise<unknown>) => {
      const e = (await p.then(() => null, (x: unknown) => x)) as { statusCode?: number; details?: { campo?: string } } | null;
      expect(e?.statusCode).toBe(400);
      return e?.details?.campo;
    };
    expect(await campo(registrarGasto(E, servicio(italiano, 'IT-ISP', '2027-03-10', [linea(100)], { tipoIvaIsp: 21 }), { contabilizar: 'POSTED' }))).toBe('tipoIvaIsp');
    expect(await campo(registrarGasto(E, servicio(alemanAntiguo, 'DE-ISP', '2026-12-10', [linea(100)], { tipoIvaIsp: 21 }), { contabilizar: 'POSTED' }))).toBe('tipoIvaIsp');
    expect(await campo(registrarGasto(E, { ...compra(nacional, 'N-MAL', '2027-03-10', [linea(100, 21)]), tipoIvaIsp: 21 }, { contabilizar: 'POSTED' }))).toBe('lineas.0.tipoIva');
  });
});

describe('compra de fuera de la UE sin inversión del sujeto pasivo', () => {
  it('nada cambia en el asiento y el 303 avisa', async () => {
    const E = await empresa('sin-isp');
    const usa = (await proveedoresService.create(E, { nombreFiscal: 'Acme Inc', nifCif: '123456789', pais: 'US' })).id;
    const r = await registrarGasto(
      E,
      { ...compra(usa, 'US-100', '2027-02-10', [{ descripcion: 'Licencia', cantidad: 1, precioUnitario: 1000, tipoIva: 0 }]), tipoGasto: 'SERVICIO_PROFESIONAL' },
      { contabilizar: 'POSTED' },
    );
    expect(r.factura.tipoIvaIsp).toBeNull();
    expect(await lados(r.asientoId)).toEqual({ '623': [1000, 0], '410': [0, 1000] });
    const m = await calcularModelo303(E, periodoFiscal(2027, '1T'));
    expect(m.casillasOficiales?.['12'] ?? 0).toBe(0);
    expect(m.casillasOficiales?.['13'] ?? 0).toBe(0);
    expect(m.advertencias).toEqual(expect.arrayContaining([expect.stringMatching(/fuera de la UE sin IVA en la factura \(base 1\.000,00 €\).*inversión del sujeto pasivo/)]));
  });
});

describe('corregir, anular y abonar una compra con inversión del sujeto pasivo', () => {
  let E: string;
  let usa: string;
  const servicio = (numero: string, fecha: string, precio: number, extra: Record<string, unknown> = {}) => ({
    ...compra(usa, numero, fecha, [{ descripcion: 'Publicidad', cantidad: 1, precioUnitario: precio, tipoIva: 0 }]),
    tipoGasto: 'SERVICIO_PROFESIONAL',
    ...extra,
  });
  const vigente = async (facturaId: string) => (await prisma.journalEntry.findFirstOrThrow({ where: { companyId: E, invoiceId: facturaId, estado: 'POSTED' } })).id;

  beforeAll(async () => {
    E = await empresa('isp-cambios');
    usa = (await proveedoresService.create(E, { nombreFiscal: 'Acme Inc', nifCif: '123456789', pais: 'US' })).id;
  });

  it('corregir: con la marca, sin el campo (se conserva) y con null (se quita)', async () => {
    const r = await registrarGasto(E, servicio('US-500', '2027-05-10', 500, { tipoIvaIsp: 21 }), { contabilizar: 'POSTED' });
    await editarGasto(E, r.factura.id, servicio('US-500', '2027-05-10', 800, { tipoIvaIsp: 21 }));
    expect(await lados(await vigente(r.factura.id))).toEqual({ '623': [800, 0], '472': [168, 0], '477': [0, 168], '410': [0, 800] });
    const sinCampo = await editarGasto(E, r.factura.id, servicio('US-500', '2027-05-10', 800, { observaciones: 'Campaña de mayo' }));
    expect(sinCampo.tipoIvaIsp).toBe(21);
    expect(await lados(await vigente(r.factura.id))).toMatchObject({ '472': [168, 0], '477': [0, 168] });
    const quitada = await editarGasto(E, r.factura.id, servicio('US-500', '2027-05-10', 800, { tipoIvaIsp: null }));
    expect(quitada.tipoIvaIsp).toBeNull();
    expect(await lados(await vigente(r.factura.id))).toEqual({ '623': [800, 0], '410': [0, 800] });
  });

  it('anular con el 303 presentado: el contraasiento devuelve la 472 y la 477, en [14]/[15] y [40]/[41]', async () => {
    const r = await registrarGasto(E, servicio('US-300', '2027-10-05', 300, { tipoIvaIsp: 21 }), { contabilizar: 'POSTED' });
    await prisma.modeloImpuesto.create({ data: { companyId: E, codigo: '303', ejercicio: 2027, periodo: '4T', estado: 'presentado' } });
    const a = await anularGasto(E, r.factura.id, { motivo: 'Servicio no prestado', fecha: '2028-01-10' });
    expect(a.contraasiento).toBe(true);
    expect(await lados(a.asientoAnulacionId!)).toEqual({ '623': [0, 300], '472': [0, 63], '477': [63, 0], '410': [300, 0] });
    const m = await calcularModelo303(E, periodoFiscal(2028, '1T'));
    expect(m.casillasOficiales).toMatchObject({ '14': -300, '15': -63, '40': -300, '41': -63 });
  });

  it('el abono hereda la marca de la original; sobre una original sin marca no la toma del cuerpo', async () => {
    const o = await registrarGasto(E, servicio('US-1000', '2027-02-10', 1000, { tipoIvaIsp: 21 }), { contabilizar: 'POSTED' });
    const ab = await registrarGasto(
      E,
      servicio('US-1000-A', '2027-03-15', -200, { rectificativa: { tipo: 'I', causa: 'DEVOLUCION', motivo: 'Licencias devueltas', originales: [{ id: o.factura.id }] } }),
      { contabilizar: 'POSTED' },
    );
    expect(ab.factura.tipoIvaIsp).toBe(21);
    expect(await lados(ab.asientoId)).toEqual({ '623': [0, 200], '472': [0, 42], '477': [42, 0], '410': [200, 0] });
    const m = await calcularModelo303(E, periodoFiscal(2027, '1T'));
    expect(m.casillasOficiales).toMatchObject({ '14': -200, '15': -42, '40': -200, '41': -42 });

    const sinMarca = await registrarGasto(E, servicio('US-2000', '2027-03-01', 400), { contabilizar: 'POSTED' });
    const ab2 = await registrarGasto(
      E,
      servicio('US-2000-A', '2027-03-20', -100, {
        tipoIvaIsp: 21,
        rectificativa: { tipo: 'I', causa: 'DEVOLUCION', motivo: 'Licencias devueltas', originales: [{ id: sinMarca.factura.id }] },
      }),
      { contabilizar: 'POSTED' },
    );
    expect(ab2.factura.tipoIvaIsp).toBeNull();
    const l2 = await lados(ab2.asientoId);
    expect(l2['472']).toBeUndefined();
    expect(l2['477']).toBeUndefined();
  });
});

/**
 * FIS-06: la factura indica el tipo al que se autoliquida la adquisicion
 * intracomunitaria (tipoIvaIntra: 4, 10 o 21; sin el, el 21 %). Las lineas
 * siguen al 0 %: el total no cambia; la 472/477 y [11]/[37] van a ese tipo.
 */
describe('tipo de la adquisición intracomunitaria (FIS-06)', () => {
  let E: string;
  let italiano: string;
  let usa: string;
  const libros = (numero: string, fecha: string, precio: number, extra: Record<string, unknown> = {}) => ({
    ...compra(italiano, numero, fecha, [{ descripcion: 'Libros', cantidad: 1, precioUnitario: precio, tipoIva: 0 }]),
    ...extra,
  });
  const vigente = async (facturaId: string) => (await prisma.journalEntry.findFirstOrThrow({ where: { companyId: E, invoiceId: facturaId, estado: 'POSTED' } })).id;

  beforeAll(async () => {
    E = await empresa('intra-tipo');
    italiano = (await proveedoresService.create(E, { nombreFiscal: 'Rossi SpA', nifCif: 'IT12345678901', pais: 'IT' })).id;
    usa = (await proveedoresService.create(E, { nombreFiscal: 'Acme Inc', nifCif: '123456789', pais: 'US' })).id;
  });

  it('al 10 %: 472/477 por 100, la ficha lo devuelve, el total no cambia y el 303 lo lleva a [11]/[37]', async () => {
    const r = await registrarGasto(E, libros('IT-010', '2027-05-12', 1000, { tipoIvaIntra: 10 }), { contabilizar: 'POSTED' });
    expect(r.factura.tipoIvaIntra).toBe(10);
    expect(Number(r.factura.totalFactura)).toBe(1000);
    expect(await lados(r.asientoId)).toEqual({ '600': [1000, 0], '472': [100, 0], '477': [0, 100], '400': [0, 1000] });
    const m = await calcularModelo303(E, periodoFiscal(2027, '2T'));
    expect(m.casillasOficiales).toMatchObject({ '10': 1000, '11': 100, '36': 1000, '37': 100 });
    expect((m.advertencias ?? []).some((a) => /sin IVA en la factura/.test(a))).toBe(false);
  });

  it('corregir: sin el campo se conserva; con null vuelve al 21 %', async () => {
    const r = await registrarGasto(E, libros('IT-011', '2027-08-12', 1000, { tipoIvaIntra: 10 }), { contabilizar: 'POSTED' });
    const sinCampo = await editarGasto(E, r.factura.id, libros('IT-011', '2027-08-12', 1000, { observaciones: 'Pedido de agosto' }));
    expect(sinCampo.tipoIvaIntra).toBe(10);
    expect(await lados(await vigente(r.factura.id))).toMatchObject({ '472': [100, 0], '477': [0, 100] });
    const quitado = await editarGasto(E, r.factura.id, libros('IT-011', '2027-08-12', 1000, { tipoIvaIntra: null }));
    expect(quitado.tipoIvaIntra).toBeNull();
    expect(await lados(await vigente(r.factura.id))).toMatchObject({ '472': [210, 0], '477': [0, 210] });
  });

  it('el abono de una factura al 10 % hereda el tipo', async () => {
    const o = await registrarGasto(E, libros('IT-012', '2027-10-05', 1000, { tipoIvaIntra: 10 }), { contabilizar: 'POSTED' });
    const ab = await registrarGasto(
      E,
      libros('IT-012-A', '2027-10-20', -200, { rectificativa: { tipo: 'I', causa: 'DEVOLUCION', motivo: 'Libros devueltos', originales: [{ id: o.factura.id }] } }),
      { contabilizar: 'POSTED' },
    );
    expect(ab.factura.tipoIvaIntra).toBe(10);
    expect(await lados(ab.asientoId)).toMatchObject({ '472': [0, 20], '477': [20, 0] });
  });

  it('rechazos: proveedor de fuera de la UE; al cambiar a uno de fuera sin el campo, se quita', async () => {
    const e = await registrarGasto(E, { ...compra(usa, 'US-010', '2027-05-12', [{ descripcion: 'Libros', cantidad: 1, precioUnitario: 100, tipoIva: 0 }]), tipoIvaIntra: 10 }, { contabilizar: 'POSTED' }).then(
      () => null,
      (x: unknown) => x as { statusCode?: number; details?: { campo?: string } },
    );
    expect(e?.statusCode).toBe(400);
    expect(e?.details?.campo).toBe('tipoIvaIntra');
    // Corregir una al 10 % cambiando el proveedor a uno de EE. UU. sin mandar el campo: se quita (no se guarda un tipo que se ignoraría).
    const r = await registrarGasto(E, libros('IT-013', '2027-05-20', 300, { tipoIvaIntra: 10 }), { contabilizar: 'POSTED' });
    const cambiada = await editarGasto(E, r.factura.id, compra(usa, 'IT-013', '2027-05-20', [{ descripcion: 'Libros', cantidad: 1, precioUnitario: 300, tipoIva: 0 }]));
    expect(cambiada.tipoIvaIntra).toBeNull();
  });
});
