/**
 * Rescate de administrador (AUT-15): pone una contrasena provisional nueva al
 * usuario de un correo, cierra todas sus sesiones, lo deja en la auditoria y
 * ensena la contrasena UNA sola vez. Instrucciones en README-DEPLOY.md,
 * «Rescate de administrador».
 *
 *   DATABASE_URL=... npx ts-node scripts/rescatar-admin.ts <correo>              (solo mira)
 *   DATABASE_URL=... npx ts-node scripts/rescatar-admin.ts <correo> --confirmar  (cambia)
 *
 * La logica esta en src/services/rescateAdmin.service.ts.
 */
import { main } from '../src/services/rescateAdmin.service';

main(process.argv.slice(2))
  .then((codigo) => process.exit(codigo))
  .catch((e) => {
    // Sin el detalle: podria llevar la URL de la base. main ya tapa sus errores.
    process.stdout.write(`ERROR inesperado: ${e instanceof Error ? e.name : 'error'}\n`);
    process.exit(1);
  });
