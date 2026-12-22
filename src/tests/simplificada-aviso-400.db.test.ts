/**
 * F5-06: una factura simplificada (F2) de mas de 400 € (base mas IVA) se guarda
 * y se emite igual, pero la respuesta lleva un aviso (avisosFiscales,
 * SIMPLIFICADA_MAS_DE_400): por encima de 400 € solo vale en las actividades
 * tasadas del reglamento (hasta 3.000 €). Por encima de 3.000 € sigue el bloqueo
 * de siempre (verifactu-arreglos-previos.db.test.ts, P9).
 *
 * Necesita MySQL (en GitHub Actions lo levanta el workflow de tests).
 */
import { describe, it, expect, beforeAll } from '@jest/globals';
import { randomBytes } from 'crypto';
import { prisma } from '../config/database';
import { incomeInvoicesService, avisoSimplificadaMasDe400 } from '../services/income-invoices.service';
import { listarSeries } from '../services/series.service';
import { hoyEspana } from '../utils/fechas';

const SUFIJO = `${Date.now()}${randomBytes(3).toString('hex')}`;
const EMPRESA = `simp400-${SUFIJO}`;
let cliente = '';

const HOY = hoyEspana();
const linea = (precio = 100, tipoIva = 21) => ({ descripcion: 'Servicio', cantidad: 1, precioUnitario: precio, tipoIva });
const alta = (extra: Record<string, unknown> = {}) =>
  incomeInvoicesService.crearIngreso({ companyId: EMPRESA, customer: { id: cliente }, fechaEmision: HOY, lineas: [linea()], ...extra });
const codigos = (r: { avisosFiscales?: Array<{ codigo: string }> }) => (r.avisosFiscales ?? []).map((a) => a.codigo);
const AVISO = 'SIMPLIFICADA_MAS_DE_400';

beforeAll(async () => {
  await prisma.company.create({ data: { id: EMPRESA, name: `Empresa ${EMPRESA}`, fsBaseUrl: 'http://localhost:8080', fsApiKeyEnc: 'k' } });
  cliente = (await prisma.customer.create({ data: { companyId: EMPRESA, nombreFiscal: `Cliente ${EMPRESA}`, nifCif: 'B12345674', pais: 'ES' } })).id;
  await listarSeries(EMPRESA);
  await prisma.legalConfig.create({ data: { companyId: EMPRESA, tipoSociedad: 'SL', denominacion: 'Simplificadas SL', nif: 'B33333333' } });
});

describe('F5-06: aviso en simplificadas de más de 400 € (sin bloquear)', () => {
  it('emitida directamente: se emite y avisa', async () => {
    // 400 + 21 % = 484 € con IVA.
    const f = await alta({ tipoFactura: 'F2', lineas: [linea(400)] });
    expect(f.estadoDocumento).toBe('FINAL');
    expect(codigos(f)).toContain(AVISO);
    const aviso = f.avisosFiscales!.find((a) => a.codigo === AVISO)!;
    expect(aviso.mensaje).toMatch(/400/);
    expect(aviso.mensaje).toMatch(/484,00/);
  });

  it('guardada como borrador, al cambiarla y al emitirla: avisa en las tres', async () => {
    const b = await alta({ tipoFactura: 'F2', borrador: true, lineas: [linea(500)] });
    expect(b.estadoDocumento).not.toBe('FINAL');
    expect(codigos(b)).toContain(AVISO);
    const cambiada = await incomeInvoicesService.actualizarBorrador(EMPRESA, b.id, { lineas: [linea(600)] });
    expect(codigos(cambiada)).toContain(AVISO);
    const emitida = await incomeInvoicesService.finalizar(EMPRESA, b.id);
    expect(emitida.estadoDocumento).toBe('FINAL');
    expect(codigos(emitida)).toContain(AVISO);
  });

  it('un borrador F1 que pasa a F2 de más de 400 € también avisa', async () => {
    const b = await alta({ borrador: true, lineas: [linea(500)] });
    expect(codigos(b)).not.toContain(AVISO);
    const cambiada = await incomeInvoicesService.actualizarBorrador(EMPRESA, b.id, { tipoFactura: 'F2' });
    expect(codigos(cambiada)).toContain(AVISO);
  });

  it('hasta 400 € justos (base más IVA) no avisa', async () => {
    // 330,58 + 21 % = 399,9998 -> 400,00 € justos.
    const f = await alta({ tipoFactura: 'F2', lineas: [linea(330.58)] });
    expect(f.estadoDocumento).toBe('FINAL');
    expect(codigos(f)).not.toContain(AVISO);
  });

  it('una completa (F1) de más de 400 € no avisa', async () => {
    const f = await alta({ lineas: [linea(1000)] });
    expect(codigos(f)).not.toContain(AVISO);
  });

  it('por encima de 3.000 € sigue sin emitirse', async () => {
    await expect(alta({ tipoFactura: 'F2', lineas: [linea(2500)] })).rejects.toMatchObject({ statusCode: 400 });
  });
});

describe('avisoSimplificadaMasDe400 (reglas)', () => {
  const ES = { espanola: true };
  it('solo F2, solo empresa española, no las del lector', () => {
    expect(avisoSimplificadaMasDe400({ tipoFactura: 'F2', baseTotal: 400, ivaTotal: 84, origen: 'pantalla' }, ES)?.codigo).toBe(AVISO);
    expect(avisoSimplificadaMasDe400({ tipoFactura: 'F1', baseTotal: 400, ivaTotal: 84, origen: 'pantalla' }, ES)).toBeNull();
    expect(avisoSimplificadaMasDe400({ tipoFactura: 'F2', baseTotal: 400, ivaTotal: 84, origen: 'pantalla' }, { espanola: false })).toBeNull();
    expect(avisoSimplificadaMasDe400({ tipoFactura: 'F2', baseTotal: 400, ivaTotal: 84, origen: 'lector' }, ES)).toBeNull();
    expect(avisoSimplificadaMasDe400({ tipoFactura: 'F2', baseTotal: 330.58, ivaTotal: 69.42, origen: null }, ES)).toBeNull();
    expect(avisoSimplificadaMasDe400({ tipoFactura: 'F2', baseTotal: 330.58, ivaTotal: 69.43, origen: null }, ES)?.codigo).toBe(AVISO);
  });
});
