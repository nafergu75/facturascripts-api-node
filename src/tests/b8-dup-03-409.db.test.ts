/**
 * B8-DUP-03. El 409 al guardar una factura de gasto con el número de otra ya
 * grabada del mismo proveedor dice si el importe coincide con el de la grabada,
 * en los cuatro caminos:
 *  - alta (POST) con el mismo importe y con otro;
 *  - corrección (PUT) de otra factura al número de una ya grabada;
 *  - el alta y la corrección que pasan la comprobación previa y chocan con el
 *    índice único (dos a la vez): 409 con la comparación, no 500.
 *
 * Sobre BD real (solo la local desechable).
 */
import { describe, it, expect, afterAll, afterEach, jest } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import { prisma } from '../config/database';
import { exigirPlanAnteriorAntesDeAlta } from '../services/terceros/planAnteriorAlta';
import expenseInvoicesRoutes from '../routes/expense-invoices.routes';
import { errorMiddleware } from '../middleware/error.middleware';
import { controlCif } from '../utils/nif';
import { borrarEmpresas } from './b7-c1-limpieza';

const SUFIJO = `${Date.now()}`;
const empresas: string[] = [];
let n = 0;
const PROVEEDOR = 'Asesoría Pérez SL';

function cifValido(): string {
  const siete = String(1000000 + ((Date.now() + n++ * 7919) % 8999999)).slice(0, 7);
  return `B${siete}${controlCif(siete).cifra}`;
}

async function nuevaEmpresa(nombre: string): Promise<{ E: string; sup: string }> {
  const E = `b8-dup-03-${nombre}-${SUFIJO}`;
  empresas.push(E);
  await prisma.company.create({ data: { id: E, name: `Dup03 ${nombre} SL`, fsBaseUrl: 'http://localhost:8080', fsApiKeyEnc: 'k' } });
  await prisma.legalConfig.create({ data: { companyId: E, denominacion: `Dup03 ${nombre} SL`, nif: 'B10000000' } });
  await exigirPlanAnteriorAntesDeAlta(E, true, 'test');
  const sup = (await prisma.supplier.create({ data: { companyId: E, nombreFiscal: PROVEEDOR, nifCif: cifValido() } })).id;
  return { E, sup };
}

function app(companyId: string) {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => {
    req.user = { userId: 'u-contable', email: 'contable@test.local', roles: ['contable'], companies: [companyId], rolesPorEmpresa: { [companyId]: ['contable'] } } as never;
    req.companyId = companyId;
    next();
  });
  a.use('/expense-invoices', expenseInvoicesRoutes);
  a.use(errorMiddleware);
  return a;
}

/** Factura de 1.000 € + 21 % − 15 % = 1.060,00 € (o con otro precio). */
const factura = (supplierId: string, numero: string, precio = 1000) => ({
  proveedor: { id: supplierId },
  numeroFacturaProveedor: numero,
  fechaEmision: '2026-04-03',
  tipoGasto: 'SERVICIO_PROFESIONAL',
  lineas: [{ descripcion: 'Asesoría abril', cantidad: 1, precioUnitario: precio, tipoIva: 21, tipoRetencion: 15 }],
});
const alta = (E: string, sup: string, numero: string, precio?: number) => request(app(E)).post('/expense-invoices').send(factura(sup, numero, precio));

afterEach(() => {
  jest.restoreAllMocks();
});
afterAll(async () => {
  await borrarEmpresas(empresas);
}, 120_000);

