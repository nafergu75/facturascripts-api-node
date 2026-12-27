/**
 * Bloque 7, C1 — 180 repetido (PR 20): el borrador da UN error por arrendador, no uno
 * por factura. La rama de varias facturas con varios locales ya tenia prueba; aqui las
 * otras tres:
 *  - un arrendador sin ningun inmueble dado de alta, con varias facturas: un solo error;
 *  - una sola factura de un arrendador con dos locales: el texto de siempre, con su numero;
 *  - mas de doce facturas: las doce primeras «y N más».
 *
 * Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { randomBytes } from 'crypto';
import express from 'express';
import request from 'supertest';
import { prisma } from '../config/database';
import { errorMiddleware } from '../middleware/error.middleware';
import borradoresAeatRoutes from '../routes/borradores-aeat.routes';
import { calcularBorrador180 } from '../services/borradoresAeat/borrador180.service';
import { expenseInvoicesService } from '../services/expense-invoices.service';
import { controlCif, letraDni } from '../utils/nif';
import { borrarEmpresas } from './b7-c1-limpieza';

const E = `b7c1-180-${Date.now()}-${randomBytes(3).toString('hex')}`;
const NIF = `B4677777${controlCif('4677777').cifra}`;
const dni = (n: string) => `${n}${letraDni(n)}`;

const app = express();
app.use(express.json());
app.use((req, _res, next) => {
  req.user = { userId: 'u-180', roles: ['contable'], companies: [E], rolesPorEmpresa: { [E]: ['contable'] } } as never;
  req.companyId = E;
  next();
});
app.use('/companies/:companyId/tax-models', borradoresAeatRoutes);
app.use(errorMiddleware);

const alquiler = (supplierId: string, fecha: string, numero: string) =>
  expenseInvoicesService.crearGasto(
    {
      companyId: E,
      proveedor: { id: supplierId },
      numeroFacturaProveedor: numero,
      fechaEmision: fecha,
      tipoGasto: 'ALQUILER',
      lineas: [{ descripcion: 'Alquiler del local', cantidad: 1, precioUnitario: 500, tipoIva: 21, tipoRetencion: 19 }],
    } as never,
    { contabilizar: 'POSTED' },
  );

async function dosLocales(supplierId: string) {
  for (const referenciaCatastral of ['0847106VK4704F0001LK', '0847106VK4704F0002BL']) {
    const r = await request(app)
      .post(`/companies/${E}/tax-models/180/inmuebles`)
      .send({ supplierId, referenciaCatastral, tipoVia: 'CL', nombreVia: 'Colón', numeroCasa: '12', planta: 'BJ', municipio: 'València', codigoMunicipio: '46250', codigoPostal: '46004' });
    expect(r.status).toBe(201);
  }
}

let errores: string[] = [];

beforeAll(async () => {
  await prisma.company.create({ data: { id: E, name: 'Inquilina C1 SL', fsBaseUrl: 'http://localhost:8080', fsApiKeyEnc: 'k' } });
  await prisma.legalConfig.create({ data: { companyId: E, denominacion: 'Inquilina C1, S.L.', nif: NIF, telefono: '963000111', personaContacto: 'Pérez Gil Luis' } });
  const proveedor = async (nombreFiscal: string, nifCif: string) => (await prisma.supplier.create({ data: { companyId: E, nombreFiscal, nifCif, cp: '46002', provincia: 'Valencia' } })).id;
  const sinLocal = await proveedor('Sin Local Ruiz Eva', dni('40404040'));
  const unaFactura = await proveedor('Gómez Ruiz Ana', dni('30303030'));
  const muchas = await proveedor('Inmuebles Ñora SL', `B2866666${controlCif('2866666').cifra}`);
  await dosLocales(unaFactura);
  await dosLocales(muchas);

  // Sin ningun inmueble dado de alta, dos facturas.
  await alquiler(sinLocal, '2027-01-05', 'SL-1');
  await alquiler(sinLocal, '2027-02-05', 'SL-2');
  // Dos locales y una sola factura sin local elegido.
  await alquiler(unaFactura, '2027-03-01', 'UNA-1');
  // Dos locales y catorce facturas sin local elegido: una al mes y dos mas.
  for (let m = 1; m <= 12; m++) await alquiler(muchas, `2027-${String(m).padStart(2, '0')}-10`, `M-${String(m).padStart(2, '0')}`);
  await alquiler(muchas, '2027-06-20', 'M-13');
  await alquiler(muchas, '2027-12-20', 'M-14');

  errores = (await calcularBorrador180(E, 2027)).errores.filter((e) => /inmueble/.test(e));
}, 120_000);

afterAll(async () => {
  await borrarEmpresas([E]);
}, 60_000);

describe('180: un error por arrendador en las facturas sin inmueble', () => {
  it('diecisiete facturas sin inmueble de tres arrendadores dan tres errores, no diecisiete', async () => {
    const b = await calcularBorrador180(E, 2027);
    expect(b.sinInmueble).toHaveLength(17);
    expect(errores).toHaveLength(3);
  });

  it('arrendador sin ningún inmueble y dos facturas: se dice una sola vez, y que lo dé de alta en su ficha', () => {
    const suyos = errores.filter((e) => e.includes('Sin Local Ruiz Eva'));
    expect(suyos).toEqual(['Sin Local Ruiz Eva no tiene ningún inmueble dado de alta: añade el local alquilado (referencia catastral y dirección) en su ficha.']);
  });

  it('una sola factura de un arrendador con dos locales: nombra la factura y pide elegirlo en ella', () => {
    const suyos = errores.filter((e) => e.includes('Gómez Ruiz Ana'));
    expect(suyos).toEqual(['La factura UNA-1 de Gómez Ruiz Ana no dice de qué inmueble es, y el arrendador tiene 2: elígelo en la factura.']);
  });

  it('catorce facturas: salen las doce primeras «y 2 más», en un solo error', () => {
    const suyos = errores.filter((e) => e.includes('Inmuebles Ñora SL'));
    expect(suyos).toHaveLength(1);
    expect(suyos[0]).toMatch(/^14 facturas de Inmuebles Ñora SL \((?:M-\d\d, ){11}M-\d\d y 2 más\) no dicen de qué inmueble son, y el arrendador tiene 2: elígelo en cada factura\.$/);
    // Doce numeros distintos de los catorce.
    const nombradas = suyos[0].match(/M-\d\d/g) ?? [];
    expect(new Set(nombradas).size).toBe(12);
  });
});
