/**
 * FIS-08: el 349 trimestral avisa cuando las entregas y servicios
 * intracomunitarios (claves E, M, H, T y S) superan 50.000 € en el trimestre
 * o en alguno de los cuatro anteriores, porque entonces se presenta cada mes.
 * Solo es un aviso: el borrador se sigue calculando igual. Si la app no tiene
 * ventas de alguno de esos trimestres, el aviso lo dice.
 *
 * Necesita MySQL (en GitHub Actions lo levanta el workflow de tests).
 */
import { describe, it, expect, beforeAll, jest } from '@jest/globals';
import { prisma } from '../config/database';
import { incomeInvoicesService } from '../services/income-invoices.service';
import { controlCif } from '../utils/nif';
import { calcularBorrador349 } from '../services/borradoresAeat/borrador349.service';

const SUFIJO = `${Date.now()}`;
const NIF = `B4699998${controlCif('4699998').cifra}`;

async function venta(companyId: string, customerId: string, fecha: string, precio: number) {
  const b = await incomeInvoicesService.crearIngreso({
    companyId,
    customer: { id: customerId },
    fechaEmision: fecha,
    tipoOperacion: 'INTRACOMUNITARIA',
    lineas: [{ descripcion: 'Mercancía', cantidad: 1, precioUnitario: precio, tipoIva: 0 }],
    borrador: true,
  });
  return incomeInvoicesService.finalizar(companyId, b.id, { fechaEmision: fecha });
}

async function empresa(id: string, ventas: Array<[string, number]>) {
  await prisma.company.create({ data: { id, name: 'Exportadora Umbral SL', fsBaseUrl: 'http://localhost:8080', fsApiKeyEnc: 'k' } });
  await prisma.legalConfig.create({
    data: { companyId: id, denominacion: 'Exportadora Umbral, S.L.', nif: NIF, telefono: '+34 963 12 34 56', personaContacto: 'García Muñoz Ana' },
  });
  const de = (await prisma.customer.create({ data: { companyId: id, nombreFiscal: 'Müller Handels GmbH', nifCif: 'DE123456789', pais: 'DE' } })).id;
  for (const [fecha, precio] of ventas) await venta(id, de, fecha, precio);
}

const avisoUmbral = (avisos: string[]) => avisos.filter((a) => a.includes('50.000'));

describe('FIS-08: umbral de 50.000 € del 349', () => {
  const DEBAJO = `u349-debajo-${SUFIJO}`;
  const ENCIMA_ANTERIOR = `u349-anterior-${SUFIJO}`;
  const ENCIMA_ACTUAL = `u349-actual-${SUFIJO}`;
  const SIN_ANTERIORES = `u349-faltan-${SUFIJO}`;

  beforeAll(async () => {
    // Las facturas de 2027 no se pueden emitir antes de su fecha: solo mientras
    // se crean, hoy es el 20-12-2027 (los temporizadores siguen reales).
    jest.useFakeTimers({
      now: new Date('2027-12-20T10:00:00Z'),
      doNotFake: ['hrtime', 'nextTick', 'performance', 'queueMicrotask', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'],
    });
    try {
      // Justo en el umbral (50.000,00 no lo supera) en el 3T, con ventas desde el 4T de 2026.
      await empresa(DEBAJO, [
        ['2026-10-05', 100],
        ['2027-08-10', 30_000],
        ['2027-09-10', 20_000],
        ['2027-11-10', 100],
      ]);
      // Un céntimo por encima en el 3T (uno de los cuatro anteriores al 4T).
      await empresa(ENCIMA_ANTERIOR, [
        ['2026-10-05', 100],
        ['2027-08-10', 30_000],
        ['2027-09-10', 20_000.01],
        ['2027-11-10', 100],
      ]);
      // Un céntimo por encima en el propio 4T.
      await empresa(ENCIMA_ACTUAL, [
        ['2026-10-05', 100],
        ['2027-10-10', 50_000.01],
      ]);
      // Sin ventas en la app hasta julio de 2027: faltan el 4T de 2026 y el 1T y 2T de 2027.
      await empresa(SIN_ANTERIORES, [
        ['2027-07-10', 1_000],
        ['2027-11-10', 1_000],
      ]);
    } finally {
      jest.useRealTimers();
    }
  });

  it('50.000,00 € en un trimestre no supera el umbral: sin aviso', async () => {
    const b = await calcularBorrador349(DEBAJO, 2027, '4T');
    expect(avisoUmbral(b.avisos)).toEqual([]);
  });

  it('50.000,01 € en uno de los cuatro trimestres anteriores: aviso de presentación mensual', async () => {
    const b = await calcularBorrador349(ENCIMA_ANTERIOR, 2027, '4T');
    const avisos = avisoUmbral(b.avisos);
    expect(avisos).toHaveLength(1);
    expect(avisos[0]).toContain('3T de 2027');
    expect(avisos[0]).toContain('50.000,01');
    expect(avisos[0]).toMatch(/mensual|cada mes/);
    // Solo es un aviso: el borrador sale igual, sin errores por esto.
    expect(b.errores.some((e) => e.includes('50.000'))).toBe(false);
    expect(b.entrada.operadores).toHaveLength(1);
  });

  it('50.000,01 € en el propio trimestre: aviso', async () => {
    const b = await calcularBorrador349(ENCIMA_ACTUAL, 2027, '4T');
    const avisos = avisoUmbral(b.avisos);
    expect(avisos).toHaveLength(1);
    expect(avisos[0]).toContain('4T de 2027');
  });

  it('el trimestre que superó el umbral sigue avisando en el 1T del ejercicio siguiente', async () => {
    const b = await calcularBorrador349(ENCIMA_ACTUAL, 2028, '1T');
    const avisos = avisoUmbral(b.avisos);
    expect(avisos).toHaveLength(1);
    expect(avisos[0]).toContain('4T de 2027');
  });

  it('si la app no tiene ventas de algún trimestre anterior, el aviso lo dice', async () => {
    const b = await calcularBorrador349(SIN_ANTERIORES, 2027, '4T');
    const avisos = avisoUmbral(b.avisos);
    expect(avisos).toHaveLength(1);
    expect(avisos[0]).toContain('4T de 2026');
    expect(avisos[0]).toContain('1T de 2027');
    expect(avisos[0]).toContain('2T de 2027');
    expect(avisos[0]).not.toContain('3T de 2027');
  });

  it('con todos los trimestres en la app y debajo del umbral, no se habla de trimestres que faltan', async () => {
    const b = await calcularBorrador349(DEBAJO, 2027, '4T');
    expect(b.avisos.some((a) => /no tiene ventas/.test(a))).toBe(false);
  });
});
