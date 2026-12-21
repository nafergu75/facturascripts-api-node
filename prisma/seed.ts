import { PrismaClient } from '@prisma/client';
import { hashPassword } from '../src/utils/password';
import { encrypt } from '../src/utils/crypto';
import { asegurarPlanContableEmpresa } from '../src/services/chart-of-accounts.service';
import { actualizacionDemo, contrasenaDemo } from '../src/utils/seed-demo';

const prisma = new PrismaClient();

/**
 * Datos semilla de desarrollo:
 *  - Empresa "1" -> apunta al FacturaScripts local (su API Key se guarda CIFRADA).
 *  - Usuario demo@empresa.com. Contrasena: SEED_DEMO_PASSWORD; solo contra una
 *    base LOCAL (host de DATABASE_URL), fuera de produccion y de Vercel, si no
 *    se define, 'demo1234'. En cualquier otro caso es obligatoria: 'demo1234'
 *    aparece en la documentacion y daria acceso de admin (AUT-08).
 *  - Si el usuario ya existe no se le toca la contrasena ni se reactiva, salvo
 *    con SEED_RESET_DEMO=1 (src/utils/seed-demo.ts).
 *  - Membresia admin del usuario sobre la empresa "1".
 */

async function main(): Promise<void> {
  const password = contrasenaDemo();
  const fsBaseUrl = process.env.FS_API_URL ?? 'http://localhost:8000/api/3';
  const fsApiKey = process.env.FS_API_KEY ?? '';

  const company = await prisma.company.upsert({
    where: { id: '1' },
    update: { name: 'Empresa Demo', fsBaseUrl, fsApiKeyEnc: encrypt(fsApiKey), isActive: true },
    create: { id: '1', name: 'Empresa Demo', fsBaseUrl, fsApiKeyEnc: encrypt(fsApiKey), isActive: true },
  });

  const user = await prisma.user.upsert({
    where: { email: 'demo@empresa.com' },
    // Re-ejecutar el seed no pisa la contrasena ni reactiva la cuenta (AUT-08),
    // salvo SEED_RESET_DEMO=1.
    update: actualizacionDemo(process.env, hashPassword(password)),
    create: { email: 'demo@empresa.com', passwordHash: hashPassword(password), isActive: true },
  });

  await prisma.membership.upsert({
    where: { userId_companyId: { userId: user.id, companyId: company.id } },
    update: { role: 'admin' },
    create: { userId: user.id, companyId: company.id, role: 'admin' },
  });

  // Plan de cuentas PGC de la empresa (crea lo que falte; se puede repetir).
  const plan = await asegurarPlanContableEmpresa(company.id);

  // eslint-disable-next-line no-console
  console.log(`Seed OK -> empresa ${company.id}, usuario ${user.email}, plan +${plan.creadas} cuentas`);
}

main()
  .catch((e) => {
    // eslint-disable-next-line no-console
    console.error('Seed error:', e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
