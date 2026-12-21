/**
 * Rotacion de ENCRYPTION_KEY (SEG-11): vuelve a cifrar con la clave nueva las
 * claves de FacturaScripts (Company.fsApiKeyEnc) y los certificados de
 * VERI*FACTU (VerifactuCertificado.pfxEnc y passEnc) y el NAF y la discapacidad
 * de los trabajadores (Empleado.nafEnc y discapacidadEnc, SEG-06). Procedimiento completo en
 * docs/SEGURIDAD_Y_SECRETOS.md, «Rotar ENCRYPTION_KEY».
 *
 *   DATABASE_URL=... ENCRYPTION_KEY_ANTERIOR=<vieja> ENCRYPTION_KEY=<nueva> \
 *     npx ts-node scripts/rotar-encryption-key.ts --simular   (no escribe: dice cuantos cambiaria)
 *   DATABASE_URL=... ENCRYPTION_KEY_ANTERIOR=<vieja> ENCRYPTION_KEY=<nueva> \
 *     npx ts-node scripts/rotar-encryption-key.ts             (recifra)
 *
 * Idempotente: lo que ya esta con la clave nueva se salta. No imprime valores.
 * La logica esta en src/services/rotacionClave.service.ts.
 */
import { PrismaClient } from '@prisma/client';
import { main } from '../src/services/rotacionClave.service';

main(process.argv.slice(2), process.env, () => new PrismaClient())
  .then((codigo) => process.exit(codigo))
  .catch((e) => {
    // Sin el detalle: podria llevar la URL de la base.
    process.stdout.write(`ERROR inesperado: ${e instanceof Error ? e.name : 'error'}\n`);
    process.exit(1);
  });
