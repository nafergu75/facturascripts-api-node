/**
 * SOB-01: prisma/seed.ts hace upsert de la empresa '1'. Antes el update le
 * ponia name 'Empresa Demo', fsBaseUrl y fsApiKeyEnc, asi que relanzar el seed
 * (scripts/configurar-vercel-prod.sh lo hace con NODE_ENV=production) renombraba
 * la empresa 1 real y le pisaba la conexion a FacturaScripts.
 *
 * Solo corre en CI o contra una BD local. Si la empresa 1 ya existia, al acabar
 * se le devuelven sus datos.
 */
import { describe, it, expect, afterAll } from '@jest/globals';
import { prisma } from '../config/database';
import { main, prisma as prismaSeed } from '../../prisma/seed';

function hostDeLaBd(): string {
  try {
    return new URL(process.env.DATABASE_URL ?? '').hostname;
  } catch {
    return '';
  }
}
const BD_DE_PRUEBAS = process.env.CI === 'true' || ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(hostDeLaBd());
const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

let original: { name: string; fsBaseUrl: string; fsApiKeyEnc: string; isActive: boolean } | null = null;

describeBd('seed: no pisa una empresa 1 que ya existe (SOB-01)', () => {
  afterAll(async () => {
    // Si la creo el test, la empresa 1 se queda con el usuario demo y el plan de
    // cuentas, como tras un seed normal.
    if (original) await prisma.company.update({ where: { id: '1' }, data: original });
    await prismaSeed.$disconnect();
  });

  it('relanzar el seed conserva el nombre y la conexion de la empresa 1', async () => {
    const previa = await prisma.company.findUnique({ where: { id: '1' } });
    if (previa) {
      original = { name: previa.name, fsBaseUrl: previa.fsBaseUrl, fsApiKeyEnc: previa.fsApiKeyEnc, isActive: previa.isActive };
      await prisma.company.update({ where: { id: '1' }, data: { name: 'Mi SL', fsBaseUrl: 'http://fs.mi-sl.test/api/3', fsApiKeyEnc: 'clave-cifrada-de-mi-sl' } });
    } else {
      await prisma.company.create({ data: { id: '1', name: 'Mi SL', fsBaseUrl: 'http://fs.mi-sl.test/api/3', fsApiKeyEnc: 'clave-cifrada-de-mi-sl' } });
    }

    await main();

    const despues = await prisma.company.findUniqueOrThrow({ where: { id: '1' } });
    expect(despues.name).toBe('Mi SL');
    expect(despues.fsBaseUrl).toBe('http://fs.mi-sl.test/api/3');
    expect(despues.fsApiKeyEnc).toBe('clave-cifrada-de-mi-sl');
    expect(despues.isActive).toBe(true);
  }, 120000);
});
