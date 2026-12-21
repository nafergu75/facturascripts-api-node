// AUTZA-04: GET /archivo/buscar fallaba siempre. buscarDocumentos pasaba
// mode: 'insensitive' a Prisma, que en MySQL no existe y rechaza la consulta.
// Sobre BD real: la busqueda funciona, no distingue mayusculas, se queda en la
// empresa y no devuelve documentos privados de nominas.
//
// Necesita MySQL (en GitHub Actions lo levanta el workflow de tests).
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { prisma } from '../config/database';
import { buscarDocumentos } from '../services/documentoArchivo.service';

const SUFIJO = Date.now();
const EMPRESA = `buscar-a-${SUFIJO}`;
const OTRA = `buscar-b-${SUFIJO}`;

async function documento(companyId: string, tipo: string, numeroFactura: string, emisor: string) {
  await prisma.documentoArchivo.create({
    data: {
      companyId,
      tipo,
      numeroFactura,
      emisor,
      fecha: '2026-03-31',
      mes: 3,
      trimestre: 1,
      anio: 2026,
      archivoNombre: `${numeroFactura}.pdf`,
      archivoTipo: 'application/pdf',
      archivoTamanio: 100,
      archivoPath: `archivo/${companyId}/${numeroFactura}.pdf`,
      archivoHash: `hash-${companyId}-${numeroFactura}`,
    },
  });
}

beforeAll(async () => {
  for (const id of [EMPRESA, OTRA]) {
    await prisma.company.create({ data: { id, name: `Empresa ${id}`, fsBaseUrl: 'http://localhost:8080', fsApiKeyEnc: 'k' } });
  }
  await documento(EMPRESA, 'gasto', 'FAC-ABC-1', 'Proveedor ZETA SL');
  await documento(EMPRESA, 'nomina', 'NOM-ABC-1', 'Proveedor ZETA SL');
  await documento(OTRA, 'gasto', 'FAC-ABC-2', 'Proveedor ZETA SL');
});

afterAll(async () => {
  await prisma.documentoArchivo.deleteMany({ where: { companyId: { in: [EMPRESA, OTRA] } } });
  await prisma.company.deleteMany({ where: { id: { in: [EMPRESA, OTRA] } } });
});

describe('buscarDocumentos', () => {
  it('busca sin distinguir mayusculas', async () => {
    const porNumero = await buscarDocumentos(EMPRESA, 'abc');
    expect(porNumero.map((d) => d.numeroFactura)).toEqual(['FAC-ABC-1']);
    const porEmisor = await buscarDocumentos(EMPRESA, 'zeta');
    expect(porEmisor.map((d) => d.numeroFactura)).toEqual(['FAC-ABC-1']);
  });

  it('solo devuelve documentos de la empresa y nunca los de nominas', async () => {
    const r = await buscarDocumentos(EMPRESA, 'ABC');
    expect(r.every((d) => d.companyId === EMPRESA)).toBe(true);
    expect(r.map((d) => d.numeroFactura)).not.toContain('NOM-ABC-1');
  });
});
