/**
 * B8-SERIE-01. Dos peticiones a la vez que crean la misma serie por primera vez (la
 * serie de otro programa al registrar dos facturas leídas, o la de rectificativas de
 * tickets) chocaban con el índice único (empresa, código): en MySQL el upsert de Prisma
 * lee y después inserta, y la que pierde recibía P2002, que acababa en 500. Lo destapó
 * la batería en b8-dup-05 (una de cada varias pasadas).
 * Datos ficticios (el repositorio es público).
 */
import { prisma } from '../config/database';
import { obtenerOCrearSerieHistorica, obtenerOCrearSerieTickets } from '../services/series.service';
import { borrarEmpresas } from './b7-c1-limpieza';

const E = `b8-serie-01-${Date.now()}`;

beforeAll(async () => {
  await prisma.company.create({ data: { id: E, name: 'Series a la vez SL', fsBaseUrl: 'http://localhost:8080', fsApiKeyEnc: 'k' } });
});

afterAll(async () => {
  await borrarEmpresas([E]);
  await prisma.$disconnect();
});

const estados = (r: PromiseSettledResult<unknown>[]) => r.map((x) => x.status);
const seis = <T>(fn: () => Promise<T>) => Promise.allSettled(Array.from({ length: 6 }, fn));

describe('B8-SERIE-01 · crear la misma serie a la vez', () => {
  it('la serie de otro programa: ninguna llamada falla y queda una sola serie', async () => {
    const r = await seis(() => obtenerOCrearSerieHistorica(E, 'ZX'));
    expect(estados(r)).toEqual(Array(6).fill('fulfilled'));
    const series = await prisma.invoiceSeries.findMany({ where: { companyId: E, codigo: 'ZX' } });
    expect(series).toHaveLength(1);
    expect(series[0]).toMatchObject({ activa: false, tipoDocumento: 'FACTURA' });
  });

  it('la serie de rectificativas de tickets: ninguna llamada falla y queda una sola', async () => {
    const r = await seis(() => obtenerOCrearSerieTickets(E));
    expect(estados(r)).toEqual(Array(6).fill('fulfilled'));
    expect(await prisma.invoiceSeries.count({ where: { companyId: E, tipoDocumento: 'RECTIFICATIVA_SIMPLIFICADA' } })).toBe(1);
  });
});