describe('B8-DUP-03 · el 409 de la factura repetida compara el importe', () => {
  it('alta con el mismo número y el mismo importe: «Mismo importe.»', async () => {
    const { E, sup } = await nuevaEmpresa('igual');
    const primera = await alta(E, sup, 'F2026/0012');
    expect(primera.status).toBe(201);

    const r = await alta(E, sup, 'f2026/0012');

    expect(r.status).toBe(409);
    expect(r.body.message).toBe(`Esta factura ya está registrada: ${PROVEEDOR}, nº F2026/0012, de 1.060,00 € (registro G-1). Mismo importe.`);
    expect(r.body.details).toEqual({ campo: 'numeroFacturaProveedor', facturaId: primera.body.data.id, coincide: { numero: true, proveedor: true, importe: true } });
  });

  it('alta con el mismo número y otro importe: dice los dos', async () => {
    const { E, sup } = await nuevaEmpresa('distinto');
    const primera = await alta(E, sup, 'F2026/0012');
    expect(primera.status).toBe(201);

    const r = await alta(E, sup, 'F2026/0012', 2000);

    expect(r.status).toBe(409);
    expect(r.body.message).toBe(
      `Esta factura ya está registrada: ${PROVEEDOR}, nº F2026/0012, de 1.060,00 € (registro G-1). El importe es distinto: 2.120,00 € aquí, 1.060,00 € en la grabada.`,
    );
    expect(r.body.details).toEqual({ campo: 'numeroFacturaProveedor', facturaId: primera.body.data.id, coincide: { numero: true, proveedor: true, importe: false } });
    expect(await prisma.expenseInvoice.count({ where: { companyId: E } })).toBe(1);
  });

  it('corregir otra factura al número de una ya grabada: 409 con la comparación', async () => {
    const { E, sup } = await nuevaEmpresa('corregir');
    const primera = await alta(E, sup, 'F-1');
    const segunda = await alta(E, sup, 'F-2', 500);
    expect([primera.status, segunda.status]).toEqual([201, 201]);

    const r = await request(app(E)).put(`/expense-invoices/${segunda.body.data.id}`).send(factura(sup, 'F-1', 500));

    expect(r.status).toBe(409);
    expect(r.body.message).toBe(`Esta factura ya está registrada: ${PROVEEDOR}, nº F-1, de 1.060,00 € (registro G-1). El importe es distinto: 530,00 € aquí, 1.060,00 € en la grabada.`);
    expect(r.body.details).toEqual({ campo: 'numeroFacturaProveedor', facturaId: primera.body.data.id, coincide: { numero: true, proveedor: true, importe: false } });
    expect((await prisma.expenseInvoice.findUniqueOrThrow({ where: { id: segunda.body.data.id } })).numeroFacturaProveedor).toBe('F-2');
  });

  /**
   * Dos a la vez: las dos pasan la comprobación previa (aún no hay ninguna grabada) y la segunda
   * choca con el índice único. Aquí se reproduce sin depender de quién llega antes: la primera
   * búsqueda de la repetida no la ve, como le pasa a la que pierde la carrera.
   */
  const sinVerLaPrimeraVez = () => {
    const real = prisma.expenseInvoice.findFirst.bind(prisma.expenseInvoice) as (a: unknown) => Promise<unknown>;
    let visto = false;
    jest.spyOn(prisma.expenseInvoice, 'findFirst').mockImplementation(((a: { where?: { numeroProveedorActivo?: unknown } }) => {
      if (!visto && typeof a?.where?.numeroProveedorActivo === 'string') {
        visto = true;
        return Promise.resolve(null);
      }
      return real(a);
    }) as never);
  };

  it('alta que choca con el índice único (la otra entró a la vez): 409 con la comparación, no 500', async () => {
    const { E, sup } = await nuevaEmpresa('carrera-alta');
    const primera = await alta(E, sup, 'F2026/0012');
    expect(primera.status).toBe(201);
    sinVerLaPrimeraVez();

    const r = await alta(E, sup, 'F2026/0012', 2000);

    expect(r.status).toBe(409);
    expect(r.body.message).toBe(
      `Esta factura ya está registrada: ${PROVEEDOR}, nº F2026/0012, de 1.060,00 € (registro G-1). El importe es distinto: 2.120,00 € aquí, 1.060,00 € en la grabada.`,
    );
    expect(r.body.details).toEqual({ campo: 'numeroFacturaProveedor', facturaId: primera.body.data.id, coincide: { numero: true, proveedor: true, importe: false } });
    expect(await prisma.expenseInvoice.count({ where: { companyId: E } })).toBe(1);
  });

  it('corrección que choca con el índice único: 409 con la comparación', async () => {
    const { E, sup } = await nuevaEmpresa('carrera-put');
    const primera = await alta(E, sup, 'F-1');
    const segunda = await alta(E, sup, 'F-2');
    expect([primera.status, segunda.status]).toEqual([201, 201]);
    sinVerLaPrimeraVez();

    const r = await request(app(E)).put(`/expense-invoices/${segunda.body.data.id}`).send(factura(sup, 'F-1'));

    expect(r.status).toBe(409);
    expect(r.body.message).toBe(`Esta factura ya está registrada: ${PROVEEDOR}, nº F-1, de 1.060,00 € (registro G-1). Mismo importe.`);
    expect(r.body.details).toMatchObject({ facturaId: primera.body.data.id, coincide: { numero: true, proveedor: true, importe: true } });
  });

  it('dos altas a la vez con el mismo número: una entra y la otra recibe el 409 con la comparación', async () => {
    const { E, sup } = await nuevaEmpresa('a-la-vez');
    // Una factura antes, para que el plan de cuentas ya esté creado: dos primeras operaciones a la vez en una
    // empresa recién creada chocan al sembrarlo (otra carrera, fuera de este hallazgo).
    expect((await alta(E, sup, 'F-0')).status).toBe(201);

    const r = await Promise.all([alta(E, sup, 'F2026/0012'), alta(E, sup, 'F2026/0012')]);

    expect(r.map((x) => x.status).sort()).toEqual([201, 409]);
    const pierde = r.find((x) => x.status === 409)!;
    expect(pierde.body.message).toMatch(/^Esta factura ya está registrada: .* Mismo importe\.$/);
    expect(pierde.body.details.coincide).toEqual({ numero: true, proveedor: true, importe: true });
    expect(await prisma.expenseInvoice.count({ where: { companyId: E } })).toBe(2);
  });
});
